import {
  baseType,
  DIALECTS,
  isJdbc,
  isMy,
  isPg,
  kindOfType,
  literal,
  numbered,
  prettyId,
  prettyRef,
  qualify,
  quoteId,
  written
} from '../shared/dialects.ts'
import { createFormatter } from '../shared/formats.ts'
import { splitStatements } from '../shared/split.ts'
import { addForeignKeys, createTable, exactColumn, indexDdl } from '../shared/sqlgen.ts'
import type { ColumnInfo, DataSource, DbKind, ForeignKeyInfo, ObjInfo, TableInfo } from '../shared/types.ts'
import { unreadOf } from '../shared/diff.ts'
import { aliasType, DbError, type Connection, type Driver, query, tryQuery } from './drivers/base.ts'
import { quiet } from './transfer.ts'

/** `ddl` writes statements that make the tables where there are none. `empty` is for tables that are there: their rows are replaced, and nothing else about them. No dump ever drops anything. */
interface DumpOptions {
  ddl: boolean
  data: boolean
  empty: boolean
  /** Kinds of objects that are left out of a whole schema. */
  skip?: ObjInfo['kind'][]
}
/** A file, or a database that runs it as it comes. */
type Target = { write(text: string): Promise<void> }
type Row = Record<string, any>
type Code = { name: string; kind: ObjInfo['kind']; text: string }

const CLAUSE =
  /^(SELECT|FROM|JOIN|WHERE|ON|GROUP|ORDER|HAVING|SET|VALUES|RETURNING|UPDATE|INTO|REFERENCES|EXEC|EXECUTE|CALL|USING|BY|LIMIT|UNION)$/
const PLAIN = /^(IN|AND|OR|NOT|EXISTS|AS|ANY|ALL|SOME|WHEN|THEN|ELSE|CASE|IF|WHILE|RETURN|BETWEEN|LIKE|OVER|FILTER|DISTINCT)$/
/** Objects a piece of SQL refers to, as far as that shows: names after the schema, after FROM and the like, and before a bracket. A column of the same name is none. */
export function mentions(sql: string, schema: string): Set<string> {
  const out = new Set<string>(),
    bare = sql.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ')
  let clause = '',
    before = '',
    last = '',
    end = 0
  for (const m of bare.matchAll(/"((?:[^"]|"")+)"|`((?:[^`]|``)+)`|\[((?:[^\]]|\]\])+)\]|([\p{L}_][\p{L}\p{N}_$#]*)/gu)) {
    const name = (m[1]?.replaceAll('""', '"') ?? m[2]?.replaceAll('``', '`') ?? m[3]?.replaceAll(']]', ']') ?? m[4]!).toLowerCase(),
      gap = bare.slice(end, m.index).trim(),
      word = m[4]?.toUpperCase() ?? ''
    end = m.index + m[0].length
    if (gap === '.') {
      if (last === schema.toLowerCase()) out.add(name)
    } else if (word && CLAUSE.test(word)) clause = word
    else if (word && PLAIN.test(word)) {
      /* no name */
    }
    // The schema itself, or an alias.
    else if (/^\s*\./.test(bare.slice(end, end + 20))) {
      /* what follows counts */
    } else if (
      /^\s*\(/.test(bare.slice(end, end + 20)) ||
      (/^(FROM|JOIN|UPDATE|INTO|REFERENCES|EXEC|EXECUTE|CALL|USING)$/.test(clause) &&
        (before === clause || gap.endsWith(',') || gap.endsWith('(')))
    )
      out.add(name)
    before = word
    last = name
  }
  return out
}
/** Objects with the ones they need first. What goes in a circle keeps its order. */
export function inOrder<T extends { name: string }>(list: T[], needs: (x: T) => Iterable<string>): T[] {
  const by = new Map<string, T[]>(),
    out: T[] = [],
    seen = new Set<T>()
  for (const x of list) by.set(x.name.toLowerCase(), [...(by.get(x.name.toLowerCase()) ?? []), x])
  const visit = (x: T): void => {
    if (seen.has(x)) return
    seen.add(x)
    for (const w of needs(x)) for (const y of by.get(w.toLowerCase()) ?? []) if (y !== x) visit(y)
    out.push(x)
  }
  for (const x of list) visit(x)
  return out
}

/** Permissions and row security of a table, a view or a PostgreSQL sequence. */
async function rights(kind: DbKind, c: Connection, t: { schema: string; name: string }, sequence = false): Promise<string[]> {
  const at = qualify(kind, t),
    on = `${sequence ? 'SEQUENCE ' : ''}${at}`,
    p = [t.schema, t.name],
    out: string[] = []
  const add = (privileges: string, to: string, again: boolean, columns = '') =>
    out.push(`GRANT ${privileges}${columns} ON ${on} TO ${to}${again ? ' WITH GRANT OPTION' : ''}`)
  if (kind === 'postgres' || kind === 'greenplum') {
    for (const r of await query(
      c,
      `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END AS g, string_agg(a.privilege_type, ', ' ORDER BY a.privilege_type) AS p, a.is_grantable AS o FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(c.relacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee WHERE n.nspname = $1 AND c.relname = $2 AND a.grantee <> c.relowner GROUP BY 1, 3 ORDER BY 1, 3`,
      p
    ))
      add(r['p'], r['g'], r['o'])
    if (sequence) return out
    for (const r of await query(
      c,
      `SELECT quote_ident(a.attname) AS col, CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END AS g, x.privilege_type AS p, x.is_grantable AS o FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attacl IS NOT NULL AND NOT a.attisdropped CROSS JOIN LATERAL aclexplode(a.attacl) x LEFT JOIN pg_roles r ON r.oid = x.grantee WHERE n.nspname = $1 AND c.relname = $2 ORDER BY 1, 2, 3`,
      p
    ))
      add(r['p'], r['g'], r['o'], ` (${r['col']})`)
    for (const r of await query(
      c,
      "SELECT quote_ident(policyname) AS n, permissive AS k, cmd, qual AS q, with_check AS w, (SELECT string_agg(CASE WHEN x = 'public' THEN 'PUBLIC' ELSE quote_ident(x) END, ', ') FROM unnest(roles) x) AS r FROM pg_policies WHERE schemaname = $1 AND tablename = $2 ORDER BY 1",
      p
    ))
      out.push(
        `CREATE POLICY ${r['n']} ON ${at} AS ${r['k']} FOR ${r['cmd']} TO ${r['r']}${r['q'] === null ? '' : ` USING (${r['q']})`}${r['w'] === null ? '' : ` WITH CHECK (${r['w']})`}`
      )
  } else if (kind === 'cockroachdb')
    for (const r of await tryQuery(
      c,
      "SELECT grantee AS g, is_grantable AS o, string_agg(privilege_type, ', ') AS p FROM information_schema.table_privileges WHERE table_schema = $1 AND table_name = $2 AND grantee NOT IN ('admin', 'root') GROUP BY 1, 2 ORDER BY 1, 2",
      p
    ))
      add(r['p'], quoteId(kind, r['g']), r['o'] === 'YES')
  else if (kind === 'sqlserver')
    for (const r of await query(
      c,
      'SELECT p.state_desc AS s, p.permission_name AS p, USER_NAME(p.grantee_principal_id) AS g, CASE WHEN p.minor_id > 0 THEN COL_NAME(p.major_id, p.minor_id) END AS col FROM sys.database_permissions p WHERE p.class = 1 AND p.major_id = OBJECT_ID(@p1) ORDER BY 3, 2, 4',
      [at]
    ))
      out.push(
        `${r['s'] === 'DENY' ? 'DENY' : 'GRANT'} ${r['p']} ON ${at}${r['col'] === null ? '' : ` (${quoteId(kind, r['col'])})`} TO ${quoteId(kind, r['g'])}${r['s'] === 'GRANT_WITH_GRANT_OPTION' ? ' WITH GRANT OPTION' : ''}`
      )
  else if (kind === 'oracle') {
    // The ALL_ views show only grants the user has a part in; the DBA_ ones need rights of their own.
    const read = async (dba: string, all: string): Promise<Row[]> => {
        try {
          return await query(c, dba, p)
        } catch {
          return query(c, all, p)
        }
      },
      who = (g: string) => (g === 'PUBLIC' ? g : quoteId(kind, g))
    for (const r of await read(
      'SELECT grantee AS g, privilege AS p, grantable AS o FROM dba_tab_privs WHERE owner = :1 AND table_name = :2 ORDER BY 1, 2',
      'SELECT grantee AS g, privilege AS p, grantable AS o FROM all_tab_privs WHERE table_schema = :1 AND table_name = :2 ORDER BY 1, 2'
    ))
      add(r['p'], who(r['g']), r['o'] === 'YES')
    for (const r of await read(
      'SELECT grantee AS g, privilege AS p, grantable AS o, column_name AS col FROM dba_col_privs WHERE owner = :1 AND table_name = :2 ORDER BY 1, 2, 4',
      'SELECT grantee AS g, privilege AS p, grantable AS o, column_name AS col FROM all_col_privs WHERE table_schema = :1 AND table_name = :2 ORDER BY 1, 2, 4'
    ))
      add(r['p'], who(r['g']), r['o'] === 'YES', ` (${quoteId(kind, r['col'])})`)
  }
  return out
}

const LEFT_OUT: Partial<Record<DbKind, string>> = {
  postgres:
    'owners, tablespaces and storage settings, aggregates and operators, rules, extended statistics, publications, replica identity, permissions on functions, comments on views and indexes',
  greenplum: 'owners, distribution and storage settings, rules, permissions on functions',
  cockroachdb: 'owners, zone configurations, permissions on functions',
  mysql: 'events, users and their permissions',
  mariadb: 'events, users and their permissions',
  sqlserver:
    'owners, filegroups, partitioning and compression, full-text indexes, table types, names of defaults, disabled checks, permissions on procedures and functions, comments on views',
  oracle: 'tablespaces, permissions on procedures and packages, jobs',
  redshift: 'owners, distribution and sort keys, permissions'
}

/** An error in MySQL where a target cannot take rows back; its client stops there. */
const cannotUndo = (schema: string, names: string[]) =>
  `FROM information_schema.tables t LEFT JOIN information_schema.engines e ON e.engine = t.engine WHERE t.table_schema = ${literal('mysql', schema)} AND t.table_name IN (${names.map((n) => literal('mysql', n)).join(', ')}) AND COALESCE(e.transactions, 'NO') <> 'YES'`
const TALLY = 'temp."odbt_check"',
  NOT_UTF8 = 'This file is UTF-8 and was read as something else',
  SHAPE = /^(hierarchyid|geography|geometry|geom(etry)?collection|(multi)?(point|linestring|polygon))\b/i

/** The code of a view, a routine and so on. Where one is there already, that is an error and nothing to replace. */
export async function sourceText(conn: Connection, driver: Driver, kind: DbKind, schema: string, x: ObjInfo): Promise<string> {
  try {
    let d = (await driver.ddl?.(conn, { ...x, schema }))?.trim() ?? ''
    if (isMy(kind)) return d
    // CockroachDB names the database too, which may be another one where this runs.
    if (kind === 'cockroachdb')
      d = d.replaceAll(
        `${prettyId(kind, (await query(conn, 'SELECT current_database() AS d'))[0]!['d'])}.${prettyId(kind, schema)}.`,
        `${prettyId(kind, schema)}.`
      )
    return d.replace(/^CREATE OR REPLACE /, 'CREATE ')
  } catch (e) {
    return `-- ${x.name}: ${(e as Error).message.replace(/\s+/g, ' ')}`
  }
}

/** How a sequence of PostgreSQL counts, in the words of its statements. What a new one does by itself needs none. */
const counting = (o: Row | undefined): string | undefined =>
  !o || (o['s'] === '1' && o['i'] === '1' && o['a'] === '1' && /^(32767|2147483647|9223372036854775807)$/.test(o['b']) && !o['y'])
    ? undefined
    : `INCREMENT BY ${o['i']} MINVALUE ${o['a']} MAXVALUE ${o['b']} START WITH ${o['s']}${o['y'] ? ' CYCLE' : ''}`
/** The same for one that is there already, which begins anew, or with its next number. */
const again = (o: Row | undefined, next: string = o?.['s']): string | undefined =>
  counting(o) ? `${counting(o)} RESTART WITH ${next}` : o && next !== '1' ? `RESTART WITH ${next}` : undefined
