import type { Duplex } from 'node:stream'
import type { Cell, Column, DataSource, ObjInfo, ObjRef, PlanNode, TableInfo, Unread, ValueKind } from '../../shared/types.ts'
import type { Bound, ParamStyle } from '../../shared/sqlgen.ts'

export interface ConnectConfig {
  source: DataSource
  host: string
  port: number
  user?: string
  password?: string
  database?: string
  /** Set when TLS is on. */
  tls?: { rejectUnauthorized: boolean; ca?: string; cert?: string; key?: string; servername?: string }
  options: Record<string, string>
  /** Traffic goes through a tunnel, so other cluster nodes cannot be reached. */
  tunneled: boolean
  /** It goes out from another machine, so nothing may be reached from this one. */ away?: boolean
  timeoutMs: number
  /** What later requests belong to, where each has a socket of its own. */ line?: import('../line.ts').Line
  /** Opens files on the machine it goes out from, which has this name. */ far?: { name: string; lite: () => Promise<Duplex> }
}

export interface Sink {
  /** Called once per result set, before its rows. */
  columns(columns: Column[]): void
  /** Resolves to false when no more rows are wanted. */
  rows(rows: Cell[][]): Promise<boolean> | boolean
}
export interface RunOptions {
  params?: Bound['params']
  /** Rows the caller can use; drivers may stop there. */
  maxRows?: number
  /** For SQL: SQLite, where any column holds values of any type, then gives them as `Written`. */
  written?: boolean
}
export interface RunInfo {
  affected?: number
  messages?: string[]
}

export interface Connection {
  /** Whether a transaction is open, where the driver can tell. */
  inTx?(): boolean | undefined
  readonly version: string
  readonly open: boolean
  /** What it was told that only the driver keeps, to be told to the connection that takes its place. */
  readonly again?: string | undefined
  run(sql: string, sink: Sink, options?: RunOptions): Promise<RunInfo>
  cancel(): Promise<void>
  close(): Promise<void>
  begin?(isolation?: string): Promise<void>
  commit?(): Promise<void>
  rollback?(): Promise<void>
  /** Default schema for unqualified names. */
  use?(schema: string): Promise<void>
}

export interface Driver {
  /** How bound values are written. */
  params: ParamStyle
  /** The codes by which it says that something may not be read, and nothing else. */ denied?: RegExp
  connect(config: ConnectConfig): Promise<Connection>
  catalogs?(c: Connection): Promise<{ name: string; current: boolean }[]>
  schemas(c: Connection): Promise<{ name: string; current: boolean }[]>
  objects(c: Connection, schema: string): Promise<ObjInfo[]>
  /** Full table structure, for one table or a whole schema. */
  describe(c: Connection, schema: string, table?: string): Promise<TableInfo[]>
  /** Source text the database itself keeps; undefined when it has to be generated. */
  ddl?(c: Connection, ref: ObjRef): Promise<string | undefined>
  explain?(c: Connection, sql: string, analyze: boolean): Promise<PlanNode[]>
  /** Rows of an object that is not reached by SELECT. */
  browse?(
    c: Connection,
    ref: ObjRef,
    o: { offset: number; limit: number; where?: string; orderBy?: string }
  ): Promise<{ columns: Column[]; rows: Cell[][]; hasMore: boolean; key: string[]; statement: string; readOnlyReason?: string }>
  /** Copies the rows to a connection of the same kind as they are, where cells would lose their types. Resolves to their number. */
  copy?(
    from: Connection,
    ref: ObjRef,
    to: Connection,
    target: ObjRef,
    where: string | undefined,
    step: (rows: number) => void
  ): Promise<number>
  /** Where the database has no COUNT. `where` has been checked. */
  count?(c: Connection, ref: ObjRef, where?: string): Promise<number>
  /** One whole value of a row, where a key alone does not make a filter. */
  cell?(c: Connection, ref: ObjRef, key: Record<string, Cell>, column: string, type?: string): Promise<Cell>
  /** Row edits that are not SQL. Resolves to the statements it ran. */
  applyChanges?(c: Connection, ref: ObjRef, changes: import('../../shared/types.ts').RowChange[], dryRun: boolean): Promise<string[]>
}

