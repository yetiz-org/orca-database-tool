import type { Cell, CheckInfo, ColumnInfo, DbKind, ForeignKeyInfo, IndexInfo, ObjRef, RowChange, TableInfo, ValueKind } from './types.ts'
import {
  baseType,
  DIALECTS,
  isCql,
  isJdbc,
  isMy,
  isPg,
  kindOfType,
  literal,
  paginate,
  qualify,
  quoteId,
  prettyRef,
  written
} from './dialects.ts'

export interface Bound {
  sql: string
  params: { value: Cell; type?: string; kind?: ValueKind }[]
}
export type ParamStyle = 'dollar' | 'question' | 'at' | 'colon' | 'inline'

/** Builds SQL text once, with values either bound or written out. */
class Writer {
  sql = ''
  params: Bound['params'] = []
  constructor(
    readonly kind: DbKind,
    readonly style: ParamStyle
  ) {}
  add(s: string): this {
    this.sql += s
    return this
  }
  value(value: Cell, type?: string): this {
    const kind = type ? kindOfType(type, this.kind) : undefined
    if (this.style === 'inline' || value === null) return this.add(literal(this.kind, value, type, kind))
    this.params.push({ value, ...(type ? { type } : {}), ...(kind ? { kind } : {}) })
    const n = this.params.length
    return this.add(this.style === 'dollar' ? `$${n}` : this.style === 'at' ? `@p${n}` : this.style === 'colon' ? `:${n}` : '?')
  }
}

export function changeSql(
  kind: DbKind,
  ref: ObjRef,
  change: RowChange,
  types: Record<string, string>,
  style: ParamStyle,
  /** Identity columns of PostgreSQL, whose numbers it may insist on giving itself. */ identity: string[] = []
): Bound {
  kind = written(kind)
  const w = new Writer(kind, style)
  const q = (s: string) => quoteId(kind, s)
  const table = qualify(kind, ref)
  const put = (name: string, v: Cell | { default: true }) =>
    v !== null && typeof v === 'object' ? w.add('DEFAULT') : castValue(w, kind, v, types[name])
  const entries = Object.entries(change.values ?? {})
  if (change.type === 'insert') {
    if (kind === 'dynamodb') {
      w.add(`INSERT INTO ${table} VALUE {`)
      const given = entries.filter(([, v]) => v !== null)
      given.forEach(([n, v], i) => {
        w.add(`${i ? ', ' : ''}'${n.replaceAll("'", "''")}': `)
        put(n, v)
      })
      return done(w.add('}'))
    }
    // An omitted column takes its default everywhere, while DEFAULT is not a value on SQLite or Oracle's older releases.
    const given = entries.filter(([, v]) => v === null || typeof v !== 'object')
    if (!given.length) {
      if (isMy(kind)) return done(w.add(`INSERT INTO ${table} () VALUES ()`))
      if (kind === 'oracle') throw new Error('Enter at least one value for the new row')
      return done(w.add(`INSERT INTO ${table} DEFAULT VALUES`))
    }
    w.add(
      `INSERT INTO ${table} (${given.map(([n]) => q(n)).join(', ')})${given.some(([n, v]) => v !== null && identity.includes(n)) ? ' OVERRIDING SYSTEM VALUE' : ''} VALUES (`
    )
    given.forEach(([n, v], i) => {
      if (i) w.add(', ')
      put(n, v)
    })
    return done(w.add(')'))
  }
  const key = Object.entries(change.key ?? {})
  if (!key.length) throw new Error('A row change needs key columns')
  if (change.type === 'update') {
    if (!entries.length) throw new Error('An update needs at least one value')
    w.add(`UPDATE ${table}${kind === 'dynamodb' ? '' : ' SET '}`)
    entries.forEach(([n, v], i) => {
      w.add(kind === 'dynamodb' ? ` SET ${q(n)} = ` : `${i ? ', ' : ''}${q(n)} = `)
      put(n, v)
    })
  } else w.add(`DELETE FROM ${table}`)
  w.add(' WHERE ')
  key.forEach(([n, v], i) => {
    if (i) w.add(' AND ')
    if (v === null) w.add(`${keyName(kind, n)} IS NULL`)
    else {
      w.add(`${keyName(kind, n)} = `)
      castValue(w, kind, v, types[n])
    }
  })
  return done(w)
}
const done = (w: Writer): Bound => ({ sql: w.sql, params: w.params })
const keyName = (kind: DbKind, n: string) =>
  (kind === 'sqlite' && n === 'rowid') || (kind === 'oracle' && n === 'ROWID') ? n : quoteId(kind, n)