/** Takes a number of a sequence of SQL Server. In a batch of its own, as a file over JDBC is not cut by GO, and a variable can be declared only once. */
const used = (at: string): string => `EXEC(${literal('sqlserver', `DECLARE @used sql_variant; SET @used = NEXT VALUE FOR ${at}`)})`
/** The sequence that came with a column, whatever its name is where this runs, counts like this. */
const recount = (kind: DbKind, at: string, column: string, how: string): string =>
  `DO $odbt$ DECLARE s text := pg_get_serial_sequence(${literal(kind, at)}, ${literal(kind, column)}); BEGIN IF s IS NOT NULL THEN EXECUTE 'ALTER SEQUENCE ' || s || ' ${how}'; END IF; END $odbt$`
/** Moves a sequence of PostgreSQL to the furthest of these numbers that it can give, and never back: those given out since must not come again. They may ask for its step `odbt.i` and its limits `odbt.a` and `odbt.b`. `may`: only where the account has the right to. */
const forward = (
  seq: string,
  to: string[],
  may = false
): string => `DO $odbt$ <<odbt>> DECLARE s regclass := ${seq}; i bigint; a bigint; b bigint; m numeric; v bigint; c boolean; BEGIN
  IF s IS NULL${may ? " OR NOT has_sequence_privilege(s, 'UPDATE') OR NOT has_sequence_privilege(s, 'SELECT')" : ''} THEN RETURN; END IF;
  IF current_setting('server_version_num')::int >= 100000 THEN SELECT p.seqincrement, p.seqmin, p.seqmax INTO i, a, b FROM pg_catalog.pg_sequence p WHERE p.seqrelid = s;
  ELSE EXECUTE 'SELECT increment_by, min_value, max_value FROM ' || s INTO i, a, b; END IF;
  EXECUTE 'SELECT last_value, is_called FROM ' || s INTO v, c;
  FOREACH m IN ARRAY ARRAY[${to.join(', ')}]::numeric[] LOOP
    IF m BETWEEN a AND b AND (i > 0 AND m > v OR i < 0 AND m < v OR m = v AND NOT c) THEN PERFORM setval(s, m::bigint); v := m; c := true; END IF;
  END LOOP;
END $odbt$`
/** The statements that make a table, with how it numbers its rows: the list of columns only says that it does. */
export async function definition(
  conn: Connection,
  kind: DbKind,
  schema: string,
  t: TableInfo,
  /** `open`: every column takes given numbers. */ o?: Parameters<typeof createTable>[2] & { open?: boolean }
): Promise<string[]> {
  kind = written(kind)
  const at = qualify(kind, { schema, name: t.name }),
    text = (s: string) => literal(kind, s),
    own: [ColumnInfo, Row][] = [],
    free = new Set<string>()
  if (kind === 'postgres')
    for (const c of t.columns.filter((c) => numbered(c) && !c.generated)) {
      const its = `pg_get_serial_sequence(${text(at)}, ${text(c.name)})::regclass`,
        from = c.default ? sequenceOf(kind, schema, c.default) : undefined,
        r = (
          await tryQuery(
            conn,
            `SELECT a.attidentity::text AS w, seqrelid IS DISTINCT FROM ${its}::oid AS f, seqstart::text AS s, seqincrement::text AS i, seqmin::text AS a, seqmax::text AS b, seqcycle AS y FROM pg_catalog.pg_sequence JOIN pg_catalog.pg_attribute a ON a.attrelid = ${text(at)}::regclass AND a.attname = ${text(c.name)} WHERE seqrelid = ${from ?? its}`
          )
        )[0]
      // Only a new sequence that is its own makes the column a serial.
      if (r?.['f'] || (c.default && !from)) free.add(c.name)
      else if (r) own.push([c, r])
    }
  const out = createTable(
    kind,
    free.size ? { ...t, columns: t.columns.map((c) => (free.has(c.name) ? { ...c, default: `(${c.default})` } : c)) } : t,
    o
  )
  if (kind === 'sqlserver')
    for (const r of await tryQuery(
      conn,
      `SELECT name AS n, CONVERT(varchar(40), seed_value) AS s, CONVERT(varchar(40), increment_value) AS i FROM sys.identity_columns WHERE object_id = OBJECT_ID(${text(at)})`
    )) {
      const of = `${quoteId(kind, r['n'])} ${t.columns.find((c) => c.name === r['n'])?.type} IDENTITY`
      out[0] = out[0]!.replace(`${of}(1,1)`, () => `${of}(${r['s']},${r['i']})`)
    }
  if (kind === 'oracle')
    for (const r of await tryQuery(
      conn,
      `SELECT i.column_name AS n, i.generation_type AS g, i.identity_options AS o, c.default_on_null AS z FROM all_tab_identity_cols i JOIN all_tab_columns c ON c.owner = i.owner AND c.table_name = i.table_name AND c.column_name = i.column_name WHERE i.owner = ${text(schema)} AND i.table_name = ${text(t.name)}`
    )) {
      const c = t.columns.find((x) => x.name === r['n']),
        of = `${quoteId(kind, r['n'])} ${c?.type} GENERATED `,
        is = (w: string) => new RegExp(`${w}: ([-\\w]+)`).exec(r['o'] ?? '')?.[1],
        how = [
          ...[
            ['START WITH', 'START WITH'],
            ['INCREMENT BY', 'INCREMENT BY'],
            ['MINVALUE', 'MIN_VALUE'],
            ['MAXVALUE', 'MAX_VALUE']
          ].flatMap(([w, k]) => (is(k!) === undefined ? [] : [`${w} ${is(k!)}`])),
          ...(is('CACHE_SIZE') === undefined || is('CACHE_SIZE') === '20'
            ? []
            : [is('CACHE_SIZE') === '0' ? 'NOCACHE' : `CACHE ${is('CACHE_SIZE')}`]),
          ...(is('CYCLE_FLAG') === 'Y' ? ['CYCLE'] : []),
          ...(is('ORDER_FLAG') === 'Y' ? ['ORDER'] : [])
        ]
      out[0] = out[0]!.replace(
        `${of}BY DEFAULT AS IDENTITY`,
        () =>
          `${of}${r['g'] === 'ALWAYS' && !o?.open ? 'ALWAYS' : r['z'] === 'YES' ? 'BY DEFAULT ON NULL' : 'BY DEFAULT'} AS IDENTITY${how.length ? ` (${how.join(' ')})` : ''}`
      )
    }
  for (const [c, r] of own) {
    const how = counting(r),
      of = `${quoteId(kind, c.name)} ${c.type} GENERATED `
    if (r['w'])
      out[0] = out[0]!.replace(
        `${of}BY DEFAULT AS IDENTITY`,
        () => `${of}${r['w'] === 'a' && !o?.open ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY${how ? ` (${how})` : ''}`
      )
    else if (how) out.push(recount(kind, at, c.name, again(r)!))
  }
  return out
}
/** A column that takes no number but its own, and its table. */
interface Always {
  t: string
  c: string
}
/** The sequences to look after. */
interface Which {
  own: boolean
  free: boolean
}
/** The sequence that a default takes its numbers from, and nothing else, as the database writes its name. */
function sequenceOf(as: DbKind, schema: string, d: string): string | undefined {
  if (/^(postgres|cockroachdb)$/.test(as)) {
    const m = /^\(*nextval\(('(?:[^']|'')+')(?:::regclass)?\)\)*$/i.exec(d)
    return m ? `${m[1]}::regclass` : undefined
  }
  if (as === 'mariadb') return /^\(*nextval\(((?:`(?:[^`]|``)+`\.)?`(?:[^`]|``)+`)\)\)*$/i.exec(d)?.[1]
  if (as === 'sqlserver') return /^\(*NEXT VALUE FOR ((?:\[(?:[^\]]|\]\])+\]\.)?\[(?:[^\]]|\]\])+\])\)*$/i.exec(d)?.[1]
  if (as !== 'oracle') return undefined
  const id = '"[^"]+"|[\\p{L}][\\p{L}\\p{N}_$#]*',
    m = new RegExp(`^\\s*(?:(${id})\\s*\\.\\s*)?(${id})\\s*\\.\\s*"?nextval"?\\s*$`, 'iu').exec(d),
    name = (x: string) => (x.startsWith('"') ? x : `"${x.toUpperCase()}"`)
  return m ? `${m[1] ? name(m[1]) : `"${schema}"`}.${name(m[2]!)}` : undefined
}
const oracleSequence = (seq: string): string => {
  const [owner, name] = [...seq.matchAll(/"([^"]+)"/g)].map((m) => literal('oracle', m[1]!))
  return `sequence_owner = ${owner} AND sequence_name = ${name}`
}
/** `gaps`: not every number between its ends is there. */
type Span = [low: bigint, high: bigint, gaps?: true]
/** The numbers of a column in what was written, and those within the limits of its sequence, which it may have given. */
interface Reach {
  t: TableInfo
  c: ColumnInfo
  /** What names the sequence, where it is not only known by its column. */ seq?: string
  /** It is one that a default takes from, and does not belong to the column. */ free: boolean
  /** From the lowest to the highest. Between two of them no row has a number. */ all: Spans
}
/** Numbers as the stretches they lie in. Beyond a certain count those closest to each other become one, but never across the end of a sequence. */
export class Spans {
  list: Span[] = []
  private last = 0
  private readonly ends: bigint[]
  constructor(
    private readonly low: bigint,
    private readonly high: bigint,
    private readonly most = 64
  ) {
    // The highest number before each gap that has to stay: that before the lowest, the highest, and those of the usual types.
    this.ends = [low - 1n, high, 32767n, 2147483647n]
  }
  add(v: bigint): void {
    const { list } = this,
      was = list[this.last]
    if (was && v >= was[0] && v <= was[1]) return
    // The first one that ends at the number before this one, or later.
    let from = 0,
      to = list.length
    while (from < to) {
      const mid = (from + to) >> 1
      if (list[mid]![1] + 1n < v) from = mid + 1
      else to = mid
    }
    this.last = from
    const at = list[from],
      next = list[from + 1]
    if (!at || v < at[0] - 1n) {
      list.splice(from, 0, [v, v])
      if (list.length > 2 * this.most) this.join()
    } else if (v < at[0]) at[0] = v
    else if (v > at[1]) {
      at[1] = v
      if (next && next[0] === v + 1n) {
        at[1] = next[1]
        if (next[2]) at[2] = true
        list.splice(from + 1, 1)
      }
    }
  }
  /** Many at once, as there may be one to do for every row. */
  private join(): void {
    const { list } = this,
      gaps = list.flatMap(([b], i) => {
        const a = list[i - 1]?.[1]
        return a === undefined || this.ends.some((e) => a <= e && e < b) ? [] : [{ i, size: b - a }]
      }),
      gone = new Set(
        gaps
          .sort((x, y) => (x.size < y.size ? -1 : x.size > y.size ? 1 : 0))
          .slice(0, list.length - this.most)
          .map((x) => x.i)
      )
    this.list = []
    for (const [i, x] of list.entries())
      if (gone.has(i)) {
        this.list.at(-1)![1] = x[1]
        this.list.at(-1)![2] = true
      } else this.list.push(x)
    this.last = 0
  }
  /** The furthest one within the limits it was made for. */
  given(down: boolean): bigint | undefined {
    const { list, low, high } = this,
      s = down ? list.find((x) => x[1] >= low) : list.findLast((x) => x[0] <= high),
      v = s && (down ? (s[0] > low ? s[0] : low) : s[1] < high ? s[1] : high)
    return v !== undefined && v >= low && v <= high ? v : undefined
  }
  /** Whether a sequence could end where only the rows tell which numbers are there. */
  get vague(): boolean {
    return this.list.some((x) => x[2])
  }
  /** The same in SQL, for the limits and the step of a sequence that are only known where it runs. Where one of them lies among numbers that have become one stretch, the rows there tell: `rows` are the table and the column, for which the names of the limits must be clear without doubt. If they are kept from the account, it is taken to have come to its end, rather than to give a number twice. */
  within(step: string, low: string, high: string, rows: { at: string; q: string }): string {
    const there = (f: string, limit: string) => `(SELECT ${f}(odbt_r.${rows.q}) FROM ${rows.at} odbt_r WHERE odbt_r.${rows.q} ${limit})`,
      up = this.list
        .toReversed()
        .flatMap(([a, b, gaps]) => [
          `WHEN ${b} <= ${high} THEN ${b}`,
          ...(a === b ? [] : [`WHEN ${a} <= ${high} THEN ${gaps ? `COALESCE(${there('MAX', `<= ${high}`)}, ${high})` : high}`])
        ]),
      down = this.list.flatMap(([a, b, gaps]) => [
        `WHEN ${a} >= ${low} THEN ${a}`,
        ...(a === b ? [] : [`WHEN ${b} >= ${low} THEN ${gaps ? `COALESCE(${there('MIN', `>= ${low}`)}, ${low})` : low}`])
      ])
    return `CASE WHEN ${step} > 0 THEN CASE ${up.join(' ')} END ELSE CASE ${down.join(' ')} END END`
  }
}