export class DbError extends Error {
  code?: string
  pos?: number
  /** Changes that stayed, when a batch without a transaction stops halfway. */
  saved?: number
  /** The part of the message that the database itself said: it is never translated. */
  theirs?: string
  /** The server gave no answer to what it was sent, or says itself that it does not know: it may have done it. */
  lost?: true
  /** The message says already that nobody knows whether it was saved. */
  unsure?: true
  constructor(
    message: string,
    o: {
      code?: string
      pos?: number
      saved?: number
      theirs?: string | undefined
      lost?: boolean | undefined
    } = {}
  ) {
    super(message)
    this.name = 'DbError'
    if (o.code) this.code = o.code
    if (o.pos) this.pos = o.pos
    if (o.saved !== undefined) this.saved = o.saved
    if (o.theirs) this.theirs = o.theirs
    if (o.lost) this.lost = true
  }
}
/** What the database said in an error that a driver caught; `text` is how it is shown. One of our own stays ours. */
export const quoted = (e: any, text: string = e.message): { theirs?: string | undefined } => ({
  theirs: e instanceof DbError ? e.theirs : text
})
/**
 * What the database said in any error: one of ours knows, and those of a commit or a sign-in come as the library made them.
 * They show by what only an answer of the server has: of PostgreSQL, MySQL, Oracle, SQL Server, SQLite, MongoDB, Cassandra.
 */
export const theirsOf = (e: any): string | undefined =>
  e instanceof DbError
    ? e.theirs
    : (e?.sqlMessage ??
      (e?.severity || e?.errorNum || e?.number || e?.errcode || /^(Mongo|ResponseError)/.test(e?.name) ? e.message : undefined))

/** A stop that did not help ends the connection; `FORCED` is its code, and nothing may hide it. */
export const FORCED =
  'The query did not stop, so its connection was closed, and what was not committed is gone. If it was saving something, check the data before doing it again.'
export const UNSURE = '\nIt is not known whether this was saved. Check the data before doing it again.'
/** The server itself does not know how it ended: SQL has two states for that. */
export const UNKNOWN = /^(40003|08007)$/
/** Whether what was sent may have been done although an error came. Where every request has a line of its own, only the driver knows; and where a line broke, that may be heard only after the error. */
export const doubtful = (e: any, c: Connection): boolean =>
  !!e.lost || !c.open || /^(ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT)$/.test(e.code)