/** A type of PostgreSQL without its length: a cast to one that has a length cuts what is too long without a word, where saving it is refused. */
function unsized(kind: DbKind, type: string): string {
  // What is in quotes is a name.
  const bare = type.replace(/("(?:[^"]|"")*")|\s*\([^()]*\)/g, (_, name?: string) => name ?? '').trim(),
    [, word, rest] = /^(?:pg_catalog\s*\.\s*)?([a-z][a-z ]*?)\s*(\[.*)?$/i.exec(bare.replace(/\s+/g, ' ')) ?? [],
    w = word?.toLowerCase() ?? ''
  // Without one, Redshift takes 256.
  if (kind === 'redshift' && /^((national )?(char|character)( varying)?|n?varchar|nchar|bpchar)$/.test(w)) return 'varchar(65535)'
  // By themselves these are one long.
  if (/^((national )?char(acter)?|nchar)$/.test(w)) return `bpchar${rest ?? ''}`
  return w === 'bit' ? `varbit${rest ?? ''}` : bare
}
function castValue(w: Writer, kind: DbKind, v: Cell, type?: string): void {
  const vk = type ? kindOfType(type, kind) : undefined
  if (kind === 'sqlserver' && vk === 'binary' && w.style !== 'inline' && v !== null) {
    w.add('CONVERT(varbinary(max), ').value(v, type).add(', 1)')
    return
  }
  // Without this the text is read by the format of times that have no time zone.
  if (kind === 'oracle' && w.style !== 'inline' && typeof v === 'string' && vk === 'date' && /\d ?[+-]\d\d:\d\d$/.test(v)) {
    w.add('TO_TIMESTAMP_TZ(')
      .value(v, 'VARCHAR2')
      .add(`, 'YYYY-MM-DD HH24:MI:SS${v.includes('.') ? '.FF' : ''} TZH:TZM')`)
    return
  }
  // Bound as text, so name the column type where the database will not infer it.
  if (isPg(kind) && type && v !== null && w.style !== 'inline') {
    w.value(v, type).add(`::${unsized(kind, type)}`)
    return
  }
  w.value(v, type)
}

/** A column to select. tedious turns decimals into JS numbers; text keeps every digit. */
export function exactColumn(kind: DbKind, c: ColumnInfo, from = ''): string {
  const q = quoteId(kind, c.name),
    at = from + q
  if (kind !== 'sqlserver') return at
  return /^(decimal|numeric)/i.test(baseType(c))
    ? `CONVERT(varchar(64), ${at}) AS ${q}`
    : /money/i.test(baseType(c))
      ? `CONVERT(varchar(64), ${at}, 2) AS ${q}`
      : at
}
export function selectPage(
  kind: DbKind,
  table: TableInfo | undefined,
  ref: ObjRef,
  o: { offset: number; limit: number; where?: string; orderBy?: string; rowId?: string }
): string {
  const t = qualify(kind, ref)
  const exact = table?.columns.some(
    (c) => c.invisible || (kind === 'sqlserver' && /^(decimal|numeric|money|smallmoney)/i.test(baseType(c)))
  )
  const alias = kind === 'sqlserver' ? ' t' : kind === 'oracle' ? ' t' : ''
  const cols = exact
    ? table!.columns.map((c) => exactColumn(kind, c, alias.trim() && `${alias.trim()}.`)).join(', ')
    : kind === 'oracle'
      ? 't.*'
      : '*'
  const select = `SELECT ${o.rowId ? `${o.rowId}, ` : ''}${cols} FROM ${t}${alias}${o.where?.trim() ? ` WHERE ${o.where.trim()}` : ''}`
  const paged = paginate(kind, select, o.orderBy?.trim() ?? '', o.offset, o.limit)
  return isCql(kind) && o.where?.trim() ? `${paged} ALLOW FILTERING` : paged
}

// ---- DDL -----------------------------------------------------------------

/** A type someone made cannot have one: it takes that of the database. */
const collate = (kind: DbKind, c: ColumnInfo) =>
  c.collation &&
  !c.base &&
  (kind === 'sqlserver' || isMy(kind)) &&
  /^(n?(var)?char|sysname|n?text|(tiny|medium|long)text|enum|set)\b/i.test(c.type) &&
  !/\b(collate|charset|character set)\b/i.test(c.type)
    ? ` COLLATE ${c.collation}`
    : ''
function columnDdl(kind: DbKind, c: ColumnInfo): string {
  const q = quoteId(kind, c.name)
  if (isCql(kind)) return `${q} ${c.type}`
  if (isPg(kind) && /^nextval\(/.test(c.default ?? '') && /^(integer|bigint|smallint)$/.test(c.type)) {
    // The sequence behind the default belongs to the old table; serial makes a new one.
    return `${q} ${{ integer: 'serial', bigint: 'bigserial', smallint: 'smallserial' }[c.type as 'integer']}${c.nullable ? '' : ' NOT NULL'}`
  }
  const parts = [q, c.type + collate(kind, c)]
  if (c.invisible && kind === 'oracle') parts.push('INVISIBLE')
  if (c.generated && c.default) {
    if (isPg(kind) || isMy(kind) || kind === 'sqlite') return `${parts.join(' ')} GENERATED ALWAYS AS (${c.default}) STORED`
    if (kind === 'sqlserver') return `${q} AS ${c.default}`
    if (kind === 'oracle') return `${parts.join(' ')} GENERATED ALWAYS AS (${c.default})`
  }
  if (kind === 'clickhouse') {
    if (c.default) parts.push(`DEFAULT ${c.default}`)
    if (c.comment) parts.push(`COMMENT ${literal(kind, c.comment)}`)
    return parts.join(' ')
  }
  if (c.auto) {
    if (kind === 'sqlserver') parts.push('IDENTITY(1,1)')
    else if (kind === 'oracle' || (isPg(kind) && kind !== 'redshift' && !/serial/i.test(c.type)))
      parts.push('GENERATED BY DEFAULT AS IDENTITY')
    else if (kind === 'redshift') parts.push('IDENTITY(1,1)')
  } else if (c.default != null && c.default !== '') parts.push(`DEFAULT ${c.default}`)
  if (!c.nullable) parts.push('NOT NULL')
  // These types may say NOT NULL by themselves.
  else if (kind === 'sqlserver' && (c.base || /^(sysname|timestamp|rowversion)\b/i.test(c.type))) parts.push('NULL')
  if (c.auto && isMy(kind)) parts.push('AUTO_INCREMENT')
  if (c.invisible && isMy(kind)) parts.push('INVISIBLE')
  if (c.invisible && kind === 'cockroachdb') parts.push('NOT VISIBLE')
  if (c.comment && isMy(kind)) parts.push(`COMMENT ${literal(kind, c.comment)}`)
  return parts.join(' ')
}
/** What happens to referring rows; doing nothing has several names. */
export const action = (v?: string): string => (!v || /^(NO ACTION|RESTRICT)$/i.test(v) ? '' : v.toUpperCase())
const cols = (kind: DbKind, names: string[]) => names.map((n) => quoteId(kind, n)).join(', ')
/** Elsewhere a key has no direction, or its index tells. */
const keyCols = (kind: DbKind, { columns, desc }: NonNullable<TableInfo['primaryKey']>) =>
  columns.map((n) => quoteId(kind, n) + (desc?.includes(n) && (kind === 'sqlserver' || isMy(kind)) ? ' DESC' : '')).join(', ')

function fkDdl(kind: DbKind, f: ForeignKeyInfo): string {
  const on = (w: string, v?: string) => (action(v) && !(kind === 'oracle' && w === 'UPDATE') ? ` ON ${w} ${action(v)}` : '')
  return `${f.name ? `CONSTRAINT ${quoteId(kind, f.name)} ` : ''}FOREIGN KEY (${cols(kind, f.columns)}) REFERENCES ${qualify(kind, { ...(f.refSchema && kind !== 'sqlite' ? { schema: f.refSchema } : {}), name: f.refTable })} (${cols(kind, f.refColumns)})${on('DELETE', f.onDelete)}${on('UPDATE', f.onUpdate)}`
}
export function indexDdl(kind: DbKind, t: { schema?: string; name: string }, i: IndexInfo): string {
  kind = written(kind)
  if (kind === 'keyspaces') throw new Error('Amazon Keyspaces has no secondary indexes')
  if (i.def) return i.def
  // SQLite puts the schema on the index, not the table.
  const name =
    kind === 'sqlite' && t.schema
      ? qualify(kind, { schema: t.schema, name: i.name })
      : kind === 'oracle' && t.schema
        ? qualify(kind, { schema: t.schema, name: i.name })
        : quoteId(kind, i.name)
  const on = kind === 'sqlite' ? quoteId(kind, t.name) : qualify(kind, t)
  if (i.constraint) return `ALTER TABLE ${on} ADD ${uniqueDdl(kind, i)}`
  if (kind === 'clickhouse') return `ALTER TABLE ${on} ADD INDEX ${name} (${cols(kind, i.columns)}) TYPE minmax GRANULARITY 1`
  const sort = `${i.unique && !isCql(kind) && !/COLUMNSTORE/.test(i.type ?? '') ? 'UNIQUE ' : ''}${indexSort(i) ? `${indexSort(i)} ` : ''}`
  return `CREATE ${sort}INDEX ${name} ON ${on}${i.type === 'CLUSTERED COLUMNSTORE' ? '' : ` ${i.body ?? `(${cols(kind, i.columns)})`}`}`
}
const uniqueDdl = (kind: DbKind, i: IndexInfo) =>
  `${kind === 'sqlite' ? '' : `CONSTRAINT ${quoteId(kind, i.constraint!)} `}UNIQUE ${indexSort(i) ? `${indexSort(i)} ` : ''}${i.body ?? `(${cols(kind, i.columns)})`}`
/** The kinds of index that are written out; any other is the usual one. */
export const indexSort = (i: IndexInfo): string =>
  /^(FULLTEXT|SPATIAL|BITMAP|CLUSTERED|(NON)?CLUSTERED COLUMNSTORE)$/.exec(i.type ?? '')?.[0] ?? ''
function commentDdl(kind: DbKind, t: TableInfo): string[] {
  if (kind === 'sqlserver') {
    // A procedure takes a value, not an expression.
    const note = (text: string, column?: string) =>
      `${/\\[\r\n]/.test(text) ? `DECLARE @note nvarchar(3750) = ${literal(kind, text)} ` : ''}EXEC sys.sp_addextendedproperty N'MS_Description', ${/\\[\r\n]/.test(text) ? '@note' : literal(kind, text)}, N'SCHEMA', ${literal(kind, t.schema ?? 'dbo')}, N'TABLE', ${literal(kind, t.name)}${column === undefined ? '' : `, N'COLUMN', ${literal(kind, column)}`}`
    return [...(t.comment ? [note(t.comment)] : []), ...t.columns.flatMap((c) => (c.comment ? [note(c.comment, c.name)] : []))]
  }
  if (!isPg(kind) && kind !== 'oracle') return []
  const out: string[] = []
  if (t.comment) out.push(`COMMENT ON TABLE ${qualify(kind, t)} IS ${literal(kind, t.comment)}`)
  for (const c of t.columns)
    if (c.comment) out.push(`COMMENT ON COLUMN ${qualify(kind, t)}.${quoteId(kind, c.name)} IS ${literal(kind, c.comment)}`)
  return out
}

/** CREATE TABLE and everything that belongs to it. Foreign keys can be left for later, for cyclic schemas. */
export function createTable(kind: DbKind, t: TableInfo, o: { foreignKeys?: boolean } = {}): string[] {
  kind = written(kind)
  const q = (s: string) => quoteId(kind, s)
  if (t.childOf) {
    const { bound, own, ...parent } = t.childOf,
      at = `ALTER TABLE ${qualify(kind, t)} ADD`,
      mine = <T extends { name: string }>(l: T[] | undefined) => (l ?? []).filter((x) => own.includes(x.name))
    return [
      `CREATE TABLE ${qualify(kind, t)} PARTITION OF ${qualify(kind, parent)} ${bound}${t.suffix ? ` ${t.suffix}` : ''}`,
      ...(t.primaryKey?.name && own.includes(t.primaryKey.name)
        ? [`${at} CONSTRAINT ${q(t.primaryKey.name)} PRIMARY KEY (${cols(kind, t.primaryKey.columns)})`]
        : []),
      ...mine(t.checks).map((c) => `${at} CONSTRAINT ${q(c.name)} CHECK (${c.expression})`),
      ...mine(t.indexes).map((i) => indexDdl(kind, t, i)),
      ...(o.foreignKeys === false ? [] : addForeignKeys(kind, t)),
      ...commentDdl(kind, t)
    ]
  }
  const pk = t.primaryKey?.columns ?? []
  const lines = t.columns.map((c) => '  ' + columnDdl(kind, c))
  const inlinePk = kind === 'sqlite' && pk.length === 1 && t.columns.some((c) => c.name === pk[0] && c.auto)
  if (inlinePk) lines[t.columns.findIndex((c) => c.name === pk[0])] = `  ${q(pk[0]!)} INTEGER PRIMARY KEY AUTOINCREMENT`
  else if (pk.length && kind !== 'clickhouse')
    lines.push(
      `  ${t.primaryKey!.name && !isMy(kind) && kind !== 'sqlite' && !isCql(kind) ? `CONSTRAINT ${q(t.primaryKey!.name)} ` : ''}PRIMARY KEY ${kind === 'sqlserver' && t.indexes.some((i) => /^CLUSTERED/.test(i.type ?? '')) ? 'NONCLUSTERED ' : ''}(${(t.partition ?? 1) > 1 ? [`(${cols(kind, pk.slice(0, t.partition))})`, ...pk.slice(t.partition).map(q)].join(', ') : keyCols(kind, t.primaryKey!)})`
    )
  for (const i of t.indexes) if (i.constraint && !i.def) lines.push(`  ${uniqueDdl(kind, i)}`)
  for (const c of t.checks ?? []) lines.push(`  ${c.name ? `CONSTRAINT ${q(c.name)} ` : ''}CHECK (${c.expression})`)
  const fks = o.foreignKeys === false || !DIALECTS[kind].foreignKeys ? [] : t.foreignKeys
  for (const f of fks) lines.push('  ' + fkDdl(kind, f))
  let sql = `CREATE TABLE ${qualify(kind, t)} (\n${lines.join(',\n')}\n)`
  if (kind === 'clickhouse') sql += `\n${t.suffix ?? `ENGINE = MergeTree ORDER BY ${pk.length ? `(${cols(kind, pk)})` : 'tuple()'}`}`
  else if (isCql(kind)) {
    const w = [
      ...(t.clustering ? [`CLUSTERING ORDER BY (${t.clustering})`] : []),
      ...(t.comment ? [`comment = ${literal(kind, t.comment)}`] : []),
      ...(t.suffix ? [t.suffix] : [])
    ]
    if (w.length) sql += ` WITH ${w.join('\n  AND ')}`
  } else if (t.suffix) sql += ` ${t.suffix}`
  if (isMy(kind) && t.comment) sql += ` COMMENT=${literal(kind, t.comment)}`
  return [sql, ...t.indexes.filter((i) => !i.constraint || i.def).map((i) => indexDdl(kind, t, i)), ...commentDdl(kind, t)]
}
export const addForeignKeys = (kind: DbKind, t: TableInfo): string[] =>
  kind === 'sqlite' || !DIALECTS[kind].foreignKeys
    ? []
    : t.foreignKeys
        .filter((f) => !t.childOf || t.childOf.own.includes(f.name))
        .map((f) => `ALTER TABLE ${qualify(kind, t)} ADD ${fkDdl(written(kind), f)}`)

/** A table edited in the UI: `was` names the column each new column came from. */
export interface TableEdit extends TableInfo {
  columns: (ColumnInfo & { was?: string })[]
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const normDefault = (d?: string | null) => (d ?? '').trim()

/** Statements that turn `from` into `to`. Throws when the database has no way to make a change in place. */
export function alterTable(kind: DbKind, from: TableInfo, to: TableEdit): string[] {
  kind = written(kind)
  const out: string[] = []
  const q = (s: string) => quoteId(kind, s)
  let at = qualify(kind, from)
  const alter = (s: string) => out.push(`ALTER TABLE ${at} ${s}`)
  const kept = new Map(to.columns.filter((c) => c.was).map((c) => [c.was!, c]))
  const now = (name: string) => kept.get(name)?.name ?? name
  const pick = (f: ForeignKeyInfo) => ({
    c: f.columns,
    s: f.refSchema,
    t: f.refTable,
    r: f.refColumns,
    d: action(f.onDelete),
    u: action(f.onUpdate)
  })

  // Dependants go first, so the columns under them are free to change.
  for (const f of from.foreignKeys) {
    const next = to.foreignKeys.find((x) => x.name === f.name)
    if (next && same(pick(next), pick({ ...f, columns: f.columns.map(now) }))) continue
    if (kind === 'sqlite') throw new Error('SQLite cannot drop or change a foreign key in place; recreate the table')
    alter(isMy(kind) ? `DROP FOREIGN KEY ${q(f.name)}` : `DROP CONSTRAINT ${q(f.name)}`)
  }
  const sameCheck = (l: CheckInfo[] | undefined, c: CheckInfo) => l?.some((x) => x.name === c.name && x.expression === c.expression)
  const newChecks = (to.checks ?? []).filter((c) => !sameCheck(from.checks, c)),
    oldChecks = (from.checks ?? []).filter((c) => !sameCheck(to.checks, c))
  if ((newChecks.length || oldChecks.length) && (kind === 'sqlite' || isCql(kind) || kind === 'clickhouse'))
    throw new Error(`${DIALECTS[kind].label} cannot change a check in place`)
  for (const c of oldChecks) {
    if (!c.name) throw new Error(`This check has no name to drop it by: ${c.expression}`)
    alter(kind === 'mysql' ? `DROP CHECK ${q(c.name)}` : `DROP CONSTRAINT ${q(c.name)}`)
  }
  const goneIdx: string[] = []
  for (const i of from.indexes) {
    const next = to.indexes.find((x) => x.name === i.name)
    if (
      next &&
      same(
        [next.columns, next.unique, next.def ?? '', next.body ?? '', indexSort(next), !!next.constraint],
        [i.columns.map(now), i.unique, i.def ?? '', i.body ?? '', indexSort(i), !!i.constraint]
      )
    )
      continue
    goneIdx.push(i.name)
    if (i.constraint && kind === 'sqlite') throw new Error('SQLite cannot change a UNIQUE constraint in place; recreate the table')
    out.push(dropIndex(kind, from, i))
  }
  const oldPk = from.primaryKey?.columns.map(now) ?? [],
    newPk = to.primaryKey?.columns ?? []
  const pkChanged = !same([oldPk, (from.primaryKey?.desc ?? []).map(now)], [newPk, to.primaryKey?.desc ?? []])
  if (pkChanged && (kind === 'sqlite' || kind === 'clickhouse' || isCql(kind)))
    throw new Error(`${DIALECTS[kind].label} cannot change a primary key in place`)
  if (pkChanged && oldPk.length)
    alter(
      isMy(kind) || (kind === 'oracle' && !from.primaryKey?.name)
        ? 'DROP PRIMARY KEY'
        : `DROP CONSTRAINT ${q(from.primaryKey?.name ?? `${from.name}_pkey`)}`
    )

  if (kind === 'keyspaces' && (from.columns.some((c) => !kept.has(c.name)) || to.columns.some((c) => c.was && c.was !== c.name)))
    throw new Error('Amazon Keyspaces can add columns, but not drop or rename them')
  for (const c of from.columns) if (!kept.has(c.name)) alter(isCql(kind) ? `DROP ${q(c.name)}` : `DROP COLUMN ${q(c.name)}`)
  for (const c of to.columns) {
    if (!c.was) {
      if (c.comment && kind === 'sqlserver')
        throw new Error('Column comments on SQL Server are extended properties and are not supported here')
      alter(kind === 'sqlserver' || kind === 'oracle' || isCql(kind) ? `ADD ${columnDdl(kind, c)}` : `ADD COLUMN ${columnDdl(kind, c)}`)
      if (c.comment && (isPg(kind) || kind === 'oracle')) out.push(`COMMENT ON COLUMN ${at}.${q(c.name)} IS ${literal(kind, c.comment)}`)
      continue
    }
    const old = from.columns.find((x) => x.name === c.was)!
    if (c.name !== old.name) {
      if (kind === 'sqlserver') out.push(`EXEC sp_rename ${literal(kind, `${at}.${q(old.name)}`)}, ${literal(kind, c.name)}, 'COLUMN'`)
      else if (isCql(kind)) alter(`RENAME ${q(old.name)} TO ${q(c.name)}`)
      else alter(`RENAME COLUMN ${q(old.name)} TO ${q(c.name)}`)
    }
    const type = c.type.trim() !== old.type.trim(),
      nullable = c.nullable !== old.nullable,
      def = normDefault(c.default) !== normDefault(old.default)
    const comment = (c.comment ?? '') !== (old.comment ?? '')
    if (c.auto !== undefined && !!c.auto !== !!old.auto && !isMy(kind))
      throw new Error('Adding or removing identity on an existing column is not supported')
    if (type || nullable || def) out.push(...alterColumn(kind, at, old, c, { type, nullable, def }))
    else if (isMy(kind) && (comment || !!c.auto !== !!old.auto)) alter(`MODIFY COLUMN ${columnDdl(kind, keepText(old, c))}`)
    if (comment && !isMy(kind)) {
      if (isPg(kind) || kind === 'oracle')
        out.push(`COMMENT ON COLUMN ${at}.${q(c.name)} IS ${literal(kind, c.comment || (kind === 'oracle' ? '' : null))}`)
      else if (kind === 'clickhouse') alter(`COMMENT COLUMN ${q(c.name)} ${literal(kind, c.comment ?? '')}`)
      else throw new Error(`${DIALECTS[kind].label}: column comments are not supported here`)
    }
  }
  if (pkChanged && newPk.length)
    alter(
      `ADD ${to.primaryKey?.name && !isMy(kind) ? `CONSTRAINT ${q(to.primaryKey.name)} ` : ''}PRIMARY KEY (${keyCols(kind, to.primaryKey!)})`
    )
  if ((to.comment ?? '') !== (from.comment ?? '')) {
    if (isPg(kind) || kind === 'oracle')
      out.push(`COMMENT ON TABLE ${at} IS ${literal(kind, to.comment || (kind === 'oracle' ? '' : null))}`)
    else if (isMy(kind)) alter(`COMMENT = ${literal(kind, to.comment ?? '')}`)
    else if (isCql(kind)) alter(`WITH comment = ${literal(kind, to.comment ?? '')}`)
    else if (kind === 'clickhouse') alter(`MODIFY COMMENT ${literal(kind, to.comment ?? '')}`)
    else throw new Error(`${DIALECTS[kind].label}: table comments are not supported here`)
  }
  if (to.name !== from.name) {
    out.push(renameObject(kind, { ...refOf(from) }, to.name))
    at = qualify(kind, { ...(from.schema ? { schema: from.schema } : {}), name: to.name })
  }
  const target = { ...(from.schema ? { schema: from.schema } : {}), name: to.name }
  for (const i of to.indexes)
    if (goneIdx.includes(i.name) || !from.indexes.some((x) => x.name === i.name)) {
      if (i.constraint && kind === 'sqlite') throw new Error('SQLite cannot change a UNIQUE constraint in place; recreate the table')
      out.push(indexDdl(kind, target, i))
    }
  for (const c of newChecks) out.push(`ALTER TABLE ${at} ADD ${c.name ? `CONSTRAINT ${q(c.name)} ` : ''}CHECK (${c.expression})`)
  for (const f of to.foreignKeys) {
    const old = from.foreignKeys.find((x) => x.name === f.name)
    if (old && same(pick(f), pick({ ...old, columns: old.columns.map(now) }))) continue
    if (kind === 'sqlite') throw new Error('SQLite cannot add a foreign key to an existing table; recreate the table')
    out.push(`ALTER TABLE ${at} ADD ${fkDdl(kind, f)}`)
  }
  return out
}
/** The changed column with the collation it has now. */
function keepText(old: ColumnInfo, c: ColumnInfo): ColumnInfo {
  const { collation: _, base: __, ...x } = c
  return { ...x, ...(old.collation ? { collation: old.collation } : {}), ...(c.type === old.type && old.base ? { base: old.base } : {}) }
}
function alterColumn(
  kind: DbKind,
  at: string,
  old: ColumnInfo,
  c: ColumnInfo,
  ch: { type: boolean; nullable: boolean; def: boolean }
): string[] {
  const q = quoteId(kind, c.name),
    out: string[] = [],
    a = `ALTER TABLE ${at} `
  const def = normDefault(c.default)
  if (isMy(kind)) return [`${a}MODIFY COLUMN ${columnDdl(kind, keepText(old, c))}`]
  if (kind === 'clickhouse')
    return [
      `${a}MODIFY COLUMN ${q} ${c.type}${def ? ` DEFAULT ${def}` : ''}`,
      ...(ch.def && !def ? [`${a}MODIFY COLUMN ${q} REMOVE DEFAULT`] : [])
    ]
  if (kind === 'oracle')
    return [
      `${a}MODIFY (${[q, ch.type ? c.type : '', ch.def ? `DEFAULT ${def || 'NULL'}` : '', ch.nullable ? (c.nullable ? 'NULL' : 'NOT NULL') : ''].filter(Boolean).join(' ')})`
    ]
  if (kind === 'sqlserver') {
    if (ch.def && normDefault(old.default)) {
      // The constraint that holds a default has a generated name.
      out.push(
        `DECLARE @c sysname = (SELECT d.name FROM sys.default_constraints d JOIN sys.columns c ON c.default_object_id = d.object_id WHERE d.parent_object_id = OBJECT_ID(${literal(kind, at)}) AND c.name = ${literal(kind, c.name)}); IF @c IS NOT NULL EXEC(${literal(kind, `${a}DROP CONSTRAINT `)} + QUOTENAME(@c))`
      )
    }
    if (ch.type || ch.nullable)
      out.push(`${a}ALTER COLUMN ${q} ${c.type}${collate(kind, keepText(old, c))} ${c.nullable ? 'NULL' : 'NOT NULL'}`)
    if (ch.def && def) out.push(`${a}ADD DEFAULT ${def} FOR ${q}`)
    return out
  }
  if (kind === 'sqlite' || isCql(kind))
    throw new Error(`${DIALECTS[kind].label} cannot change a column's type, default or NOT NULL in place`)
  if (ch.type)
    out.push(
      `${a}ALTER COLUMN ${q} ${isJdbc(kind) ? 'SET DATA TYPE' : 'TYPE'} ${c.type}${isPg(kind) && kind !== 'cockroachdb' && kind !== 'redshift' ? ` USING ${q}::${unsized(kind, c.type)}` : ''}`
    )
  if (ch.def) out.push(`${a}ALTER COLUMN ${q} ${def ? `SET DEFAULT ${def}` : 'DROP DEFAULT'}`)
  if (ch.nullable) out.push(`${a}ALTER COLUMN ${q} ${c.nullable ? 'DROP' : 'SET'} NOT NULL`)
  return out
}
const refOf = (t: TableInfo): ObjRef => ({
  ...(t.schema ? { schema: t.schema } : {}),
  name: t.name,
  kind: t.kind === 'collection' ? 'collection' : t.kind
})

function dropIndex(kind: DbKind, t: { schema?: string; name: string }, i: IndexInfo): string {
  const { name } = i,
    q = quoteId(kind, name)
  if (i.constraint && kind !== 'cockroachdb') return `ALTER TABLE ${qualify(kind, t)} DROP CONSTRAINT ${quoteId(kind, i.constraint)}`
  if (isMy(kind)) return `ALTER TABLE ${qualify(kind, t)} DROP INDEX ${q}`
  if (kind === 'clickhouse') return `ALTER TABLE ${qualify(kind, t)} DROP INDEX ${q}`
  if (kind === 'sqlserver') return `DROP INDEX ${q} ON ${qualify(kind, t)}`
  return `DROP INDEX ${qualify(kind, { ...(t.schema ? { schema: t.schema } : {}), name })}${i.constraint ? ' CASCADE' : ''}`
}
const WORD: Partial<Record<ObjRef['kind'], string>> = {
  table: 'TABLE',
  view: 'VIEW',
  matview: 'MATERIALIZED VIEW',
  function: 'FUNCTION',
  procedure: 'PROCEDURE',
  sequence: 'SEQUENCE',
  trigger: 'TRIGGER',
  type: 'TYPE',
  synonym: 'SYNONYM',
  package: 'PACKAGE',
  aggregate: 'AGGREGATE'
}

/** Whether a schema can be copied with everything in it, by the statements that made it. */
export const wholeCopy = (a: DbKind, b: DbKind, from: string, to: string): boolean =>
  a === b && DIALECTS[a].editStructure && (from === to || isMy(a) || a === 'postgres' || a === 'greenplum')
/** What can go along with columns, primary keys and rows. */
export const PARTS = ['indexes', 'foreignKeys', 'checks', 'triggers', 'views', 'routines'] as const
export type Part = (typeof PARTS)[number]
/** Those that make sense in the other database: code is written for one kind only. */
export function copyParts(a: DbKind, b: DbKind): Part[] {
  if (!DIALECTS[a].foreignKeys || !DIALECTS[b].foreignKeys) return []
  const alike = a === b || (isPg(a) && isPg(b)) || (isMy(a) && isMy(b))
  return PARTS.filter((p) => (p === 'indexes' || p === 'foreignKeys' ? true : p === 'checks' ? alike : a === b && !isJdbc(a)))
}
/** Undefined where that takes more than a name. */
export const createSchema = (kind: DbKind, name: string): string | undefined =>
  isMy(kind) || kind === 'clickhouse'
    ? `CREATE DATABASE ${quoteId(kind, name)}`
    : isPg(written(kind)) || written(kind) === 'sqlserver'
      ? `CREATE SCHEMA ${quoteId(kind, name)}`
      : undefined
export function dropObject(kind: DbKind, ref: ObjRef, cascade = false): string {
  kind = written(kind)
  if (kind === 'mongodb') return `${mongoColl(ref.name)}.drop()`
  if (kind === 'redis') return `DEL ${JSON.stringify(ref.name)}`
  const word = WORD[ref.kind]
  if (!word) throw new Error(`Cannot drop a ${ref.kind}`)
  const casc = cascade ? (kind === 'oracle' ? (ref.kind === 'table' ? ' CASCADE CONSTRAINTS' : '') : isPg(kind) ? ' CASCADE' : '') : ''
  if (ref.kind === 'trigger' && (isPg(kind) || isCql(kind)))
    return `DROP TRIGGER ${quoteId(kind, ref.name)} ON ${qualify(kind, { ...(ref.schema ? { schema: ref.schema } : {}), name: ref.detail ?? '' })}${casc}`
  // PostgreSQL overloads routines, so the argument types are part of the name.
  const args =
    (isPg(kind) || isCql(kind)) && (ref.kind === 'function' || ref.kind === 'aggregate' || ref.kind === 'procedure')
      ? `(${ref.detail ?? ''})`
      : ''
  const w = kind === 'clickhouse' && ref.kind === 'matview' ? 'VIEW' : word
  return `DROP ${w} ${qualify(kind, ref)}${args}${casc}`
}
export const mongoColl = (name: string) => (/^[A-Za-z_][\w]*$/.test(name) ? `db.${name}` : `db.getCollection(${JSON.stringify(name)})`)

export function truncateTable(kind: DbKind, ref: ObjRef): string {
  if (kind === 'sqlite') return `DELETE FROM ${qualify(kind, ref)}`
  if (kind === 'mongodb') return `${mongoColl(ref.name)}.deleteMany({})`
  if (kind === 'keyspaces') throw new Error('Amazon Keyspaces cannot empty a table; drop it and create it again')
  return `TRUNCATE TABLE ${qualify(kind, ref)}`
}
export const refreshView = (kind: DbKind, ref: ObjRef): string =>
  kind === 'oracle'
    ? `BEGIN DBMS_MVIEW.REFRESH(${literal(kind, qualify(kind, ref))}); END;`
    : `REFRESH MATERIALIZED VIEW ${prettyRef(kind, ref)}`
export function renameObject(kind: DbKind, ref: ObjRef, name: string): string {
  kind = written(kind)
  if (kind === 'mongodb') return `${mongoColl(ref.name)}.renameCollection(${JSON.stringify(name)})`
  if (kind === 'sqlserver') return `EXEC sp_rename ${literal(kind, qualify(kind, ref))}, ${literal(kind, name)}`
  if (kind === 'clickhouse')
    return `RENAME TABLE ${qualify(kind, ref)} TO ${qualify(kind, { ...(ref.schema ? { schema: ref.schema } : {}), name })}`
  if (isMy(kind)) return `RENAME TABLE ${qualify(kind, ref)} TO ${qualify(kind, { ...(ref.schema ? { schema: ref.schema } : {}), name })}`
  if (ref.kind === 'function' || ref.kind === 'procedure' || ref.kind === 'trigger')
    throw new Error('Rename this object by editing its DDL')
  if (kind === 'sqlite' && ref.kind !== 'table') throw new Error('SQLite can rename tables only')
  if (isCql(kind)) throw new Error('Cassandra cannot rename tables')
  return `ALTER ${WORD[ref.kind]} ${qualify(kind, ref)} RENAME TO ${quoteId(kind, name)}`
}
