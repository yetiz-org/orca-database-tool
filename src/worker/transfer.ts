import { randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, type WriteStream } from 'node:fs'
import { appendFile, copyFile, mkdtemp, open, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { baseType, isCql, isMy, isPg, kindOfType, literal, qualify, quoteId } from '../shared/dialects.ts'
import { type Template, createFormatter, longForOracle, typeFor } from '../shared/formats.ts'
import { changeSql } from '../shared/sqlgen.ts'
import { splitStatements } from '../shared/split.ts'
import type { Cell, Column, ColumnInfo, DbKind, ExportFormat, ObjRef, RowChange, TableInfo } from '../shared/types.ts'
import { aliasType, DbError, type Connection, type Driver, type Sink, query } from './drivers/base.ts'
import { XlsxWriter } from './xlsx.ts'

export const quiet: Sink = { columns() {}, rows: () => true }

/** Export files, kept in a private temporary folder until they are saved or dropped. */
export class Files {
  private dir: Promise<string> | undefined
  private readonly map = new Map<string, { path: string; name: string; timer: NodeJS.Timeout }>()
  async create(name: string): Promise<{ id: string; path: string }> {
    const dir = await (this.dir ??= mkdtemp(join(tmpdir(), 'orca-db-')))
    const id = randomUUID(),
      path = join(dir, id)
    // A panel may close before it collects its file.
    const timer = setTimeout(() => void this.drop(id), 60 * 60_000)
    timer.unref?.()
    this.map.set(id, { path, name, timer })
    return { id, path }
  }
  async append(id: string, data: Uint8Array): Promise<void> {
    await appendFile(this.at(id).path, data, { mode: 0o600 })
  }
  at(id: string) {
    const f = this.map.get(id)
    if (!f) throw new DbError('This export has expired; run it again')
    return f
  }
  async read(id: string, offset: number, length: number): Promise<{ data: string; size: number }> {
    const f = await open(this.at(id).path)
    try {
      const { size } = await f.stat(),
        b = Buffer.alloc(Math.min(length, 640_000, Math.max(0, size - offset)))
      await f.read(b, 0, b.length, offset)
      return { data: b.toString('base64'), size }
    } finally {
      await f.close()
    }
  }
  /** Copies into Downloads under a name that is still free. */
  async toDownloads(id: string): Promise<string> {
    const f = this.at(id),
      dir = existsSync(join(homedir(), 'Downloads')) ? join(homedir(), 'Downloads') : homedir()
    const dot = f.name.lastIndexOf('.'),
      stem = dot > 0 ? f.name.slice(0, dot) : f.name,
      ext = dot > 0 ? f.name.slice(dot) : ''
    for (let n = 0; n < 1000; n++) {
      const path = join(dir, n ? `${stem} (${n})${ext}` : f.name)
      try {
        await copyFile(f.path, path, 1 /* COPYFILE_EXCL */)
        await this.drop(id)
        return path
      } catch (e: any) {
        if (e.code !== 'EEXIST') throw e
      }
    }
    throw new DbError('No free file name in Downloads')
  }
  async drop(id: string): Promise<void> {
    const f = this.map.get(id)
    if (f) {
      clearTimeout(f.timer)
      this.map.delete(id)
      await rm(f.path, { force: true })
    }
  }
  async dispose(): Promise<void> {
    for (const f of this.map.values()) clearTimeout(f.timer)
    this.map.clear()
    if (this.dir) await rm(await this.dir, { recursive: true, force: true })
  }
}

/** A file writer that waits when the disk is behind. */
export class Out {
  private readonly stream: WriteStream
  private failed: Error | undefined
  constructor(readonly path: string) {
    this.stream = createWriteStream(path, { mode: 0o600 })
    this.stream.on('error', (e) => {
      this.failed = e
    })
  }
  async write(data: string | Uint8Array): Promise<void> {
    if (this.failed) throw this.failed
    if (data.length && !this.stream.write(data))
      await new Promise<void>((ok, fail) => {
        const done = () => {
            this.stream.off('error', bad)
            ok()
          },
          bad = (e: Error) => {
            this.stream.off('drain', done)
            fail(e)
          }
        this.stream.once('drain', done)
        this.stream.once('error', bad)
      })
  }
  async end(): Promise<number> {
    await new Promise<void>((ok, fail) => {
      if (this.failed) return fail(this.failed)
      this.stream.once('error', fail)
      this.stream.end(() => ok())
    })
    return (await stat(this.path)).size
  }
}

export interface ExportOptions {
  format: ExportFormat
  header?: boolean
  nullText?: string
  delimiter?: string
  ref?: ObjRef
  kind: DbKind
  key?: string[]
  /** Leaves out what the table numbers itself. */
  skipAuto?: boolean
  template?: Template
}

/** A sink that writes rows to a file in the chosen format. */
export function fileSink(
  out: Out,
  o: ExportOptions,
  onRows: (n: number) => void
): Sink & {
  finish(): Promise<void>
  /** The table gives numbers itself, and the file brings its own. */ identity: boolean
  /** Where the rows come from, if that is a table. */ table: TableInfo | undefined
} {
  let columns: Column[] | undefined,
    xlsx: XlsxWriter | undefined,
    f: ReturnType<typeof createFormatter> | undefined,
    n = 0
  let started = false
  const parts: Uint8Array[] = []
  const flush = async () => {
    while (parts.length) await out.write(parts.shift()!)
  }
  // A client may take the file for some other encoding.
  const charset = !o.format.startsWith('sql-')
    ? ''
    : isMy(o.kind)
      ? 'SET NAMES utf8mb4;\n'
      : o.kind === 'postgres' || o.kind === 'greenplum'
        ? "SET client_encoding = 'UTF8';\n"
        : ''
  const start = async () => {
    if (!started && f) {
      started = true
      await out.write(charset + own('ON') + f.start())
    }
  }
  // The table may be a plain one where the file is read.
  const own = (how: 'ON' | 'OFF') => {
    if (!self.identity || !/^sql-(insert|rows)$/.test(o.format) || o.kind !== 'sqlserver' || !o.ref) return ''
    const at = qualify('sqlserver', o.ref)
    return `IF OBJECTPROPERTY(OBJECT_ID(${literal('sqlserver', at)}), 'TableHasIdentity') = 1 SET IDENTITY_INSERT ${at} ${how};\n`
  }
  const self = {
    identity: false,
    table: undefined as TableInfo | undefined,
    columns(c: Column[]) {
      if (columns) throw new DbError('Export one result at a time')
      columns = c
      if (o.format === 'xlsx') xlsx = new XlsxWriter(c, (b) => parts.push(b))
      else
        f = createFormatter({
          format: o.format,
          columns: c,
          ...(o.header !== undefined ? { header: o.header } : {}),
          ...(o.nullText !== undefined ? { nullText: o.nullText } : {}),
          ...(o.delimiter ? { delimiter: o.delimiter } : {}),
          ...(o.template ? { template: o.template } : {}),
          sql: {
            kind: o.kind,
            file: true,
            ref: o.ref ?? { name: 'result', kind: 'table' },
            ...(o.key ? { key: o.key } : {}),
            ...(self.table ? { table: self.table } : {}),
            ...(self.identity && o.kind === 'postgres' ? { clause: 'OVERRIDING SYSTEM VALUE' } : {})
          }
        })
    },
    async rows(rows: Cell[][]) {
      if (xlsx) {
        xlsx.write(rows)
        await flush()
      } else {
        await start()
        let s = ''
        for (const r of rows) s += f!.row(r)
        await out.write(s)
      }
      onRows((n += rows.length))
      return true
    },
    async finish() {
      if (xlsx) {
        xlsx.end()
        await flush()
      } else if (f) {
        await start()
        await out.write(f.end() + own('OFF'))
      }
    }
  }
  return self
}

/** An auto-increment column takes 0 for "the next number", unless told otherwise. */
export const KEEP_ZERO = "SET @odbt_mode = @@SESSION.sql_mode, SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_AUTO_VALUE_ON_ZERO')"
/** MySQL shows and reads a TIMESTAMP in the time zone of the session, so two sessions have to use the same one. `where` was written for the zone of `from`. */
export async function oneZone(from: Connection, to: Connection, where: boolean): Promise<void> {
  if (!where) {
    for (const c of [from, to]) await c.run("SET SESSION time_zone = '+00:00'", quiet)
    return
  }
  const zone = async (c: Connection) =>
      (
        await query(
          c,
          "SELECT @@session.time_zone AS z, @@system_time_zone AS s, TIME_FORMAT(TIMEDIFF(NOW(), UTC_TIMESTAMP()), '%H:%i') AS d"
        )
      )[0]!,
    a = await zone(from),
    b = await zone(to)
  if (a['z'] === b['z'] && (a['z'] !== 'SYSTEM' || a['s'] === b['s'])) return
  await to.run(`SET SESSION time_zone = '${a['z'] === 'SYSTEM' ? String(a['d']).replace(/^(?!-)/, '+') : a['z']}'`, quiet)
}

/** Collations of the text columns of a SQL Server table, or only of those that keep text in a code page, whatever name their type has. */
export async function collations(conn: Connection, ref: ObjRef, paged = false): Promise<Map<string, string>> {
  return new Map(
    (
      await query(
        conn,
        `SELECT name AS n, collation_name AS c FROM sys.columns WHERE object_id = OBJECT_ID(@p1) AND collation_name IS NOT NULL${paged ? " AND TYPE_NAME(system_type_id) IN ('char', 'varchar', 'text')" : ''}`,
        [qualify('sqlserver', ref)]
      )
    ).map((r) => [r['n'] as string, r['c'] as string])
  )
}
/** A copied column for another SQL Server database, where its type may not exist, and text without a collation would get the code page that database happens to use. */
export async function settle(to: Connection, c: ColumnInfo, collation: string | undefined): Promise<ColumnInfo> {
  const { base, ...x } = c
  if (base) {
    const there = await aliasType(to, c.type)
    if (there?.base === base && (!/^((var)?char|text)\b/.test(base) || there.collation === collation)) return c
    x.type = base
  }
  return collation ? { ...x, collation } : x
}
/** SQL Server puts a question mark for every character that the code page of a varchar column does not have, and says nothing. */
export class CodePages {
  private known: Map<string, string> | undefined
  constructor(
    private readonly conn: Connection,
    private readonly ref: ObjRef
  ) {}
  async check(column: { name: string }, values: (Cell | undefined)[]): Promise<void> {
    const odd = [...new Set(values.filter((v): v is string => typeof v === 'string' && /[^\x00-\x7f]/.test(v)))],
      page = odd.length ? (this.known ??= await collations(this.conn, this.ref, true)).get(column.name) : undefined
    if (!page) return
    for (let i = 0; i < odd.length;) {
      const part: string[] = []
      for (let size = 0; i < odd.length && part.length < 200 && size < 1e6; i++) {
        part.push(odd[i]!)
        size += odd[i]!.length
      }
      const bad = (
        await query(
          this.conn,
          `SELECT TOP 1 LEFT(v, 40) AS v FROM (VALUES ${part.map((v) => `(${literal('sqlserver', v)})`).join(', ')}) x(v) WHERE CONVERT(nvarchar(max), CONVERT(varchar(max), v COLLATE ${page})) COLLATE Latin1_General_BIN2 <> CONVERT(nvarchar(max), v) COLLATE Latin1_General_BIN2`
        )
      )[0]
      if (bad) throw new DbError(`Column ${column.name} (${page}) cannot hold these characters: ${bad['v']}`, { code: 'CODE_PAGE' })
    }
  }
}

/** The next number of a sequence knows nothing of rows that brought their own; the other databases see to it themselves. It only ever moves on, and stays within its limits. */
export async function followRows(conn: Connection, kind: DbKind, ref: ObjRef, columns: string[]): Promise<void> {
  if (kind !== 'postgres' && kind !== 'greenplum' && kind !== 'cockroachdb') return
  const at = qualify(kind, ref),
    name = literal(kind, at)
  // A domain counts as the type under it. Without the right to read the column its highest number is unknown, and the sequence stays.
  const l = (
    await query(
      conn,
      `WITH RECURSIVE t(n, o) AS (SELECT a.attname, a.atttypid FROM pg_attribute a WHERE a.attrelid = ${name}::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege(${name}, a.attname::text, 'SELECT')
      UNION ALL SELECT t.n, y.typbasetype FROM t JOIN pg_type y ON y.oid = t.o WHERE y.typtype = 'd')
    SELECT s.n, s.s FROM (SELECT t.n, pg_get_serial_sequence(${name}, t.n::text) AS s FROM t WHERE t.o IN ('int2'::regtype, 'int4'::regtype, 'int8'::regtype, 'numeric'::regtype)) s
    WHERE s.s IS NOT NULL AND has_sequence_privilege(s.s, 'UPDATE') AND has_sequence_privilege(s.s, 'SELECT')`
    )
  ).filter((r) => columns.includes(r['n']))
  // Only ever that one sequence: the views that list them open, and lock, every sequence there is.
  const own = l.length > 0 && !!(await query(conn, "SELECT current_setting('server_version_num')::int >= 100000 AS x"))[0]?.['x']
  for (const r of l) {
    const q = (
      await query(
        conn,
        own
          ? `SELECT seqincrement::text AS i, seqmin::text AS a, seqmax::text AS b FROM pg_catalog.pg_sequence WHERE seqrelid = ${literal(kind, r['s'])}::regclass`
          : `SELECT increment_by::text AS i, min_value::text AS a, max_value::text AS b FROM ${r['s']}`
      )
    )[0]
    if (!q) continue
    const c = quoteId(kind, r['n']),
      down = String(q['i']).startsWith('-')
    await conn.run(
      `SELECT setval(${literal(kind, r['s'])}, a.m) FROM (SELECT ${down ? 'min' : 'max'}(${c})::bigint AS m FROM ${at} WHERE ${c} BETWEEN ${q['a']} AND ${q['b']}) a, ${r['s']} b WHERE a.m ${down ? '<' : '>'} b.last_value OR (a.m = b.last_value AND NOT b.is_called)`,
      quiet
    )
  }
}

/** Writes rows to a table in batches. `finish` goes before the commit. */
export class RowWriter {
  private pages: CodePages | undefined
  private f: ReturnType<typeof createFormatter> | undefined
  private ids: { on: boolean; clause?: string } | undefined
  written = 0
  constructor(
    private readonly conn: Connection,
    private readonly driver: Driver,
    private readonly kind: DbKind,
    private readonly ref: ObjRef,
    private readonly columns: Column[],
    private readonly table?: TableInfo
  ) {}
  async write(rows: Cell[][]): Promise<void> {
    if (this.driver.applyChanges) {
      const changes: RowChange[] = rows.map((r) => ({
        type: 'insert',
        values: Object.fromEntries(r.map((c, i) => [this.columns[i]!.name, c]))
      }))
      const step = this.kind === 'mongodb' ? 1000 : 100
      for (let i = 0; i < changes.length; i += step) {
        const part = changes.slice(i, i + step)
        try {
          await this.driver.applyChanges(this.conn, this.ref, part, false)
        } catch (e: any) {
          this.written += e.saved ?? 0
          throw e
        }
        this.written += part.length
      }
      return
    }
    if (!this.f && isMy(this.kind)) await this.conn.run(KEEP_ZERO, quiet)
    if (this.kind === 'sqlserver') {
      this.pages ??= new CodePages(this.conn, this.ref)
      for (const [i, c] of this.columns.entries())
        await this.pages.check(
          c,
          rows.map((r) => r[i])
        )
    }
    this.ids ??= await this.ownNumbers()
    this.f ??= createFormatter({
      format: 'sql-insert',
      columns: this.columns,
      sql: {
        kind: this.kind,
        ref: this.ref,
        ...(this.kind === 'jdbc' ? { batch: 1 } : {}),
        ...(this.table ? { table: this.table } : {}),
        ...(this.ids.clause ? { clause: this.ids.clause } : {})
      }
    })
    let sql = '',
      n = 0
    const flush = async () => {
      if (!sql) return
      const text = sql.replace(/;\n$/, '')
      sql = ''
      // A counter shared by a partition takes a statement of its own.
      try {
        for (const x of isCql(this.kind) ? splitStatements(text, this.kind) : [{ text }]) await this.conn.run(x.text, quiet)
      } catch (e: any) {
        throw new DbError(`Rows ${this.written + 1}–${this.written + n}: ${e.message}`, { code: e.code })
      }
      this.written += n
      n = 0
    }
    for (const r of rows) {
      // Too long to be written out in the statement; for DynamoDB that is 8 KB, and binary values have no written form at all.
      if (this.kind === 'dynamodb' || (this.kind === 'oracle' && r.some((v, i) => longForOracle(v, this.columns[i]!.kind)))) {
        await flush()
        const b = changeSql(
          this.kind,
          this.ref,
          { type: 'insert', values: Object.fromEntries(r.map((v, i) => [this.columns[i]!.name, v])) },
          Object.fromEntries(this.columns.map((c) => [c.name, c.type])),
          this.driver.params
        )
        try {
          await this.conn.run(b.sql, quiet, { params: b.params })
        } catch (e: any) {
          throw new DbError(`Row ${this.written + 1}: ${e.message}`, { code: e.code })
        }
        this.written++
        continue
      }
      const s = this.f.row(r)
      sql += s
      n++
      if (s.endsWith(';\n')) await flush()
    }
    sql += this.f.end()
    await flush()
  }
  /** Numbers of an identity column are written as they are, which two databases allow only when told so. */
  private async ownNumbers(): Promise<{ on: boolean; clause?: string }> {
    const at = qualify(this.kind, this.ref),
      has = (l: Record<string, any>[]) => l.some((r) => this.columns.some((c) => c.name === r['n']))
    if (
      this.kind === 'sqlserver' &&
      has(await query(this.conn, 'SELECT name AS n FROM sys.identity_columns WHERE object_id = OBJECT_ID(@p1)', [at]))
    ) {
      await this.conn.run(`SET IDENTITY_INSERT ${at} ON`, quiet)
      return { on: true }
    }
    if (
      this.kind === 'postgres' &&
      has(
        await query(
          this.conn,
          "SELECT column_name AS n FROM information_schema.columns WHERE identity_generation = 'ALWAYS' AND table_name = $1 AND table_schema = COALESCE($2, current_schema())",
          [this.ref.name, this.ref.schema ?? null]
        )
      )
    )
      return { on: false, clause: 'OVERRIDING SYSTEM VALUE' }
    return { on: false }
  }
  async finish(): Promise<void> {
    const at = qualify(this.kind, this.ref)
    if (this.ids?.on) await this.conn.run(`SET IDENTITY_INSERT ${at} OFF`, quiet)
    if (this.written)
      await followRows(
        this.conn,
        this.kind,
        this.ref,
        this.columns.map((c) => c.name)
      )
  }
}

const ZONED = /timestamptz|datetimeoffset|with (local )?time zone/i
/** Times written the way the other database reads them. Without a time zone in the target column, the moment is kept as UTC. */
export function fitTimes(from: DbKind, to: DbKind, types: string[]): (row: Cell[]) => Cell[] {
  const at = types.map((t, i) => (kindOfType(t) === 'date' ? i : -1)).filter((i) => i >= 0)
  if (from === to || !at.length) return (row) => row
  return (row) => {
    for (const i of at) {
      const v = row[i],
        m = typeof v === 'string' ? /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(\.\d+)?(?:\s*(Z|[+-]\d\d)(?::?(\d\d))?)?$/.exec(v) : null
      if (!m) continue
      const frac = to === 'sqlserver' ? (m[3] ?? '').slice(0, 8) : (m[3] ?? '')
      if (!m[4]) {
        row[i] = `${m[1]} ${m[2]}${frac}`
        continue
      }
      const zone = m[4] === 'Z' ? '+00:00' : `${m[4]}:${m[5] ?? '00'}`
      row[i] = ZONED.test(types[i]!)
        ? `${m[1]} ${m[2]}${frac} ${zone}`
        : `${new Date(`${m[1]}T${m[2]}${zone}`).toISOString().slice(0, 19).replace('T', ' ')}${frac}`
    }
    return row
  }
}

/** A table for another database: same shape, nearest types. */
export function translateTable(t: TableInfo, from: DbKind, to: DbKind, target: { schema?: string; name: string }): TableInfo {
  const near = from === to || (isPg(from) && isPg(to)) || (isMy(from) && isMy(to)) || (isCql(from) && isCql(to))
  return {
    ...(target.schema ? { schema: target.schema } : {}),
    name: target.name,
    kind: 'table',
    indexes: [],
    foreignKeys: [],
    columns: t.columns.map((c) => {
      if (near)
        return {
          name: c.name,
          type: c.type,
          ...(c.base ? { base: c.base } : {}),
          nullable: c.nullable,
          ...(c.default &&
          !c.generated &&
          !(c.auto && /nextval/.test(c.default)) &&
          (!/nextval/.test(c.default) || (/^nextval\(/.test(c.default) && /^(integer|bigint|smallint)$/.test(c.type)))
            ? { default: c.default }
            : {}),
          ...(c.auto ? { auto: true } : {})
        }
      const old = baseType(c),
        k = kindOfType(old),
        sized = /\((\d+)\)$/.exec(old)
      const int = /^(u?int|integer|bigint|smallint|tinyint|mediumint|serial|number\(\d+\)$)/i.test(old)
      const cls =
        k === 'number'
          ? int
            ? 'integer'
            : 'number'
          : k === 'bool'
            ? 'bool'
            : k === 'binary'
              ? 'binary'
              : k === 'json'
                ? 'json'
                : k === 'date'
                  ? /^date$/i.test(old) && from !== 'oracle'
                    ? 'date'
                    : /^time(\W|$)/i.test(old)
                      ? 'text'
                      : ZONED.test(old)
                        ? 'timestamptz'
                        : 'timestamp'
                  : 'text'
      const key = t.primaryKey?.columns.includes(c.name)
      let type = typeFor(to, cls)
      // Keys need a bounded text type on most databases.
      if (cls === 'text' && (key || sized)) {
        const n = Math.min(Number(sized?.[1] ?? 255), key ? 255 : 4000)
        type =
          isMy(to) || to === 'jdbc'
            ? `varchar(${n})`
            : to === 'sqlserver'
              ? `nvarchar(${n})`
              : to === 'oracle'
                ? `VARCHAR2(${n} CHAR)`
                : type
      }
      if (to === 'clickhouse' && (key || !c.nullable)) type = type.replace(/^Nullable\((.*)\)$/, '$1')
      return { name: c.name, type, nullable: c.nullable && !key }
    }),
    ...(t.primaryKey?.columns.length ? { primaryKey: { columns: t.primaryKey.columns } } : {}),
    // How rows are spread over the nodes, and how they are sorted, is part of the key.
    ...(near && t.partition ? { partition: t.partition } : {}),
    ...(near && t.clustering ? { clustering: t.clustering } : {})
  }
}