/** After such an error of something that saves. */
export function unsure(e: any): DbError {
  const x = around(e, e.message + UNSURE)
  x.unsure = true
  return x
}
/** The same error with more said around it. */
export function around(e: any, text: string): DbError {
  const x = new DbError(text, { code: e.code, theirs: theirsOf(e), lost: e.lost })
  if (e.unsure) x.unsure = true
  return x
}
/** What may commit on its way: when it is stopped, a part of it may be saved. */
export const partly = (sql: string): boolean =>
  /^(?:\s|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(?:call\b|(?:begin|declare|do)\b[\s\S]*\b(?:commit|call)\b)/i.test(sql)
/** The text of a statement as Oracle takes it: only PL/SQL keeps its last semicolon. */
export const oracleText = (sql: string): string =>
  /^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*(?:begin|declare|call|create)\b/i.test(sql) && /\bend\b[^;]*;?\s*$/i.test(sql)
    ? sql.replace(/;?\s*$/, ';')
    : sql.replace(/;\s*$/, '')
/** What ends the levels of BEGIN TRAN in SQL Server, of which only the last saves anything. `left`: how many stay. */
export const commitLevels = (left: number): string => `DECLARE @n int = @@TRANCOUNT WHILE @n > ${left} BEGIN COMMIT SET @n -= 1 END`
/** The server named in a JDBC URL: every driver has its own way to write it, but nearly all have host:port. */
export const JDBC_HOST = /(\/\/|@|:)([A-Za-z0-9_.-]+|\[[0-9A-Fa-f:]+\]):(\d{2,5})(?=[/;?:,&]|$)/

/** Gets a connection ready that has signed in. One that this fails for is not left open: nobody else would close it. */
export async function ready<T extends Connection>(c: T, f: () => Promise<unknown>): Promise<T> {
  try {
    await f()
    return c
  } catch (e) {
    await within(c.close(), 1000)
    throw e
  }
}
export async function commit(c: Connection): Promise<void> {
  try {
    await c.commit!()
  } catch (e) {
    throw doubtful(e, c) ? unsure(e) : e
  }
}

/** Runs a query and returns rows as objects with lower-case keys. */
export async function query(c: Connection, sql: string, params: Cell[] = []): Promise<Record<string, any>[]> {
  const out: Record<string, any>[] = []
  let names: string[] = []
  await c.run(
    sql,
    {
      columns: (cols) => {
        names = cols.map((x) => x.name.toLowerCase())
      },
      rows: (rows) => {
        for (const r of rows) out.push(Object.fromEntries(r.map((v, i) => [names[i]!, v])))
        return true
      }
    },
    params.length ? { params: params.map((value) => ({ value })) } : {}
  )
  return out
}
export async function tryQuery(c: Connection, sql: string, params: Cell[] = []): Promise<Record<string, any>[]> {
  try {
    return await query(c, sql, params)
  } catch (e) {
    // Without a line there is no answer, which is not the same as none.
    if (!c.open) throw e
    return []
  }
}

/** MySQL forgets a stop that comes between two steps of a procedure, or before the statement is there. So it is told again as long as that goes on. */
export function insist(stop: () => Promise<unknown>, on: () => boolean): void {
  let n = 0
  const again = () => {
    if (on())
      void stop()
        .catch(() => {})
        .then(() => ++n < 20 && wait())
  }
  const wait = () => setTimeout(again, 250).unref?.()
  wait()
}
/** What may be otherwise a moment later: somebody changed the same tables, and one had to give way. */
const PASSES = /^(1205|3960|40001|40P01|XX000|ER_LOCK_DEADLOCK)$/
/** Asks for something about the structure, and once more where that fails, as it does when something is dropped just then. */
export async function twice<T>(ask: () => Promise<T>, on: () => boolean): Promise<T> {
  for (let n = 0; ; n++)
    try {
      return await ask()
    } catch (e: any) {
      const passes = PASSES.test(e.code) || /deadlock/i.test(e.message)
      // Within a transaction that has failed there comes no answer either.
      if (!on() || e.code === '25P02' || n >= (passes ? 4 : 1)) throw e
      if (passes) await new Promise((ok) => setTimeout(ok, 50 * 3 ** n))
    }
}
/** That it could not be read is not the same as there being none. */
export function lacks(tables: TableInfo[], what: Unread[]): void {
  for (const t of tables) if (t.kind === 'table') t.unknown = [...new Set([...(t.unknown ?? []), ...what])]
}
/** Reads a part of the structure of all tables. */
export async function part(c: Connection, set: TableSet, what: Unread[], read: () => Promise<void>): Promise<void> {
  try {
    await twice(read, () => c.open)
  } catch (e: any) {
    // Without a line there is no answer.
    if (!c.open || e.code === '25P02') throw e
    lacks(set.all(), what)
  }
}

/** Lets callbacks of one run be ended from outside, when the answer they wait for can no longer come. */
export class Breaker {
  private broken: Error | undefined
  private fail: ((e: Error) => void) | undefined
  readonly trip = (e: Error): void => {
    this.broken ??= e
    this.fail?.(this.broken)
  }
  wait<T>(f: (ok: (v: T) => void, fail: (e: unknown) => void) => void): Promise<T> {
    return new Promise<T>((ok, fail) => {
      if (this.broken) return fail(this.broken)
      this.fail = fail
      f(ok, fail)
    }).finally(() => {
      this.fail = undefined
    })
  }
}
export const LOST = 'The connection to the database was lost'
/** Resolves with the promise, or after `ms` without it. */
export const within = async (p: Promise<unknown>, ms: number): Promise<void> => {
  let t: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      p.catch(() => {}),
      new Promise((ok) => {
        t = setTimeout(ok, ms)
      })
    ])
  } finally {
    clearTimeout(t)
  }
}