class Dump {
  private readonly kind: DbKind
  private readonly own: boolean
  private readonly full: (name: string) => string
  /** After an error SQL Server ends the transaction and goes on with the next batch, which then must do nothing. */
  private check = ''
  constructor(
    private readonly conn: Connection,
    private readonly driver: Driver,
    source: DataSource,
    private readonly schema: string,
    private readonly out: Target,
    private readonly progress: (s: string) => void
  ) {
    this.kind = source.kind
    this.own = this.kind === 'postgres' || this.kind === 'greenplum'
    this.full = (name) => qualify(this.kind, { schema, name })
  }
  private async put(s: string): Promise<void> {
    await this.out.write(s.trim().replace(/;$/, '') + (this.kind === 'sqlserver' ? ';\nGO\n' : ';\n') + this.check + '\n')
  }
  private rows(sql: string, params: string[] = []): Promise<Row[]> {
    return query(this.conn, sql, params)
  }
  /** The tables asked for, parents before their partitions and children, and keyed tables before those that refer to them where that is possible. */
  private async tables(names: string[] | undefined): Promise<{ all: TableInfo[]; described: TableInfo[]; real: TableInfo[] }> {
    const { schema } = this,
      described: TableInfo[] = []
    // A JDBC driver is asked for every table by itself, which takes long where there are many, and knows of no partitions.
    for (const n of isJdbc(this.kind) && names ? names : [undefined]) described.push(...(await this.driver.describe(this.conn, schema, n)))
    const wanted = new Set(names ?? described.map((t) => t.name))
    // Those of a part would be left out.
    if (described.some((t) => t.unknown?.includes('partitions') && wanted.has(t.name) && (!names || t.parted)))
      throw new DbError(
        'How the tables are divided could not be read, so nothing was exported. Try again, or with an account that may read the catalog.'
      )
    if (this.kind === 'sqlite') {
      const made = new Set(
        (
          await tryQuery(this.conn, "SELECT name AS n FROM pragma_table_list WHERE schema = ? AND type IN ('virtual', 'shadow')", [schema])
        ).map((r) => r['n'])
      )
      for (const t of described) if (made.has(t.name)) t.external = true
    }
    // A partitioned table is nothing without its partitions.
    for (let n = -1; n !== wanted.size;) {
      n = wanted.size
      for (const t of described) if (t.childOf?.schema === schema && wanted.has(t.childOf.name)) wanted.add(t.name)
    }
    const all = described.filter((t) => wanted.has(t.name)),
      up = (t: TableInfo) => [
        ...(t.childOf?.schema === schema ? [t.childOf.name] : []),
        ...(t.suffix?.startsWith('INHERITS') ? mentions(t.suffix, schema) : [])
      ]
    const real = inOrder(
      inOrder(
        all.filter((t) => t.kind === 'table' && !t.external),
        (t) => t.foreignKeys.filter((f) => (f.refSchema ?? schema) === schema).map((f) => f.refTable)
      ),
      up
    )
    if (this.own)
      for (const t of real)
        if (t.suffix?.startsWith('PARTITION BY'))
          for (const r of await this.rows(
            'SELECT n.nspname AS s, k.relname AS n FROM pg_inherits i JOIN pg_class k ON k.oid = i.inhrelid JOIN pg_namespace n ON n.oid = k.relnamespace JOIN pg_class c ON c.oid = i.inhparent JOIN pg_namespace m ON m.oid = c.relnamespace WHERE m.nspname = $1 AND c.relname = $2',
            [schema, t.name]
          ))
            if (!real.some((x) => r['s'] === schema && x.name === r['n']))
              throw new DbError(`${r['s']}.${r['n']} is a partition of ${t.name} that this file cannot hold`)
    for (const t of all)
      if (t.external)
        await this.out.write(
          `-- ${t.name.replace(/\s+/g, ' ')} is a ${this.kind === 'sqlite' ? 'virtual table, or part of one,' : 'foreign table'} and is not included.\n`
        )
    return { all, described, real }
  }

