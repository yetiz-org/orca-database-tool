import { baseType, DIALECTS, isMy, isPg, kindOfType, literal, prettyId, prettyRef, qualify, quoteId } from '../shared/dialects.ts'
import { createFormatter } from '../shared/formats.ts'
import { splitStatements } from '../shared/split.ts'
import { addForeignKeys, createTable, exactColumn, indexDdl } from '../shared/sqlgen.ts'
import type { ColumnInfo, DataSource, DbKind, ForeignKeyInfo, ObjInfo, TableInfo } from '../shared/types.ts'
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
      described = await this.driver.describe(this.conn, schema),
      wanted = new Set(names ?? described.map((t) => t.name))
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
  /** Writes the rows; how many of each table. */
  private async data(real: TableInfo[]): Promise<Map<string, number>> {
    await this.seesAll(real)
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
    const counts = await this.contents(real)
    await this.still(false)
    return counts
  }
  private async contents(real: TableInfo[]): Promise<Map<string, number>> {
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
    for (const t of real) {
      // Its rows are in its partitions.
      if (t.suffix?.startsWith('PARTITION BY')) continue
      this.progress(t.name)
      const cols = t.columns.filter((c) => !c.generated),
        at = this.full(t.name),
        identity = kind === 'sqlserver' && cols.some((c) => c.auto)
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
                sql: { kind, file: true, table: t, ref: { schema: this.schema, name: t.name, kind: 'table' } }
              })
            },
            rows: async (r) => {
              let s = ''
              for (const x of r) s += f!.row(x)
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
  private async sequences(): Promise<{ name: string; table?: string; column?: string; always?: boolean; at?: string }[]> {
    if (!this.own) return []
    const out = []
    for (const r of await this.rows(
      "SELECT s.relname AS n, t.relname AS t, a.attname AS c, a.attidentity::text = 'a' AS w FROM pg_class s JOIN pg_namespace n ON n.oid = s.relnamespace LEFT JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.oid AND d.refclassid = 'pg_class'::regclass AND d.refobjsubid > 0 AND d.deptype IN ('a', 'i') LEFT JOIN pg_class t ON t.oid = d.refobjid LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid WHERE s.relkind = 'S' AND n.nspname = $1 ORDER BY 1",
      [this.schema]
    )) {
      const v = (await this.rows(`SELECT last_value::text AS v, is_called AS c FROM ${this.full(r['n'])}`))[0]
      out.push({
        name: r['n'] as string,
        ...(r['t'] ? { table: r['t'] as string, column: r['c'] as string, always: !!r['w'] } : {}),
        ...(v?.['c'] ? { at: v['v'] as string } : {})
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

  /** Rows to add to tables that are there. */
  async rowsOnly(names: string[] | undefined): Promise<void> {
    const { real } = await this.tables(names)
    await this.out.write('\n')
    if (this.kind !== 'sqlite') await this.session()
    if (this.kind === 'sqlserver') await this.codePages(real)
    await this.data(real)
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
      for (const s of await this.sequences())
        if (s.always && has.has(s.table!)) {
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
      if (kind === 'oracle')
        for (const r of await this.rows(
          "SELECT table_name AS t, column_name AS c FROM all_tab_identity_cols WHERE owner = :1 AND generation_type = 'ALWAYS'",
          [schema]
        ))
          if (has.has(r['t'])) no(`${r['t']}.${r['c']} takes no values of its own (GENERATED ALWAYS).`)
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
    const counts = await this.data(real)
    for (const s of on) await this.put(s)
    await this.verify(counts, back)
    // Never back: numbers given out since must not come again.
    for (const s of await this.sequences())
      if (s.at && s.table && has.has(s.table))
        await this.put(
          `SELECT setval(${literal(kind, this.full(s.name))}, GREATEST((SELECT last_value FROM ${this.full(s.name)}), ${s.at}))`
        )
    await this.commit()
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
      native = isMy(kind) || kind === 'sqlite' || kind === 'clickhouse'
    await out.write(
      `-- For an empty ${isMy(kind) ? 'database' : 'schema'}: existing tables are neither dropped nor changed.\n${LEFT_OUT[kind] ? `-- Not in this file: ${LEFT_OUT[kind]}.\n` : ''}`
    )
    const { all, real } = await this.tables(names),
      has = new Set(real.map((t) => t.name)),
      seqs = await this.sequences(),
      owned = new Set(seqs.filter((s) => s.table).map((s) => s.name))
    await out.write('\n')
    // One that is only used by a default stays a sequence of its own, as others may use it too.
    if (own) {
      const its = (d: string) => {
        const m = /^nextval\('(?:.*\.)?("(?:[^"]|"")+"|[^".']+)'::regclass\)$/.exec(d)?.[1]
        return m !== undefined && owned.has(m.startsWith('"') ? m.slice(1, -1).replaceAll('""', '"') : m)
      }
      for (const t of real)
        for (const x of t.columns) if (x.default && /^nextval\(/.test(x.default) && !its(x.default)) x.default = `(${x.default})`
    }
    const objects = (await driver.objects(conn, schema)).filter(
      (x) => !skip.includes(x.kind) && (!names || (x.kind === 'trigger' && x.detail !== undefined && has.has(x.detail)))
    )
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
    for (const x of objects)
      if (
        (x.kind === 'type' && kind !== 'sqlserver') ||
        (x.kind === 'sequence' &&
          !owned.has(x.name) &&
          (own || crdb || !real.some((t) => t.columns.some((c) => c.default?.includes(x.name)))))
      ) {
        const d = await text(x)
        if (d) await this.put(d)
        const at =
          seqs.find((s) => s.name === x.name)?.at ??
          (crdb && x.kind === 'sequence'
            ? (await tryQuery(conn, `SELECT last_value::text AS v FROM ${this.full(x.name)} WHERE is_called`))[0]?.['v']
            : undefined)
        if (withData && at !== undefined && x.kind === 'sequence')
          await this.put(`SELECT setval(${literal(kind, this.full(x.name))}, ${at})`)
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
    let counts = new Map<string, number>()
    if (withData) {
      if (kind === 'sqlserver') await this.codePages(real, true)
      counts = await this.data(real)
      // The next CREATE would commit them.
      if (kind === 'oracle') await this.verify(counts)
      if (own)
        for (const s of seqs)
          if (s.at && s.table && has.has(s.table))
            await this.put(
              `SELECT setval(pg_get_serial_sequence(${literal(kind, this.full(s.table))}, ${literal(kind, s.column!)}), ${s.at})`
            )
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
          make: splitStatements(d.replace(key, '').replace(/,\n\)/, '\n)'), kind).map((s) => s.text),
          keys: [...d.matchAll(key)].map((m) => `ALTER TABLE ${at} ADD ${m[0].trim().replace(/,$/, '')}`)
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
          always = await this.rows(
            "SELECT column_name AS c FROM all_tab_identity_cols WHERE table_name = :1 AND owner = :2 AND generation_type = 'ALWAYS'",
            [t.name, schema]
          )
        // It would refuse the numbers the rows already have.
        const make = [
          ...splitStatements(always.length ? d.replace(/GENERATED ALWAYS AS IDENTITY/g, 'GENERATED BY DEFAULT AS IDENTITY') : d, kind).map(
            (s) => s.text
          ),
          ...createTable(kind, t, { foreignKeys: false }).slice(1)
        ]
        const keys = t.foreignKeys.length
          ? splitStatements(await get("GET_DEPENDENT_DDL('REF_CONSTRAINT', :1, :2)"), kind).map((s) => s.text)
          : []
        return {
          make,
          keys: [...always.map((r) => `ALTER TABLE ${at} MODIFY (${quoteId(kind, r['c'])} GENERATED ALWAYS AS IDENTITY)`), ...keys]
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
            `SELECT c.name AS n, c.collation_name AS co, c.is_sparse AS sp, CONVERT(varchar(40), i.seed_value) AS s, CONVERT(varchar(40), i.increment_value) AS i, CONVERT(varchar(40), i.last_value) AS l FROM sys.columns c LEFT JOIN sys.identity_columns i ON i.object_id = c.object_id AND i.column_id = c.column_id WHERE c.object_id = OBJECT_ID(@p1)`,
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
        r = id && more.get(id.name)
      const make = createTable(kind, full, { foreignKeys: false })
      if (r?.['s'] && r['i'])
        make[0] = make[0]!.replace(
          `${quoteId(kind, id!.name)} ${id!.type} IDENTITY(1,1)`,
          () => `${quoteId(kind, id!.name)} ${id!.type} IDENTITY(${r['s']},${r['i']})`
        )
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
    return { make: createTable(kind, t, { foreignKeys: false }), keys: addForeignKeys(kind, t) }
  }
  /** What is switched on or off. */
  private async states(has: Set<string>, seqs: { table?: string; column?: string; always?: boolean }[]): Promise<string[]> {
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
  if (source.kind === 'postgres' || source.kind === 'greenplum')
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