export const hex = (b: Uint8Array): string => '0x' + Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex')
export const unhex = (s: string): Buffer => Buffer.from(s.replace(/^0x/i, ''), 'hex')

/** Integers a JS number holds exactly become numbers; anything else stays text. */
export function exactNumber(s: string): Cell {
  return /^-?\d{1,15}$/.test(s) && !/^-?0\d/.test(s) ? Number(s) : s
}
export const list = <T>(v: unknown): T[] => (typeof v === 'string' ? (JSON.parse(v) as T[]) : Array.isArray(v) ? (v as T[]) : [])

/** Groups flat catalog rows into tables, in first-seen order. */
/** SQL Server takes no MERGE without a semicolon at its end, which was cut off with the others. */
export const mergeEnds = (sql: string): string => (/\bmerge\b/i.test(sql) ? `${sql}\n;` : sql)
/** Adds a column to the primary key. */
export function keyed(t: TableInfo, column: string, down: boolean, name?: string): void {
  const key = (t.primaryKey ??= { ...(name ? { name } : {}), columns: [] })
  key.columns.push(column)
  if (down) (key.desc ??= []).push(column)
}
export class TableSet {
  private readonly map = new Map<string, TableInfo>()
  constructor(private readonly schema?: string) {}
  get(name: string, kind: TableInfo['kind'] = 'table'): TableInfo {
    let t = this.map.get(name)
    if (!t)
      this.map.set(name, (t = { ...(this.schema ? { schema: this.schema } : {}), name, kind, columns: [], indexes: [], foreignKeys: [] }))
    return t
  }
  find(name: string): TableInfo | undefined {
    return this.map.get(name)
  }
  index(table: string, name: string, column: string, unique: boolean, type?: string, constraint?: string): void {
    const t = this.map.get(table)
    if (!t) return
    let i = t.indexes.find((x) => x.name === name)
    if (!i) t.indexes.push((i = { name, columns: [], unique, ...(type ? { type } : {}), ...(constraint ? { constraint } : {}) }))
    i.columns.push(column)
  }
  foreignKey(
    table: string,
    name: string,
    f: { column: string; refSchema?: string; refTable: string; refColumn: string; onDelete?: string; onUpdate?: string }
  ): void {
    const t = this.map.get(table)
    if (!t) return
    let k = t.foreignKeys.find((x) => x.name === name)
    if (!k)
      t.foreignKeys.push(
        (k = {
          name,
          columns: [],
          refTable: f.refTable,
          refColumns: [],
          ...(f.refSchema ? { refSchema: f.refSchema } : {}),
          ...(f.onDelete ? { onDelete: f.onDelete } : {}),
          ...(f.onUpdate ? { onUpdate: f.onUpdate } : {})
        })
      )
    k.columns.push(f.column)
    k.refColumns.push(f.refColumn)
  }
  all(): TableInfo[] {
    return [...this.map.values()]
  }
}