  /** Types made from a built-in one, wherever they live. One that is there already stays. */
  private async types(names: string[]): Promise<void> {
    for (const n of new Set(names)) {
      const a = await aliasType(this.conn, n),
        text = (s: string) => literal('sqlserver', s)
      if (!a) continue
      if (a.schema !== this.schema)
        await this.put(`IF SCHEMA_ID(${text(a.schema)}) IS NULL EXEC(${text(`CREATE SCHEMA ${quoteId('sqlserver', a.schema)}`)})`)
      await this.put(
        `IF TYPE_ID(${text(n)}) IS NULL CREATE TYPE ${n} FROM ${a.base}${a.nullable ? '' : ' NOT NULL'} ELSE IF NOT EXISTS (SELECT 1 FROM sys.types WHERE user_type_id = TYPE_ID(${text(n)}) AND ${a.same}) BEGIN ROLLBACK; RAISERROR(${text(`The type ${n} is not ${a.base} here and would change what is written; nothing was changed`.replaceAll('%', '%%'))}, 16, 1); SET NOEXEC ON; END`
      )
    }
  }
  /** A varchar column elsewhere may use another code page, and would get question marks for what that does not have. */
  private async codePages(real: TableInfo[], made = false): Promise<void> {
    for (const t of real) {
      const at = this.full(t.name),
        cols = await this.rows(
          "SELECT c.name AS n, COLLATIONPROPERTY(c.collation_name, 'CodePage') AS p FROM sys.columns c WHERE c.object_id = OBJECT_ID(@p1) AND c.is_computed = 0 AND TYPE_NAME(c.system_type_id) IN ('char', 'varchar', 'text')" +
            (made ? ' AND c.user_type_id <> c.system_type_id' : ''),
          [at]
        )
      for (const c of cols)
        if (
          (
            await this.rows(
              `SELECT TOP 1 1 AS x FROM ${at} WHERE PATINDEX(N'%[^' + NCHAR(1) + N'-' + NCHAR(127) + N']%', CONVERT(nvarchar(max), ${quoteId('sqlserver', c['n'])}) COLLATE Latin1_General_BIN2) > 0`
            )
          ).length
        )
          await this.put(
            `IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(${literal('sqlserver', at)}) AND name = ${literal('sqlserver', c['n'])} AND TYPE_NAME(system_type_id) IN ('char', 'varchar', 'text') AND COLLATIONPROPERTY(collation_name, 'CodePage') NOT IN (${Number(c['p'])}, 65001)) BEGIN ${made ? 'ROLLBACK; ' : ''}RAISERROR(${literal('sqlserver', `${t.name}.${c['n']} uses another code page here and cannot hold this text; nothing was changed`.replaceAll('%', '%%'))}, 16, 1); SET NOEXEC ON; END`
          )
    }
  }
  /** What this account does not see would be missing, and is lost where the file replaces rows. */
  private hidden(t: string, why: string): never {
    throw new DbError(`${t}: ${why}. The file would be incomplete; use an account that sees everything.`, { code: 'NOT_ALL_SEEN' })
  }
  private async seesAll(real: TableInfo[]): Promise<void> {
    const { kind, schema, conn } = this,
      has = new Set(real.map((t) => t.name)),
      rows = 'row-level security may hide rows from this account'
    // The database then says so by itself, instead of leaving rows out.
    if (this.own)
      await conn.run('SET row_security = off', quiet).catch(() => {
        /* before 9.5 there is none */
      })
    else if (kind === 'cockroachdb') {
      for (const r of await tryQuery(
        conn,
        'SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relrowsecurity',
        [schema]
      ))
        if (has.has(r['t'])) this.hidden(r['t'], rows)
    } else if (kind === 'sqlserver') {
      for (const r of await tryQuery(
        conn,
        "SELECT OBJECT_NAME(c.object_id) AS t, c.name AS c FROM sys.columns c WHERE c.is_masked = 1 AND OBJECT_SCHEMA_NAME(c.object_id) = @p1 AND COALESCE(HAS_PERMS_BY_NAME(QUOTENAME(@p1) + '.' + QUOTENAME(OBJECT_NAME(c.object_id)), 'OBJECT', 'UNMASK'), HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'UNMASK'), 0) = 0",
        [schema]
      ))
        if (has.has(r['t'])) this.hidden(r['t'], `the values of ${r['c']} are masked for this account`)
    } else if (kind === 'oracle') {
      const free = new Set(
        (
          await this.rows(
            "SELECT privilege AS p FROM session_privs WHERE privilege LIKE 'EXEMPT%' UNION ALL SELECT 'EXEMPT ACCESS POLICY' FROM dual WHERE USER = 'SYS'"
          )
        ).map((r) => r['p'])
      )
      if (!free.has('EXEMPT ACCESS POLICY'))
        for (const r of await this.rows(
          "SELECT object_name AS t FROM all_policies WHERE object_owner = :1 AND sel = 'YES' AND enable = 'YES'",
          [schema]
        ))
          if (has.has(r['t'])) this.hidden(r['t'], rows)
      // Not every account may ask.
      if (!free.has('EXEMPT REDACTION POLICY'))
        for (const r of await tryQuery(conn, 'SELECT object_name AS t, column_name AS c FROM redaction_columns WHERE object_owner = :1', [
          schema
        ]))
          if (has.has(r['t'])) this.hidden(r['t'], `the values of ${r['c']} are masked for this account`)
    }
  }
  /** All tables as they were at one moment. */
  private async still(on: boolean): Promise<void> {
    const { kind, conn } = this,
      run = (s: string) => conn.run(s, quiet)
    if (isPg(kind) && kind !== 'redshift') await run(on ? `BEGIN${this.own ? ' ISOLATION LEVEL REPEATABLE READ' : ''} READ ONLY` : 'COMMIT')
    else if (isMy(kind)) {
      if (on) await run('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ')
      await run(on ? 'START TRANSACTION WITH CONSISTENT SNAPSHOT' : 'COMMIT')
    } else if (kind === 'oracle') await run(on ? 'SET TRANSACTION READ ONLY' : 'COMMIT')
    else if (kind === 'sqlite') await run(on ? 'BEGIN' : 'COMMIT')
    else if (
      kind === 'sqlserver' &&
      (await this.rows('SELECT snapshot_isolation_state AS s FROM sys.databases WHERE database_id = DB_ID()'))[0]?.['s'] === 1
    ) {
      if (on) await run('SET TRANSACTION ISOLATION LEVEL SNAPSHOT')
      await run(on ? 'BEGIN TRANSACTION' : 'COMMIT TRANSACTION')
    }
  }
  /** Writes the rows; how many of each table. `follow`: with how far the numbers it gives have got. */
  private async data(real: TableInfo[], follow?: Which, always: Always[] = []): Promise<Map<string, number>> {
    await this.seesAll(real)
    if (follow) await this.limits(real, follow)
    await this.still(true)
    // For a few seconds after a table was altered Oracle cannot tell which side of that this moment is on.
    if (this.kind === 'oracle')
      for (let n = 0; ; n++) {
        try {
          for (const t of real) await this.rows(`SELECT 1 AS x FROM ${this.full(t.name)} WHERE ROWNUM = 1`)
          break
        } catch (e: any) {
          if (n > 9 || !/ORA-01466/.test(e.message)) throw e
        }
        await this.still(false)
        await new Promise((ok) => setTimeout(ok, 1000))
        await this.still(true)
      }
    const counts = await this.contents(real, always)
    await this.still(false)
    return counts
  }
  private async contents(real: TableInfo[], always: Always[]): Promise<Map<string, number>> {
    const { kind, conn, out } = this,
      counts = new Map<string, number>()
    // Shapes go as their bytes, and an offset of its own would become UTC.
    const shape = (c: ColumnInfo) => (kind === 'sqlserver' || isMy(kind)) && SHAPE.test(baseType(c)),
      pick = (c: ColumnInfo) => {
        const q = quoteId(kind, c.name)
        return shape(c)
          ? `${isMy(kind) ? `CONCAT('0x', HEX(${q}))` : `CONVERT(varbinary(max), ${q})`} AS ${q}`
          : kind === 'sqlserver' && /^datetimeoffset/.test(baseType(c))
            ? `CONVERT(varchar(34), ${q}) AS ${q}`
            : exactColumn(kind, c)
      }
    // SQL Server says nothing about its policies to an account that may not change them. What it counted itself tells.
    const unsure =
      kind === 'sqlserver' &&
      !(
        await this.rows(
          "SELECT 1 AS x WHERE HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'ALTER ANY SECURITY POLICY') = 1 AND NOT EXISTS (SELECT 1 FROM sys.security_policies WHERE is_enabled = 1)"
        ).catch(() => [1])
      ).length
    const known = new Map(real.map((t) => [t.name, t])),
      above = (t: TableInfo): TableInfo[] => {
        const up = t.childOf?.schema === this.schema ? known.get(t.childOf.name) : undefined
        return up ? [up, ...above(up)] : []
      }
    for (const t of real) {
      // Its rows are in its partitions.
      if (t.suffix?.startsWith('PARTITION BY')) continue
      this.progress(t.name)
      const cols = t.columns.filter((c) => !c.generated),
        at = this.full(t.name),
        identity = written(kind) === 'sqlserver' && cols.some((c) => c.auto),
        // A partition has the numbers of its table.
        its = [t, ...above(t)].flatMap((x) =>
          cols.flatMap((c, i) => {
            const n = this.reach.get(`${x.name}\0${c.name}`)
            return n ? [{ i, n }] : []
          })
        )
      if (identity) await this.put(`SET IDENTITY_INSERT ${at} ON`)
      let rows = 0,
        f: ReturnType<typeof createFormatter> | undefined
      // Columns this account may not read are not even listed; this asks for them.
      if (isMy(kind)) await conn.run(`SELECT * FROM ${at} LIMIT 0`, quiet)
      await conn
        .run(
          `SELECT ${cols.map(pick).join(', ')} FROM ${this.own ? 'ONLY ' : ''}${at}`,
          {
            columns: (c) => {
              f = createFormatter({
                format: 'sql-insert',
                columns: c.map((x, i) => ({
                  ...x,
                  type: baseType(cols[i]!),
                  kind: shape(cols[i]!) ? 'binary' : kindOfType(baseType(cols[i]!))
                })),
                sql: {
                  kind,
                  file: true,
                  table: t,
                  ref: { schema: this.schema, name: t.name, kind: 'table' },
                  ...([t, ...above(t)].some((x) => always.some((a) => a.t === x.name)) ? { clause: 'OVERRIDING SYSTEM VALUE' } : {})
                }
              })
            },
            rows: async (r) => {
              let s = ''
              for (const x of r) {
                s += f!.row(x)
                for (const { i, n } of its) {
                  const v = /^-?\d+$/.test(String(x[i])) ? BigInt(String(x[i])) : undefined
                  if (v !== undefined) n.all.add(v)
                }
              }
              await out.write(s)
              rows += r.length
              this.progress(`${t.name}: ${rows}`)
              return true
            }
          },
          { written: true }
        )
        .catch((e: Error) => {
          if (this.own && /row-level security/i.test(e.message)) this.hidden(t.name, 'row-level security hides rows from this account')
          throw e
        })
      if (
        unsure &&
        rows <
          Number(
            (await this.rows('SELECT SUM(rows) AS n FROM sys.partitions WHERE object_id = OBJECT_ID(@p1) AND index_id < 2', [at]))[0]?.[
              'n'
            ] ?? 0
          )
      )
        this.hidden(t.name, 'row-level security hides rows from this account')
      counts.set(t.name, rows)
      await out.write((f?.end() ?? '') + (kind === 'sqlserver' && rows ? `GO\n${this.check}` : '') + '\n')
      if (identity) await this.put(`SET IDENTITY_INSERT ${at} OFF`)
    }
    return counts
  }
  /** SQLite and Oracle go on after an error, and then commit. Here everything is taken back unless each table has all of its rows. */
  private async verify(counts: Map<string, number>, triggers: string[] = []): Promise<void> {
    const { kind, schema } = this
    if (kind === 'sqlite') {
      const main = `${quoteId(kind, schema)}.sqlite_master`,
        all = [
          ...[...counts].map(([t, n]) => [t, `(SELECT count(*) FROM ${this.full(t)}) = ${n}`]),
          ...triggers.map((t) => [t, `EXISTS (SELECT 1 FROM ${main} WHERE type = 'trigger' AND name = ${literal(kind, t)})`])
        ]
      for (const [n, is] of all) await this.put(`INSERT INTO ${TALLY} SELECT ${literal(kind, n!)}, 1 WHERE ${is}`)
      await this.put(`INSERT OR ROLLBACK INTO ${TALLY} SELECT '', (SELECT count(*) FROM ${TALLY}) = ${all.length}`)
    } else if (kind === 'oracle')
      await this.out.write(`DECLARE
  PROCEDURE has(t VARCHAR2, w NUMBER) IS n NUMBER; BEGIN EXECUTE IMMEDIATE 'SELECT COUNT(*) FROM ' || t INTO n; IF n <> w THEN RAISE_APPLICATION_ERROR(-20000, t || ' has ' || n || ' rows instead of ' || w || '; all rows were taken back'); END IF; END;
BEGIN
  IF ASCIISTR('é') <> '\\00E9' THEN RAISE_APPLICATION_ERROR(-20000, '${NOT_UTF8}'); END IF;
${[...counts].map(([t, n]) => `  has(${literal(kind, this.full(t))}, ${n});\n`).join('')}EXCEPTION WHEN OTHERS THEN ROLLBACK; RAISE;
END;
/

`)
  }
  /** PostgreSQL sequences: the ones that belong to a column, and where each has got to. */
  /** `of`: only those that belong to these tables. The others may be out of reach, or go away meanwhile. */
  private async sequences(of?: Set<string>): Promise<
    {
      name: string
      table?: string | undefined
      column?: string | undefined
      always?: boolean
      identity?: boolean
      at?: string
      first?: string
      how?: string
      down?: boolean
      anew?: boolean
    }[]
  > {
    if (!this.own) return []
    const out = []
    for (const r of await this.rows(
      "SELECT s.relname AS n, t.relname AS t, a.attname AS c, row_to_json(a)->>'attidentity' AS w FROM pg_class s JOIN pg_namespace n ON n.oid = s.relnamespace LEFT JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.oid AND d.refclassid = 'pg_class'::regclass AND d.refobjsubid > 0 AND d.deptype IN ('a', 'i') LEFT JOIN pg_class t ON t.oid = d.refobjid LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid WHERE s.relkind = 'S' AND n.nspname = $1 ORDER BY 1",
      [this.schema]
    )) {
      if (of && !of.has(r['t'])) continue
      const at = this.full(r['n']),
        v = (await this.rows(`SELECT last_value::text AS v, is_called AS c FROM ${at}`))[0],
        // Before version 10 it says so itself.
        o =
          (
            await tryQuery(
              this.conn,
              `SELECT seqstart::text AS s, seqincrement::text AS i, seqmin::text AS a, seqmax::text AS b, seqcycle AS y FROM pg_catalog.pg_sequence WHERE seqrelid = ${literal(this.kind, at)}::regclass`
            )
          )[0] ??
          (
            await tryQuery(
              this.conn,
              `SELECT start_value::text AS s, increment_by::text AS i, min_value::text AS a, max_value::text AS b, is_cycled AS y FROM ${at}`
            )
          )[0],
        // One that gave none yet, and was told to begin elsewhere.
        anew = !!v && !v['c'] && v['v'] !== o?.['s'],
        how = again(o, v && !v['c'] ? v['v'] : undefined)
      out.push({
        name: r['n'] as string,
        ...(r['t'] ? { table: r['t'] as string, column: r['c'] as string, always: r['w'] === 'a', identity: !!r['w'] } : {}),
        ...(v ? { [v['c'] ? 'at' : 'first']: v['v'] as string } : {}),
        ...(o?.['i']?.startsWith('-') ? { down: true } : {}),
        ...(anew ? { anew } : {}),
        ...(how ? { how } : {})
      })
    }
    return out
  }
  /** What the client is set to must not change what is stored. One that takes the file for another encoding stores rubbish without a word. */
  private async session(): Promise<void> {
    const { kind } = this,
      why = NOT_UTF8
    if (isMy(kind)) {
      await this.put('SET NAMES utf8mb4')
      // 0 stays 0 in an auto-increment column, a TIMESTAMP is the same moment everywhere, and what does not fit is an error.
      await this.put('SET @ODBT_SQL_MODE = @@SQL_MODE, @ODBT_TIME_ZONE = @@TIME_ZONE')
      await this.put(
        "SET SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO,STRICT_ALL_TABLES,ALLOW_INVALID_DATES,NO_ENGINE_SUBSTITUTION', TIME_ZONE = '+00:00'"
      )
    } else if (this.own) {
      await this.put("SET client_encoding = 'UTF8'")
      await this.put('SET standard_conforming_strings = on')
    } else if (kind === 'sqlite') {
      await this.put(
        `CREATE TEMP TABLE IF NOT EXISTS "odbt_check"(name TEXT, ok INTEGER CONSTRAINT "not every row was written, so nothing was changed" CHECK (ok))`
      )
      await this.put(`DELETE FROM ${TALLY}`)
    } else if (kind === 'sqlserver') await this.put('SET DATEFORMAT ymd; SET QUOTED_IDENTIFIER ON; SET ANSI_NULLS ON')
    if (kind === 'sqlserver')
      await this.put(`IF UNICODE(N'é') <> 233 BEGIN RAISERROR('${why}; try sqlcmd -f 65001', 16, 1); SET NOEXEC ON; END`)
    else if (kind === 'oracle')
      await this.out.write(
        `BEGIN IF ASCIISTR('é') <> '\\00E9' THEN RAISE_APPLICATION_ERROR(-20000, '${why}; try NLS_LANG=.AL32UTF8'); END IF; END;\n/\n\n`
      )
  }
  private async begin(): Promise<void> {
    if (this.kind === 'sqlserver') {
      await this.put('SET XACT_ABORT ON')
      await this.put('BEGIN TRANSACTION')
      this.check = 'IF @@TRANCOUNT = 0 SET NOEXEC ON;\nGO\n'
    } else await this.put(isMy(this.kind) ? 'START TRANSACTION' : 'BEGIN')
  }
  private async commit(): Promise<void> {
    if (this.kind !== 'sqlserver') {
      await this.put('COMMIT')
      return
    }
    this.check = ''
    await this.out.write('IF @@TRANCOUNT > 0 COMMIT;\nGO\n\n')
  }
  private async restore(): Promise<void> {
    if (isMy(this.kind)) await this.put('SET SQL_MODE = @ODBT_SQL_MODE, TIME_ZONE = @ODBT_TIME_ZONE')
  }
  /** Only now, so that what comes after the transaction does not run without it. */
  private async done(): Promise<void> {
    if (this.kind !== 'sqlserver') return
    await this.put('SET NOEXEC OFF')
    await this.put('SET XACT_ABORT OFF')
    // The language brings its own order of day and month back.
    await this.put('DECLARE @language nvarchar(128) = @@LANGUAGE SET LANGUAGE @language')
  }