/** Builds a plan tree from rows that name their parent. */
export function planTree<T>(rows: T[], id: (r: T) => unknown, parent: (r: T) => unknown, node: (r: T) => PlanNode): PlanNode[] {
  const nodes = new Map(rows.map((r) => [String(id(r)), node(r)]))
  const roots: PlanNode[] = []
  for (const r of rows) {
    const n = nodes.get(String(id(r)))!,
      p = nodes.get(String(parent(r)))
    if (p && p !== n) p.children.push(n)
    else roots.push(n)
  }
  return roots
}
/** Plan text whose indentation is its structure. */
export function planFromText(text: string): PlanNode[] {
  const roots: PlanNode[] = [],
    stack: { depth: number; node: PlanNode }[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const depth = /^[\s│├└─•|+\\`'-]*(?:->)?\s*/.exec(line)![0].length
    const node: PlanNode = { label: line.slice(depth).trim() || line.trim(), children: [] }
    while (stack.length && stack.at(-1)!.depth >= depth) stack.pop()
    ;(stack.at(-1)?.node.children ?? roots).push(node)
    stack.push({ depth, node })
  }
  return roots
}
export function planFromJson(label: string, value: unknown): PlanNode {
  if (value === null || typeof value !== 'object') return { label, detail: String(value), children: [] }
  const simple: string[] = [],
    children: PlanNode[] = []
  for (const [k, v] of Object.entries(value)) {
    if (v !== null && typeof v === 'object')
      children.push(
        ...(Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object')
          ? [{ label: k, detail: v.join(', '), children: [] }]
          : Array.isArray(v)
            ? v.map((x, i) => planFromJson(`${k}[${i}]`, x))
            : [planFromJson(k, v)])
      )
    else simple.push(`${k}=${v}`)
  }
  return { label, ...(simple.length ? { detail: simple.join(', ') } : {}), children }
}
export const pad = (n: number, w = 2) => String(n).padStart(w, '0')
export function utcText(d: Date, digits = 3): string {
  const base = `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  const ms = d.getUTCMilliseconds()
  return digits && ms ? `${base}.${pad(ms, 3)}` : base
}
export const kindFromJs = (v: unknown): ValueKind =>
  typeof v === 'number' || typeof v === 'bigint'
    ? 'number'
    : typeof v === 'boolean'
      ? 'bool'
      : v instanceof Uint8Array
        ? 'binary'
        : v instanceof Date
          ? 'date'
          : v && typeof v === 'object'
            ? 'json'
            : 'text'

/** A built-in type with its length, from a row of SQL Server's catalog. */
export function sized(r: Record<string, any>): string {
  const ty = String(r['ty']),
    len = Number(r['len'])
  return /^(decimal|numeric)$/.test(ty)
    ? `${ty}(${r['pr']},${r['sc']})`
    : /^n(var)?char$/.test(ty)
      ? `${ty}(${len < 0 ? 'max' : len / 2})`
      : /^((var)?char|(var)?binary)$/.test(ty)
        ? `${ty}(${len < 0 ? 'max' : len})`
        : /^(datetime2|datetimeoffset|time)$/.test(ty) && r['sc'] !== 7
          ? `${ty}(${r['sc']})`
          : ty
}
/** A type made with CREATE TYPE … FROM, by its name as SQL spells it. */
export async function aliasType(
  c: Connection,
  name: string
): Promise<
  | {
      base: string
      nullable: boolean
      collation: string | null
      schema: string
      /** Whether the type of that name is this one, as a condition. */ same: string
    }
  | undefined
> {
  const r = (
    await query(
      c,
      'SELECT TYPE_NAME(system_type_id) AS ty, max_length AS len, precision AS pr, scale AS sc, is_nullable AS n, collation_name AS co, SCHEMA_NAME(schema_id) AS s FROM sys.types WHERE user_type_id = TYPE_ID(@p1) AND is_user_defined = 1 AND is_table_type = 0 AND is_assembly_type = 0',
      [name]
    )
  )[0]
  return (
    r && {
      base: sized(r),
      nullable: !!r['n'],
      collation: r['co'] as string | null,
      schema: r['s'] as string,
      same: `TYPE_NAME(system_type_id) = '${r['ty']}' AND max_length = ${r['len']} AND precision = ${r['pr']} AND scale = ${r['sc']}`
    }
  )
}