  /** How far the numbers of a table have got in what was written, by its name and the column: what the table holds now may be something else. */
  private readonly reach = new Map<string, Reach>()
  /** Asks for the columns to look at, and for the limits of their sequences. `own`: those that belong to a column; `free`: those that a default takes from. */
  private async limits(real: TableInfo[], { own, free }: Which): Promise<void> {
    const { kind, schema } = this,
      as = written(kind),
      isPg10 = /^(postgres|cockroachdb)$/.test(as)
    // Before version 10 there is no list of the sequences.
    if (isPg10 && !(await tryQuery(this.conn, "SELECT current_setting('server_version_num')::int >= 100000 AS x"))[0]?.['x']) return
    const text = (s: string) => literal(kind, s)
    for (const t of real)
      for (const c of t.columns) {
        if (c.generated) continue
        const its = `pg_get_serial_sequence(${text(this.full(t.name))}, ${text(c.name)})::regclass`,
          from = c.default ? sequenceOf(as, schema, c.default) : undefined
        let r: Row | undefined, seq: string | undefined
        if (isPg10) {
          // A default may take from another one than that of the column. CockroachDB tells both the same way.
          seq = as === 'cockroachdb' || !c.default ? (numbered(c) ? its : undefined) : from
          if (!seq) continue
          r = (
            await tryQuery(
              this.conn,
              `SELECT seqmin::text AS a, seqmax::text AS b, seqrelid IS DISTINCT FROM ${its}::oid AS f FROM pg_catalog.pg_sequence WHERE seqrelid = ${seq}`
            )
          )[0]
          if (r && !(r['f'] ? free : own)) continue
        } else if (own && as === 'oracle' && numbered(c))
          r = (
            await tryQuery(
              this.conn,
              `SELECT TO_CHAR(s.min_value) AS a, TO_CHAR(s.max_value) AS b FROM all_tab_identity_cols t JOIN all_sequences s ON s.sequence_owner = t.owner AND s.sequence_name = t.sequence_name WHERE t.owner = ${text(schema)} AND t.table_name = ${text(t.name)} AND t.column_name = ${text(c.name)}`
            )
          )[0]
        if (!isPg10 && !r && free && from) {
          seq = from
          r = (
            await tryQuery(
              this.conn,
              as === 'oracle'
                ? `SELECT TO_CHAR(min_value) AS a, TO_CHAR(max_value) AS b, 1 AS f FROM all_sequences WHERE ${oracleSequence(seq)}`
                : as === 'sqlserver'
                  ? `SELECT CAST(minimum_value AS varchar(40)) AS a, CAST(maximum_value AS varchar(40)) AS b, 1 AS f FROM sys.sequences WHERE object_id = OBJECT_ID(${text(seq)})`
                  : `SELECT CAST(minimum_value AS CHAR) AS a, CAST(maximum_value AS CHAR) AS b, 1 AS f FROM ${seq}`
            )
          )[0]
        }
        if (r)
          this.reach.set(`${t.name}\0${c.name}`, {
            t,
            c,
            all: new Spans(BigInt(r['a']), BigInt(r['b'])),
            free: !!Number(r['f'] ?? 0),
            ...(seq ? { seq } : {})
          })
      }
  }
  /** The numbers a table gives go on after its rows, and never back: those given out since must not come again. Who may not see or move them leaves them. The other databases see to it themselves. */
  private async follow(free = false): Promise<void> {
    const { kind, schema } = this,
      as = written(kind)
    for (const { t, c, all, seq, free: isFree } of this.reach.values()) {
      if (!all.list.length || (free && !isFree)) continue
      const at = this.full(t.name),
        q = quoteId(kind, c.name),
        text = (s: string) => literal(kind, s),
        // As the numbers are known, nobody needs the right to read the column there, but for a great many that are scattered. One past the end it goes to is never met.
        last = (step: string, low: string, high: string) => all.within(step, low, high, { at, q })
      await this.out.write(
        `-- The numbers of ${t.name.replace(/\s+/g, ' ')} go on after the rows above, unless they are further already.${all.vague ? ' They are looked up there, so the account has to be allowed to read all of them.' : ''}\n`
      )
      if (as === 'mariadb') {
        // It never goes back by itself, but past its end.
        await this.put(
          `SET @ODBT_TO = (SELECT CASE WHEN m BETWEEN a AND b THEN m END FROM (SELECT ${last('odbt_s.increment', 'odbt_s.minimum_value', 'odbt_s.maximum_value')} AS m, minimum_value AS a, maximum_value AS b FROM ${seq} odbt_s) x)`
        )
        await this.put(`EXECUTE IMMEDIATE IF(@ODBT_TO IS NULL, 'DO 0', CONCAT(${text(`SELECT SETVAL(${seq}, `)}, @ODBT_TO, ', 1)'))`)
      } else if (as === 'sqlserver') {
        const n = (x: string) => `CAST(s.${x} AS decimal(38))`
        // It is moved there and that number taken, so that it says by itself when it is used up.
        await this.put(
          `EXEC(${text(`DECLARE @to varchar(40) = (SELECT CAST(x.m AS varchar(40)) FROM sys.sequences s CROSS APPLY (SELECT ${last(n('increment'), n('minimum_value'), n('maximum_value'))} AS m) x WHERE s.object_id = OBJECT_ID(${text(seq!)}) AND HAS_PERMS_BY_NAME(${text(seq!)}, 'OBJECT', 'ALTER') = 1 AND x.m BETWEEN ${n('minimum_value')} AND ${n('maximum_value')} AND (${n('increment')} > 0 AND ${n('current_value')} <= x.m OR ${n('increment')} < 0 AND ${n('current_value')} >= x.m));
IF @to IS NOT NULL EXEC(${text(`ALTER SEQUENCE ${seq} RESTART WITH `)} + @to + ${text(`; ${used(seq!)}`)})`)})`
        )
      } else if (as === 'oracle' && seq)
        // Before version 18 only its step can bring it there.
        await this.out.write(`DECLARE v NUMBER;
BEGIN
  FOR r IN (SELECT s.last_number AS n, s.cache_size AS c, s.increment_by AS i, s.min_value AS a, s.max_value AS b, ${last('s.increment_by', 's.min_value', 's.max_value')} AS m FROM all_sequences s WHERE ${oracleSequence(seq)}) LOOP
    IF r.m BETWEEN r.a AND r.b AND (r.i > 0 AND r.m >= r.n - r.c * r.i OR r.i < 0 AND r.m <= r.n - r.c * r.i) THEN
      BEGIN
        EXECUTE IMMEDIATE ${text(`ALTER SEQUENCE ${seq} INCREMENT BY `)} || r.i;
        EXECUTE IMMEDIATE ${text(`SELECT ${seq}.NEXTVAL FROM dual`)} INTO v;
        IF r.i > 0 AND v < r.m OR r.i < 0 AND v > r.m THEN
          EXECUTE IMMEDIATE ${text(`ALTER SEQUENCE ${seq} INCREMENT BY `)} || (r.m - v);
          BEGIN
            EXECUTE IMMEDIATE ${text(`SELECT ${seq}.NEXTVAL FROM dual`)} INTO v;
          EXCEPTION WHEN OTHERS THEN EXECUTE IMMEDIATE ${text(`ALTER SEQUENCE ${seq} INCREMENT BY `)} || r.i; RAISE; END;
          EXECUTE IMMEDIATE ${text(`ALTER SEQUENCE ${seq} INCREMENT BY `)} || r.i;
        END IF;
      EXCEPTION WHEN OTHERS THEN IF SQLCODE NOT IN (-1031, -8004) THEN RAISE; END IF; END;
    END IF;
  END LOOP;
END;
/

`)
      else if (as === 'oracle')
        // At its end it is moved there, and that number taken, so that it says by itself that it is used up.
        await this.out.write(`DECLARE v NUMBER; w VARCHAR2(300);
BEGIN
  FOR r IN (SELECT s.last_number AS n, s.cache_size AS c, s.increment_by AS i, s.min_value AS a, s.max_value AS b, ${last('s.increment_by', 's.min_value', 's.max_value')} AS m, (SELECT CASE c.default_on_null WHEN 'YES' THEN 'ON NULL ' END FROM all_tab_columns c WHERE c.owner = t.owner AND c.table_name = t.table_name AND c.column_name = t.column_name) AS z FROM all_tab_identity_cols t JOIN all_sequences s ON s.sequence_owner = t.owner AND s.sequence_name = t.sequence_name WHERE t.owner = ${text(schema)} AND t.table_name = ${text(t.name)} AND t.column_name = ${text(c.name)} AND t.generation_type = 'BY DEFAULT') LOOP
    IF r.m BETWEEN r.a AND r.b AND r.n BETWEEN r.a AND r.b AND (r.i > 0 AND r.m >= r.n - r.c * r.i OR r.i < 0 AND r.m <= r.n - r.c * r.i) THEN
      BEGIN
        EXECUTE IMMEDIATE ${text(`ALTER TABLE ${at} MODIFY (${q} GENERATED BY DEFAULT `)} || r.z || 'AS IDENTITY (START WITH ' || CASE WHEN r.i > 0 THEN LEAST(GREATEST(r.m + r.i, r.n), r.b) ELSE GREATEST(LEAST(r.m + r.i, r.n), r.a) END || '))';
        IF r.m + r.i NOT BETWEEN r.a AND r.b THEN
          SELECT sequence_name INTO w FROM all_tab_identity_cols WHERE owner = ${text(schema)} AND table_name = ${text(t.name)} AND column_name = ${text(c.name)};
          EXECUTE IMMEDIATE 'SELECT ' || ${text(quoteId(kind, schema))} || '."' || w || '".NEXTVAL FROM dual' INTO v;
        END IF;
      EXCEPTION WHEN OTHERS THEN IF SQLCODE <> -1031 THEN RAISE; END IF; END;
    END IF;
  END LOOP;
END;
/

`)
      else if (as === 'postgres') await this.put(forward(seq!, [last('odbt.i', 'odbt.a', 'odbt.b')], true))
      else
        await this.put(
          `SELECT setval(s.o, s.m::bigint) FROM (SELECT q.o, p.seqincrement AS i, p.seqmin AS a, p.seqmax AS b, p.seqstart AS f, (${last('p.seqincrement', 'p.seqmin', 'p.seqmax')})::numeric AS m, CASE WHEN has_sequence_privilege(q.o, 'SELECT') THEN pg_sequence_last_value(q.o) END AS l FROM (SELECT ${seq} AS o) q JOIN pg_catalog.pg_sequence p ON p.seqrelid = q.o) s
WHERE has_sequence_privilege(s.o, 'UPDATE') AND has_sequence_privilege(s.o, 'SELECT') AND s.m BETWEEN s.a AND s.b AND CASE WHEN s.i > 0 THEN s.m > COALESCE(s.l, s.f - 1) ELSE s.m < COALESCE(s.l, s.f + 1) END`
        )
    }
  }
  /** A sequence belongs to a column that may take its numbers from elsewhere by now, and is one of its own then. */
  private used<T extends { name: string; table?: string | undefined; column?: string | undefined; identity?: boolean }>(
    seqs: T[],
    real: TableInfo[]
  ): T[] {
    const id = '"(?:[^"]|"")+"|[^".\']+',
      call = new RegExp(`^nextval\\('(?:(${id})\\.)?(${id})'::regclass\\)$`),
      // It is a name within a text.
      bare = (x?: string) => (x?.startsWith('"') ? x.slice(1, -1).replaceAll('""', '"').replaceAll("''", "'") : x)
    return seqs.map((s) => {
      const c = real.find((t) => t.name === s.table)?.columns.find((c) => c.name === s.column),
        m = call.exec(c?.default ?? '')
      return !c || s.identity || (m && bare(m[2]) === s.name && (bare(m[1]) ?? this.schema) === this.schema)
        ? s
        : { ...s, table: undefined, column: undefined }
    })
  }
  /** Where a sequence of a column has got to, or a row whose number was given by hand: the next one would meet that. One that gave none yet has still to come to it. */
  private furthest(s: {
    table?: string | undefined
    column?: string | undefined
    at?: string
    first?: string
    down?: boolean
  }): string | undefined {
    const r = this.reach.get(`${s.table}\0${s.column}`),
      n = r && !r.free ? r.all.given(!!s.down) : undefined
    if (n === undefined) return s.at
    const from = BigInt(s.at ?? s.first ?? n)
    return n === from || (s.down ? n < from : n > from) ? String(n) : s.at
  }
  private shut: Always[] | undefined
  /** The columns that take no number but their own. */
  private async always(real: TableInfo[]): Promise<Always[]> {
    const { kind, schema } = this,
      as = written(kind)
    if (as !== 'oracle' && !isPg(as)) return []
    // PostgreSQL before version 10 has none, nor the column that tells.
    this.shut ??= (
      await tryQuery(
        this.conn,
        as === 'oracle'
          ? `SELECT table_name AS t, column_name AS c FROM all_tab_identity_cols WHERE owner = ${literal(kind, schema)} AND generation_type = 'ALWAYS'`
          : `SELECT c.relname AS t, a.attname AS c FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${literal(kind, schema)} AND a.attidentity = 'a'`
      )
    ).map((r) => ({ t: r['t'] as string, c: r['c'] as string }))
    return this.shut.filter((x) => real.some((t) => t.name === x.t))
  }
  /** Lets such a column take the numbers of the rows, or not any more. */
  private take({ t, c }: Always, any: boolean): string {
    const q = quoteId(this.kind, c),
      how = any ? 'BY DEFAULT' : 'ALWAYS'
    return `ALTER TABLE ${this.full(t)} ${written(this.kind) === 'oracle' ? `MODIFY (${q} GENERATED ${how} AS IDENTITY)` : `ALTER COLUMN ${q} SET GENERATED ${how}`}`
  }
  /** Rows to add to tables that are there. */
  async rowsOnly(names: string[] | undefined): Promise<void> {
    const { real } = await this.tables(names)
    await this.out.write('\n')
    if (this.kind !== 'sqlite') await this.session()
    if (this.kind === 'sqlserver') await this.codePages(real)
    const always = await this.always(real),
      // PostgreSQL has words for it in the INSERT itself.
      turn = /^(oracle|cockroachdb)$/.test(written(this.kind)) ? always : []
    for (const x of turn) {
      await this.out.write(
        `-- ${`${x.t}.${x.c}`.replace(/\s+/g, ' ')} takes no numbers but its own. It does for the rows below, and is changed back after them.\n`
      )
      await this.put(this.take(x, true))
    }
    await this.data(real, { own: true, free: true }, turn.length ? [] : always)
    await this.follow()
    for (const x of turn) await this.put(this.take(x, false))
    await this.restore()
    await this.done()
  }
  /** Rows for tables that are there. All of it happens or none of it. */
  async refill(names: string[] | undefined): Promise<void> {
    const { kind, own, schema, out } = this,
      no = (why: string): never => {
        throw new DbError(`${why} Export the data without emptying the tables first.`, { code: 'NO_REFILL' })
      }
    if (!own && !isMy(kind) && !['cockroachdb', 'sqlserver', 'oracle', 'sqlite'].includes(kind))
      no(`${DIALECTS[kind].label} cannot replace rows as one step.`)
    const { described, real } = await this.tables(names),
      has = new Set(real.map((t) => t.name)),
      list = real.map((t) => t.name)
    if (!real.length) throw new DbError('There is no table to write')
    if (isMy(kind))
      for (const r of await this.rows(`SELECT t.table_name AS t, t.engine AS e ${cannotUndo(schema, list)}`))
        no(`${r['t']} uses ${r['e']}, which cannot take rows back when a later one fails.`)
    // Rows of tables outside the file could go, or be left without the row they refer to.
    const outside: Row[] = isMy(kind)
      ? await this.rows(
          'SELECT DISTINCT constraint_name AS n, table_schema AS s, table_name AS t, referenced_table_name AS r FROM information_schema.key_column_usage WHERE referenced_table_schema = ?',
          [schema]
        )
      : kind === 'sqlserver'
        ? await this.rows(
            'SELECT f.name AS n, OBJECT_SCHEMA_NAME(f.parent_object_id) AS s, OBJECT_NAME(f.parent_object_id) AS t, OBJECT_NAME(f.referenced_object_id) AS r FROM sys.foreign_keys f WHERE OBJECT_SCHEMA_NAME(f.referenced_object_id) = @p1 AND f.delete_referential_action <> 0 AND f.is_disabled = 0',
            [schema]
          )
        : kind === 'oracle'
          ? await this.rows(
              "SELECT k.constraint_name AS n, k.owner AS s, k.table_name AS t, r.table_name AS r FROM all_constraints k JOIN all_constraints r ON r.owner = k.r_owner AND r.constraint_name = k.r_constraint_name WHERE k.constraint_type = 'R' AND k.status = 'ENABLED' AND k.delete_rule <> 'NO ACTION' AND r.owner = :1",
              [schema]
            )
          : kind === 'sqlite'
            ? described.flatMap((t) => t.foreignKeys.map((f) => ({ n: f.name, s: schema, t: t.name, r: f.refTable })))
            : []
    for (const r of outside)
      if (has.has(r['r']) && !(r['s'] === schema && has.has(r['t'])))
        no(`${r['s']}.${r['t']} refers to ${r['r']} and is not in this file, so its rows would be changed or left behind.`)
    const mine = (f: ForeignKeyInfo) => (f.refSchema ?? schema) === schema && has.has(f.refTable),
      later = (t: TableInfo, f: ForeignKeyInfo) =>
        mine(f) && list.indexOf(f.refTable) >= list.indexOf(t.name) && (!t.childOf || t.childOf.own.includes(f.name))
    if (kind === 'cockroachdb' || kind === 'oracle')
      for (const t of real)
        for (const f of t.foreignKeys) if (later(t, f) && f.refTable !== t.name) no(`${t.name} and ${f.refTable} refer to each other.`)

    // Triggers would change the rows once more, or do something elsewhere.
    const off: string[] = [],
      on: string[] = [],
      back: string[] = []
    if (own) {
      for (const r of await this.rows(
        "SELECT c.relname AS t, t.tgname AS n, t.tgenabled::text AS e FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT t.tgisinternal AND t.tgenabled <> 'D' ORDER BY 1, 2",
        [schema]
      ))
        if (has.has(r['t'])) {
          off.push(`ALTER TABLE ${this.full(r['t'])} DISABLE TRIGGER ${quoteId(kind, r['n'])}`)
          on.push(
            `ALTER TABLE ${this.full(r['t'])} ENABLE ${{ R: 'REPLICA ', A: 'ALWAYS ' }[r['e'] as string] ?? ''}TRIGGER ${quoteId(kind, r['n'])}`
          )
        }
      for (const r of await this.rows(
        "SELECT c.relname AS t, w.rulename AS n FROM pg_rewrite w JOIN pg_class c ON c.oid = w.ev_class JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND w.ev_type <> '1' AND w.ev_enabled <> 'D'",
        [schema]
      ))
        if (has.has(r['t'])) no(`The rule ${r['n']} on ${r['t']} would change what is written.`)
      for (const s of await this.sequences(has))
        if (s.always) {
          const c = `ALTER TABLE ${this.full(s.table!)} ALTER COLUMN ${quoteId(kind, s.column!)} SET GENERATED`
          off.push(`${c} BY DEFAULT`)
          on.push(`${c} ALWAYS`)
        }
      for (const t of real)
        for (const f of t.foreignKeys)
          if (later(t, f)) {
            const r = (
                await this.rows(
                  'SELECT condeferrable AS d, condeferred AS i FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND k.conname = $3',
                  [schema, t.name, f.name]
                )
              )[0],
              c = `ALTER TABLE ${this.full(t.name)} ALTER CONSTRAINT ${quoteId(kind, f.name)}`
            off.push(`${c} DEFERRABLE INITIALLY DEFERRED`)
            on.unshift(`${c} ${r?.['d'] ? `DEFERRABLE INITIALLY ${r['i'] ? 'DEFERRED' : 'IMMEDIATE'}` : 'NOT DEFERRABLE'}`)
          }
      on.unshift('SET CONSTRAINTS ALL IMMEDIATE')
    } else if (kind === 'sqlserver') {
      for (const r of await this.rows(
        'SELECT OBJECT_NAME(parent_id) AS t, OBJECT_SCHEMA_NAME(object_id) AS s, name AS n FROM sys.triggers WHERE parent_class = 1 AND is_disabled = 0 AND OBJECT_SCHEMA_NAME(parent_id) = @p1 ORDER BY 1, 3',
        [schema]
      ))
        if (has.has(r['t']))
          for (const [l, w] of [
            [off, 'DISABLE'],
            [on, 'ENABLE']
          ] as const)
            l.push(`${w} TRIGGER ${qualify(kind, { schema: r['s'], name: r['n'] })} ON ${this.full(r['t'])}`)
      for (const r of await this.rows(
        'SELECT OBJECT_NAME(parent_object_id) AS t, name AS n, is_not_trusted AS u FROM sys.foreign_keys WHERE is_disabled = 0 AND OBJECT_SCHEMA_NAME(parent_object_id) = @p1 ORDER BY 1, 2',
        [schema]
      ))
        if (has.has(r['t'])) {
          off.push(`ALTER TABLE ${this.full(r['t'])} NOCHECK CONSTRAINT ${quoteId(kind, r['n'])}`)
          on.push(`ALTER TABLE ${this.full(r['t'])} WITH ${r['u'] ? 'NOCHECK' : 'CHECK'} CHECK CONSTRAINT ${quoteId(kind, r['n'])}`)
        }
    } else {
      for (const x of await this.driver.objects(this.conn, schema))
        if (x.kind === 'trigger' && x.detail !== undefined && has.has(x.detail)) {
          if (
            kind === 'oracle' &&
            (await this.rows('SELECT status AS s FROM all_triggers WHERE owner = :1 AND trigger_name = :2', [schema, x.name]))[0]?.['s'] ===
              'DISABLED'
          )
            continue
          if (kind !== 'sqlite') no(`${DIALECTS[kind].label} cannot switch off the trigger ${x.name} on ${x.detail} for the time being.`)
          back.push(x.name)
          off.push(`DROP TRIGGER ${this.full(x.name)}`)
          on.push((await this.driver.ddl!(this.conn, { ...x, schema }))!)
        }
      for (const x of await this.always(real)) {
        // Oracle would commit what was done until then.
        if (kind === 'oracle') no(`${x.t}.${x.c} takes no values of its own (GENERATED ALWAYS).`)
        off.push(this.take(x, true))
        on.push(this.take(x, false))
      }
    }

    await out.write(
      '-- Replaces the rows of the tables below. The tables themselves, their permissions and their triggers stay as they are.\n'
    )
    if (kind === 'sqlite') await out.write('-- With the sqlite3 shell use -bail, so that it stops at an error.\n')
    await out.write('\n')
    if (kind === 'sqlite') await this.put('PRAGMA foreign_keys = OFF')
    if (kind !== 'sqlite') await this.session()
    if (kind === 'sqlserver') await this.codePages(real)
    if (isMy(kind)) {
      await this.put('SET FOREIGN_KEY_CHECKS = 0')
      await this.put(
        `SET @ODBT_CHECK = EXTRACTVALUE('<a/>', IF((SELECT COUNT(*) ${cannotUndo(schema, list)}) > 0, '~a table here is not InnoDB', '/a'))`
      )
    }
    if (kind === 'oracle') await this.put('SET TRANSACTION READ WRITE')
    else await this.begin()
    // Within the transaction: should SQLite end that by itself, this is gone too and nothing is counted.
    if (kind === 'sqlite') await this.session()
    for (const s of off) await this.put(s)
    // TRUNCATE stops where another table refers to one of these; CASCADE would take that along.
    if (isPg(kind))
      await this.put(
        `TRUNCATE TABLE ${real.map((t) => `${own && !t.suffix?.startsWith('PARTITION BY') ? 'ONLY ' : ''}${this.full(t.name)}`).join(', ')}`
      )
    else for (const t of [...real].reverse()) await this.put(`DELETE FROM ${this.full(t.name)}`)
    const counts = await this.data(real, { own: true, free: true })
    for (const s of on) await this.put(s)
    await this.verify(counts, back)
    // As far as the old ones had got, or a row with a number given by hand, whatever the limits are there.
    for (const s of this.used(await this.sequences(has), real)) {
      if (!s.table) continue
      const r = this.reach.get(`${s.table}\0${s.column}`),
        to = [
          ...(s.at ? [s.at] : []),
          ...(r && !r.free && r.all.list.length
            ? [r.all.within('odbt.i', 'odbt.a', 'odbt.b', { at: this.full(s.table), q: quoteId(kind, s.column!) })]
            : [])
        ]
      if (to.length)
        await this.put(forward(`pg_get_serial_sequence(${literal(kind, this.full(s.table))}, ${literal(kind, s.column!)})::regclass`, to))
    }
    await this.commit()
    await this.follow(own)
    await this.done()
    if (isMy(kind)) {
      await this.put('SET FOREIGN_KEY_CHECKS = 1')
      await this.restore()
    }
    if (kind === 'sqlite') await this.put('PRAGMA foreign_keys = ON')
  }

  /** Statements that make the tables, for a place that does not have them yet. */
  async build(names: string[] | undefined, withData: boolean, skip: ObjInfo['kind'][] = []): Promise<number> {
    const { kind, own, schema, out, conn, driver } = this,
      crdb = kind === 'cockroachdb',
      native = isMy(kind) || kind === 'sqlite' || kind === 'clickhouse',
      left = isJdbc(kind)
        ? 'what the JDBC driver does not tell, such as checks, triggers, views, functions, procedures and permissions'
        : LEFT_OUT[kind]
    await out.write(
      `-- For an empty ${isMy(kind) ? 'database' : 'schema'}: existing tables are neither dropped nor changed.\n${left ? `-- Not in this file: ${left}.\n` : ''}`
    )
    const { all, real } = await this.tables(names)
    for (const t of real) if (t.unknown) await out.write(`-- Could not be read of ${t.name.replace(/\s+/g, ' ')}: ${unreadOf(t)}.\n`)
    const has = new Set(real.map((t) => t.name)),
      seqs = this.used(await this.sequences(names && has), real),
      owned = new Set([
        ...seqs.filter((s) => s.table).map((s) => s.name),
        // Those of identity columns come with their table.
        ...(crdb
          ? await tryQuery(
              conn,
              "SELECT s.relname AS n FROM pg_class s JOIN pg_namespace n ON n.oid = s.relnamespace JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i') JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid WHERE s.relkind = 'S' AND n.nspname = $1 AND a.attidentity IN ('a', 'd')",
              [schema]
            )
          : []
        ).map((r) => r['n'] as string)
      ])
    await out.write('\n')
    // One that is only used by a default stays a sequence of its own, as others may use it too.
    if (own)
      for (const t of real)
        for (const x of t.columns)
          if (x.default && /^nextval\(/.test(x.default) && !seqs.some((s) => s.table === t.name && s.column === x.name))
            x.default = `(${x.default})`
    // Of one table that is only its triggers, of which no JDBC driver knows.
    const objects = (names && isJdbc(kind) ? [] : await driver.objects(conn, schema)).filter(
      (x) => !skip.includes(x.kind) && (!names || (x.kind === 'trigger' && x.detail !== undefined && has.has(x.detail)))
    )
    if (names && isJdbc(kind))
      for (const t of real)
        for (const c of t.columns) {
          const s = c.default ? sequenceOf(written(kind), schema, c.default) : undefined
          if (s)
            await out.write(
              `-- ${t.name} takes numbers from the sequence ${s}, which is not in this file and has to be there.\n`.replace(
                /\s+(?=\S)/g,
                ' '
              )
            )
        }
    if (names)
      for (const x of isJdbc(kind) ? [] : await driver.objects(conn, schema)) {
        const word = x.name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'),
          t =
            x.kind === 'sequence' && !owned.has(x.name)
              ? real.find((t) =>
                  t.columns.some((c) => new RegExp(`(^|[^\\p{L}\\p{N}_$#])${word}($|[^\\p{L}\\p{N}_$#])`, 'iu').test(c.default ?? ''))
                )
              : undefined
        if (t)
          await out.write(
            `-- ${t.name} takes numbers from the sequence ${x.name}, which is not in this file and has to be there.\n`.replace(
              /\s+(?=\S)/g,
              ' '
            )
          )
      }
    const text = (x: ObjInfo) => sourceText(conn, driver, kind, schema, x)
    const code: Code[] = []
    for (const k of ['function', 'aggregate', 'procedure', 'view', 'matview', 'package', 'synonym'] as const)
      for (const x of objects)
        if (x.kind === k) {
          const d = await text(x)
          if (d) code.push({ name: x.name, kind: k, text: d })
        }
    const sorted = inOrder(code, (x) => mentions(x.text, schema)),
      made = new Map<string, string[]>(),
      keys = new Map<string, string[]>()
    for (const t of real) {
      const d = await this.define(t)
      made.set(t.name, d.make)
      keys.set(t.name, d.keys)
    }

    if (kind !== 'sqlite') await this.session()
    if (isMy(kind)) {
      /* MySQL writes its own CREATE statements for whichever database is the default. */ await this.put(`USE ${quoteId(kind, schema)}`)
      await this.put('SET FOREIGN_KEY_CHECKS = 0')
    }
    if (kind === 'sqlite') await this.put('PRAGMA foreign_keys = OFF')
    if (own) await this.put('SET check_function_bodies = false')
    // Where the tables are there after all, their rows must not be added a second time.
    const whole = own || kind === 'sqlserver' || kind === 'sqlite'
    if (whole) await this.begin()
    if (kind === 'sqlite' && withData) await this.session()
    if (kind === 'sqlserver')
      await this.types([
        ...objects.filter((x) => x.kind === 'type').map((x) => prettyRef(kind, { schema, name: x.name })),
        ...real.flatMap((t) => t.columns.filter((c) => c.base).map((c) => c.type))
      ])
    if (isJdbc(kind) && !names) for (const x of await this.loose()) await this.put(x)
    for (const x of objects)
      if ((x.kind === 'type' && kind !== 'sqlserver') || (x.kind === 'sequence' && !owned.has(x.name))) {
        const d = await text(x)
        if (d) await this.put(d)
        const at =
          seqs.find((s) => s.name === x.name)?.at ??
          (crdb && x.kind === 'sequence'
            ? (await tryQuery(conn, `SELECT last_value::text AS v FROM ${this.full(x.name)} WHERE is_called`))[0]?.['v']
            : undefined)
        if (withData && at !== undefined && x.kind === 'sequence')
          await this.put(`SELECT setval(${literal(kind, this.full(x.name))}, ${at})`)
        const s = seqs.find((s) => s.name === x.name)
        if (s?.anew && x.kind === 'sequence') await this.put(`SELECT setval(${literal(kind, this.full(x.name))}, ${s.first}, false)`)
        if (withData && x.kind === 'sequence') for (const y of await this.goOn(this.full(x.name))) await this.put(y)
      }
    // Defaults, checks and computed columns may call functions, which then have to be there first.
    const called = mentions([...made.values()].flat().join('\n'), schema),
      early = new Set(
        isMy(kind) || kind === 'sqlite' ? [] : sorted.filter((x) => /^(function|package)$/.test(x.kind) && called.has(x.name.toLowerCase()))
      )
    // The mode they were made in decides how they work.
    const modes = new Map(
      !isMy(kind)
        ? []
        : (
            await this.rows(
              "SELECT LOWER(routine_type) AS k, routine_name AS n, sql_mode AS m FROM information_schema.routines WHERE routine_schema = ? UNION ALL SELECT 'trigger', trigger_name, sql_mode FROM information_schema.triggers WHERE trigger_schema = ?",
              [schema, schema]
            )
          ).map((r): [string, string] => [`${r['k']} ${r['n']}`, r['m']])
    )
    const write = async (x: Code) => {
      const body = /^(function|procedure|trigger)$/.test(x.kind)
      if (x.text.startsWith('-- ')) await out.write(x.text + '\n\n')
      // A delimiter on a line of its own: the text may end in a comment.
      else if (isMy(kind) && body)
        await out.write(
          `SET SQL_MODE = ${literal(kind, modes.get(`${x.kind} ${x.name}`) ?? '')};\nDELIMITER $$\n${x.text}\n$$\nDELIMITER ;\n\n`
        )
      else if (kind === 'oracle' && (body || x.kind === 'package')) {
        const [a, ...more] = x.text.split(/\n\/[ \t]*(?:\n|$)/)
        await out.write(`${a!.trim()}\n/\n\n`)
        for (const s of more) if (s.trim()) await (/^\s*(CREATE)\b/i.test(s) ? out.write(`${s.trim()}\n/\n\n`) : this.put(s))
      } else await this.put(x.text)
      if (x.kind === 'matview')
        for (const i of all.find((t) => t.name === x.name)?.indexes ?? []) await this.put(indexDdl(kind, { schema, name: x.name }, i))
    }
    for (const x of early) await write(x)
    for (const t of real)
      for (const s of made.get(t.name)!)
        if (native) await out.write(s.trim().replace(/;?$/, ';') + '\n\n')
        else await this.put(s)
    for (const s of seqs) if (s.how && s.table && has.has(s.table)) await this.put(recount(kind, this.full(s.table), s.column!, s.how))
    let counts = new Map<string, number>()
    if (withData) {
      if (kind === 'sqlserver') await this.codePages(real, true)
      counts = await this.data(real, { own: true, free: true })
      // The next CREATE would commit them.
      if (kind === 'oracle') await this.verify(counts)
      if (own)
        for (const s of seqs) {
          const at = this.furthest(s)
          if (at && s.table && has.has(s.table))
            await this.put(
              `SELECT setval(pg_get_serial_sequence(${literal(kind, this.full(s.table))}, ${literal(kind, s.column!)}), ${at})`
            )
        }
      // What makes the table does not tell how far its numbers have got.
      await this.follow(own)
    }
    for (const t of real) for (const s of keys.get(t.name)!) await this.put(s)
    await this.restore()
    for (const x of sorted) if (!early.has(x)) await write(x)
    // SQLite's are written with the keys of their table.
    if (kind !== 'sqlite')
      for (const x of objects)
        if (x.kind === 'trigger') {
          const d = await text(x)
          if (d) await write({ name: x.name, kind: 'trigger', text: d })
        }
    for (const s of await this.states(has, seqs)) await this.put(s)
    if (isMy(kind) && modes.size) await this.put('SET SQL_MODE = @ODBT_SQL_MODE')
    if (kind === 'sqlite' && withData) await this.verify(counts)
    if (whole) await this.commit()
    // After the transaction: an account that is not known here must not undo everything.
    for (const t of [...real, ...sorted.filter((x) => /view$/.test(x.kind))])
      for (const s of await rights(kind, conn, { schema, name: t.name })) await this.put(s)
    for (const s of seqs)
      if (s.table ? has.has(s.table) : !names) for (const g of await rights(kind, conn, { schema, name: s.name }, true)) await this.put(g)
    if (whole) await this.done()
    if (own) await this.put('RESET check_function_bodies')
    if (isMy(kind)) await this.put('SET FOREIGN_KEY_CHECKS = 1')
    if (kind === 'sqlite') await this.put('PRAGMA foreign_keys = ON')
    return [...counts.values()].reduce((n, x) => n + x, 0)
  }
  /** How a table is made, and what is added once the rows are in. The database's own words, where it has any. */
  private async define(t: TableInfo): Promise<{ make: string[]; keys: string[] }> {
    const { kind, own, schema, conn } = this,
      at = this.full(t.name)
    // Before the rows a trigger would act on them.
    if (kind === 'sqlite') {
      const l = await this.rows(
          `SELECT type AS k, sql AS d FROM ${quoteId(kind, schema)}.sqlite_master WHERE tbl_name = ? AND sql IS NOT NULL AND type IN ('table', 'index', 'trigger') ORDER BY type <> 'table', type, name`,
          [t.name]
        ),
        of = (trigger: boolean) => l.filter((r) => (r['k'] === 'trigger') === trigger).map((r) => r['d'] as string)
      return { make: of(false), keys: of(true) }
    }
    if (isMy(kind) || kind === 'clickhouse') {
      const d = await this.driver.ddl?.(conn, { schema, name: t.name, kind: 'table' })
      if (d) return { make: [d], keys: [] }
    }
    if (kind === 'cockroachdb') {
      const d = (await tryQuery(conn, `SELECT create_statement AS d FROM [SHOW CREATE TABLE ${at}]`))[0]?.['d'] as string | undefined,
        key = /^\t(?:CONSTRAINT (?:"(?:[^"]|"")*"|\S+) )?FOREIGN KEY .*\n/gm
      if (d)
        return {
          // It would refuse the numbers the rows already have.
          make: splitStatements(
            d
              .replace(key, '')
              .replace(/,\n\)/, '\n)')
              .replace(/^(\t[^'\n]* )GENERATED ALWAYS AS IDENTITY/gm, '$1GENERATED BY DEFAULT AS IDENTITY'),
            kind
          ).map((s) => s.text),
          keys: [
            ...(await this.always([t])).map((x) => this.take(x, false)),
            ...[...d.matchAll(key)].map((m) => `ALTER TABLE ${at} ADD ${m[0].trim().replace(/,$/, '')}`)
          ]
        }
    }
    if (kind === 'oracle') {
      const set = (k: string, v: string) => `DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, '${k}', ${v}); `
      const get = async (what: string) =>
        String((await this.rows(`SELECT DBMS_METADATA.${what} AS d FROM dual`, [t.name, schema]))[0]?.['d'] ?? '')
      try {
        await conn.run(
          `BEGIN ${set('STORAGE', 'false')}${set('SEGMENT_ATTRIBUTES', 'false')}${set('SQLTERMINATOR', 'true')}${set('REF_CONSTRAINTS', 'false')}END;`,
          quiet
        )
        const d = await get("GET_DDL('TABLE', :1, :2)"),
          always = await this.always([t])
        // It would refuse the numbers the rows already have.
        const make = [
          ...splitStatements(
            always.length ? d.replace(/^([^'\n]*)GENERATED ALWAYS AS IDENTITY/gm, '$1GENERATED BY DEFAULT AS IDENTITY') : d,
            kind
          ).map((s) => s.text),
          ...createTable(kind, t, { foreignKeys: false }).slice(1)
        ]
        const keys = t.foreignKeys.length
          ? splitStatements(await get("GET_DEPENDENT_DDL('REF_CONSTRAINT', :1, :2)"), kind).map((s) => s.text)
          : []
        return {
          make,
          keys: [...always.map((x) => this.take(x, false)), ...keys]
        }
      } catch {
        /* Not every account may read these; what the catalog says is used then. */
      }
    }
    if (own) {
      // Written by PostgreSQL itself, so that a key which is checked late, or not for old rows, stays so.
      const late = await this.rows(
          "SELECT k.conname AS n, k.contype::text AS k, k.convalidated AS v, pg_get_constraintdef(k.oid) AS d FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND (k.contype = 'f' OR k.contype = 'c' AND NOT k.convalidated) AND k.conislocal ORDER BY k.conname",
          [schema, t.name]
        ),
        waits = new Set(late.filter((r) => r['k'] === 'c').map((r) => r['n']))
      return {
        make: createTable(
          kind,
          { ...t, ...(t.checks ? { checks: t.checks.filter((c) => !waits.has(c.name)) } : {}) },
          { foreignKeys: false }
        ),
        keys: late
          .filter((r) => !t.childOf || t.childOf.own.includes(r['n']))
          .map((r) => `ALTER TABLE ${at} ADD CONSTRAINT ${quoteId(kind, r['n'])} ${r['d']}`)
      }
    }
    if (kind === 'sqlserver') {
      const more = new Map(
        (
          await this.rows(
            `SELECT c.name AS n, c.collation_name AS co, c.is_sparse AS sp, CONVERT(varchar(40), i.last_value) AS l FROM sys.columns c LEFT JOIN sys.identity_columns i ON i.object_id = c.object_id AND i.column_id = c.column_id WHERE c.object_id = OBJECT_ID(@p1)`,
            [at]
          )
        ).map((r) => [r['n'] as string, r])
      )
      const full = {
          ...t,
          columns: t.columns.map((c) => {
            const r = more.get(c.name)
            return c.generated
              ? c
              : { ...c, type: `${c.type}${r?.['co'] && !c.base ? ` COLLATE ${r['co']}` : ''}${r?.['sp'] ? ' SPARSE' : ''}` }
          })
        },
        id = t.columns.find((c) => c.auto),
        r = id && more.get(id.name),
        make = await definition(conn, kind, schema, full, { foreignKeys: false })
      const loose = new Map(
        (
          await this.rows(
            'SELECT name AS n, is_disabled AS d, is_not_trusted AS u FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(@p1)',
            [at]
          )
        ).map((x) => [x['n'] as string, x])
      )
      return {
        make,
        keys: [
          ...(r?.['l'] ? [`DBCC CHECKIDENT (${literal(kind, at)}, RESEED, ${r['l']}) WITH NO_INFOMSGS`] : []),
          ...t.foreignKeys.flatMap((f) => {
            const x = loose.get(f.name),
              s = addForeignKeys(kind, { ...t, foreignKeys: [f] })[0]!
            return [
              x?.['u'] ? s.replace(' ADD CONSTRAINT', ' WITH NOCHECK ADD CONSTRAINT') : s,
              ...(x?.['d'] ? [`ALTER TABLE ${at} NOCHECK CONSTRAINT ${quoteId(kind, f.name)}`] : [])
            ]
          })
        ]
      }
    }
    // One that takes only its own would refuse the numbers the rows already have.
    return {
      make: await definition(conn, kind, schema, t, { foreignKeys: false, open: true }),
      keys: [...(await this.always([t])).map((x) => this.take(x, false)), ...addForeignKeys(kind, t)]
    }
  }
  /** The sequences that belong to no column, and where each has got to, of which no JDBC driver tells more than the name. */
  private async loose(): Promise<string[]> {
    const { schema, conn } = this,
      kind = written(this.kind),
      out: string[] = [],
      s = literal(kind, schema)
    if (kind === 'postgres')
      for (const r of await this.rows(
        `SELECT c.relname AS n, q.seqtypid::regtype::text AS t, q.seqstart::text AS s, q.seqincrement::text AS i, q.seqmin::text AS a, q.seqmax::text AS b, q.seqcycle AS y FROM pg_catalog.pg_sequence q JOIN pg_catalog.pg_class c ON c.oid = q.seqrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${s} AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid LEFT JOIN pg_catalog.pg_attrdef f ON f.adrelid = a.attrelid AND f.adnum = a.attnum WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i') AND (a.attidentity <> '' OR pg_get_expr(f.adbin, f.adrelid) ~ '^nextval[(]''([^'']|'''')+''::regclass[)]$' AND EXISTS (SELECT 1 FROM pg_catalog.pg_depend u WHERE u.classid = 'pg_catalog.pg_attrdef'::regclass AND u.objid = f.oid AND u.refobjid = c.oid))) ORDER BY 1`
      )) {
        const at = this.full(r['n']),
          v = (await this.rows(`SELECT last_value::text AS v, is_called AS c FROM ${at}`))[0]
        out.push(
          `CREATE SEQUENCE ${at} AS ${r['t']} START WITH ${r['s']} INCREMENT BY ${r['i']} MINVALUE ${r['a']} MAXVALUE ${r['b']}${r['y'] ? ' CYCLE' : ''}`
        )
        if (v && (v['c'] || v['v'] !== r['s'])) out.push(`SELECT setval(${literal(kind, at)}, ${v['v']}, ${!!v['c']})`)
      }
    else if (kind === 'sqlserver')
      for (const r of await this.rows(
        `SELECT name AS n, TYPE_NAME(user_type_id) AS t, precision AS p, CAST(start_value AS varchar(40)) AS s, CAST(increment AS varchar(40)) AS i, CAST(minimum_value AS varchar(40)) AS a, CAST(maximum_value AS varchar(40)) AS b, CAST(is_cycling AS int) AS y FROM sys.sequences WHERE SCHEMA_NAME(schema_id) = ${s} ORDER BY 1`
      )) {
        const at = this.full(r['n'])
        out.push(
          `CREATE SEQUENCE ${at} AS ${r['t']}${/^(decimal|numeric)$/.test(r['t']) ? `(${r['p']}, 0)` : ''} START WITH ${r['s']} INCREMENT BY ${r['i']} MINVALUE ${r['a']} MAXVALUE ${r['b']}${Number(r['y']) ? ' CYCLE' : ''}`,
          ...(await this.goOn(at))
        )
      }
    else if (kind === 'oracle')
      for (const r of await tryQuery(
        conn,
        `SELECT sequence_name AS n, TO_CHAR(last_number) AS s, TO_CHAR(increment_by) AS i, TO_CHAR(min_value) AS a, TO_CHAR(max_value) AS b, cache_size AS c, cycle_flag AS y, order_flag AS o FROM all_sequences WHERE sequence_owner = ${s} AND sequence_name NOT LIKE 'ISEQ$$%' ORDER BY 1`
      )) {
        const at = this.full(r['n']),
          [n, a, b] = [r['s'], r['a'], r['b']].map(BigInt) as [bigint, bigint, bigint],
          end = n > b ? b : n < a ? a : undefined
        out.push(
          `CREATE SEQUENCE ${at} START WITH ${end ?? n} INCREMENT BY ${r['i']} MINVALUE ${a} MAXVALUE ${b} ${Number(r['c']) ? `CACHE ${r['c']}` : 'NOCACHE'}${r['y'] === 'Y' ? ' CYCLE' : ''}${r['o'] === 'Y' ? ' ORDER' : ''}`,
          // It is used up, and stays so.
          ...(end === undefined ? [] : [`SELECT ${at}.NEXTVAL FROM dual`])
        )
      }
    return out
  }
  /** A sequence of SQL Server or MariaDB goes on where the old one was. One that is used up stays so. */
  private async goOn(at: string): Promise<string[]> {
    if (written(this.kind) === 'sqlserver') {
      const of = `CAST(current_value AS varchar(40)) AS v FROM sys.sequences WHERE object_id = OBJECT_ID(${literal(this.kind, at)})`,
        // Before 2017 nothing tells one that was never used.
        r =
          (await tryQuery(this.conn, `SELECT CASE WHEN last_used_value IS NULL THEN 0 ELSE 1 END AS u, ${of}`))[0] ??
          (await this.rows(`SELECT 1 AS u, ${of}`))[0]
      if (Number(r?.['u'])) return [`ALTER SEQUENCE ${at} RESTART WITH ${r!['v']}`, used(at)]
    } else if (this.kind === 'mariadb') {
      const r = (
        await this.rows(
          `SELECT CAST(next_not_cached_value AS CHAR) AS v, CAST(minimum_value AS CHAR) AS a, CAST(maximum_value AS CHAR) AS b, CAST(start_value AS CHAR) AS s FROM ${at}`
        )
      )[0]
      if (!r || r['v'] === r['s']) return []
      const [v, a, b] = [r['v'], r['a'], r['b']].map(BigInt) as [bigint, bigint, bigint]
      if (v < a || v > b)
        await this.out.write(
          `-- ${at.replace(/\s+/g, ' ')} was used up, or its last numbers were kept ready, which the server does not tell. If some are left, SETVAL gives them back.\n`
        )
      return [`SELECT SETVAL(${at}, ${v < a ? a : v > b ? b : v}, ${v < a || v > b ? 1 : 0})`]
    }
    return []
  }
  /** What is switched on or off. */
  private async states(
    has: Set<string>,
    seqs: { table?: string | undefined; column?: string | undefined; always?: boolean }[]
  ): Promise<string[]> {
    const { kind, schema } = this,
      out: string[] = []
    if (kind === 'sqlserver')
      for (const r of await this.rows(
        'SELECT OBJECT_NAME(parent_id) AS t, OBJECT_SCHEMA_NAME(object_id) AS s, name AS n FROM sys.triggers WHERE parent_class = 1 AND is_disabled = 1 AND OBJECT_SCHEMA_NAME(parent_id) = @p1',
        [schema]
      ))
        if (has.has(r['t'])) out.push(`DISABLE TRIGGER ${qualify(kind, { schema: r['s'], name: r['n'] })} ON ${this.full(r['t'])}`)
    if (!this.own) return out
    for (const s of seqs)
      if (s.always && has.has(s.table!))
        out.push(`ALTER TABLE ${this.full(s.table!)} ALTER COLUMN ${quoteId(kind, s.column!)} SET GENERATED ALWAYS`)
    for (const r of await this.rows(
      "SELECT c.relname AS t, t.tgname AS n, t.tgenabled::text AS e FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT t.tgisinternal AND t.tgenabled <> 'O' ORDER BY 1, 2",
      [schema]
    ))
      if (has.has(r['t']))
        out.push(
          `ALTER TABLE ${this.full(r['t'])} ${{ D: 'DISABLE', R: 'ENABLE REPLICA', A: 'ENABLE ALWAYS' }[r['e'] as string]} TRIGGER ${quoteId(kind, r['n'])}`
        )
    // In the transaction with the tables, so that no one reads them without it.
    for (const r of await this.rows(
      'SELECT c.relname AS t, c.relrowsecurity AS e, c.relforcerowsecurity AS f FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND (c.relrowsecurity OR c.relforcerowsecurity) ORDER BY 1',
      [schema]
    ))
      if (has.has(r['t'])) {
        if (r['e']) out.push(`ALTER TABLE ${this.full(r['t'])} ENABLE ROW LEVEL SECURITY`)
        if (r['f']) out.push(`ALTER TABLE ${this.full(r['t'])} FORCE ROW LEVEL SECURITY`)
      }
    return out
  }
}

/** Tables, or a whole schema, as one script that runs from top to bottom. Tells how many rows went with a new structure. */
export async function dump(
  conn: Connection,
  driver: Driver,
  source: DataSource,
  schema: string,
  tables: string[] | undefined,
  o: DumpOptions,
  out: Target,
  progress: (s: string) => void
): Promise<number | undefined> {
  if (o.empty && (o.ddl || !o.data)) throw new DbError('Emptying the tables first goes with their rows only, not with their structure')
  // Names outside the search path are written out in full, so the script means the same in any session.
  if (/^(postgres|greenplum|jdbcpg)$/.test(source.kind))
    await conn.run("SELECT pg_catalog.set_config('search_path', 'pg_catalog', false)", quiet)
  if (isMy(source.kind)) await conn.run("SET SESSION time_zone = '+00:00'", quiet)
  await out.write(`-- ${DIALECTS[source.kind].label} · ${schema} · ${new Date().toISOString()}\n`)
  if (source.kind === 'oracle')
    await out.write('-- In SQL*Plus, first run: SET DEFINE OFF, SET SQLBLANKLINES ON and WHENEVER SQLERROR EXIT FAILURE ROLLBACK\n')
  if (source.kind === 'sqlserver')
    await out.write('-- With sqlcmd use -f 65001 -x, for UTF-8 and so that $(NAME) in the text of a view or a routine is left alone.\n')
  if (isMy(source.kind)) await out.write('-- For values above 8 MB the client needs --max-allowed-packet=1G.\n')
  const d = new Dump(conn, driver, source, schema, out, progress)
  if (o.empty) await d.refill(tables)
  else if (o.ddl) return d.build(tables, o.data, o.skip)
  else await d.rowsOnly(tables)
  return
}
