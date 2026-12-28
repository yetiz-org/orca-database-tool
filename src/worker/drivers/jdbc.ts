import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { JDBC_PRESETS } from '../../shared/jdbc-presets.ts'
import { literal, quoteId } from '../../shared/dialects.ts'
import { endsEarly, holds } from '../../shared/split.ts'
import type { Cell, Column, DbKind, ObjInfo, Unread } from '../../shared/types.ts'
import BRIDGE from '../jdbc/Bridge.java'
import { Line } from '../line.ts'
import {
  DbError,
  FORCED,
  type ConnectConfig,
  type Connection,
  type Driver,
  type RunInfo,
  type RunOptions,
  type Sink,
  TableSet,
  JDBC_HOST,
  insist,
  mergeEnds,
  twice,
  UNKNOWN,
  exactNumber,
  quoted,
  partly,
  commitLevels,
  oracleText,
  tryQuery
} from './base.ts'
import { oracleIndexes, postgresIndexes, sqlserverIndexes } from './indexes.ts'

/** What can be fetched again. */
export function cacheDir(): string {
  const base =
    process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Caches')
      : process.platform === 'win32'
        ? (process.env['LOCALAPPDATA'] ?? homedir())
        : (process.env['XDG_CACHE_HOME'] ?? join(homedir(), '.cache'))
  return join(base, 'orca-database-tool')
}
export const jarPath = (p: string) => join(cacheDir(), 'jdbc', p.split('/').at(-1)!)
export const missingJars = (preset: string) =>
  (JDBC_PRESETS.find((x) => x.id === preset)?.jars ?? []).filter((j) => !existsSync(jarPath(j.path))).map((j) => j.path)

/** Fetches a preset's driver files. Called only after the person pressed Download. */
export async function downloadJars(preset: string, onProgress: (s: string) => void): Promise<void> {
  const p = JDBC_PRESETS.find((x) => x.id === preset)
  if (!p) throw new DbError(`Unknown driver ${preset}`)
  await mkdir(join(cacheDir(), 'jdbc'), { recursive: true })
  for (const j of p.jars) {
    if (existsSync(jarPath(j.path))) continue
    onProgress(j.path.split('/').at(-1)!)
    const r = await fetch(`https://repo1.maven.org/maven2/${j.path}`)
    if (!r.ok) throw new DbError(`Maven Central answered ${r.status} for ${j.path}`)
    const data = Buffer.from(await r.arrayBuffer())
    if (createHash('sha1').update(data).digest('hex') !== j.sha1)
      throw new DbError(`The downloaded file does not match its checksum: ${j.path}`)
    await writeFile(jarPath(j.path) + '.part', data)
    await rename(jarPath(j.path) + '.part', jarPath(j.path))
  }
}

const versions = new Map<string, Promise<number>>()
/** The feature release of a Java, such as 21. */
function versionOf(java: string): Promise<number> {
  let v = versions.get(java)
  if (!v) {
    v = new Promise((ok, fail) =>
      execFile(java, ['-version'], { windowsHide: true, timeout: 20000 }, (e, _out, err) => {
        const n = /version "(?:1\.)?(\d+)/.exec(err)?.[1]
        if (n) return ok(Number(n))
        versions.delete(java)
        fail(
          new DbError(
            e && (e as NodeJS.ErrnoException).code !== 'ENOENT'
              ? `Java: ${e.message}`
              : 'Java was not found. Install JDK 11 or newer, or set its path in the data source'
          )
        )
      })
    )
    versions.set(java, v)
  }
  return v
}
const b64 = (s: string | null | undefined) => (s === null || s === undefined ? '-' : Buffer.from(s, 'utf8').toString('base64'))
/** java.sql.Types to value kinds. */
const kindOf = (t: number): Column['kind'] =>
  [-7, 16].includes(t)
    ? 'bool'
    : [-6, 5, 4, -5, 6, 7, 8, 2, 3].includes(t)
      ? 'number'
      : [91, 92, 93, 2013, 2014, /* Oracle */ -101, -102, /* SQL Server */ -155].includes(t)
        ? 'date'
        : [-2, -3, -4, 2004].includes(t)
          ? 'binary'
          : 'text'

/** The type alone: a column that numbers itself is an `int identity` to one driver and a `serial` to another. */
const bare = (kind: DbKind, type: string): string =>
  kind === 'jdbcms'
    ? type.replace(/(\(\))? identity$/i, '')
    : kind === 'jdbcpg'
      ? ({ smallserial: 'int2', serial: 'int4', bigserial: 'int8' }[type] ?? type)
      : type

class JdbcConnection implements Connection {
  version = ''
  open = true
  private stderr = ''
  private waiting: ((m: any) => void) | undefined
  private queue: any[] = []
  private asked = 0
  private answered = 0
  constructor(
    private readonly child: ChildProcess,
    url: string,
    readonly kind: DbKind
  ) {
    // Java has the line, so this counts what goes through here.
    const line = Line.here,
      [, , host, port] = JDBC_HOST.exec(url) ?? []
    line?.also(() => this.lose('The connection is closed'))
    if (host && line && !/^(localhost|127\.|\[::1])/.test(host)) {
      const c = this,
        ended = line.watch({
          remoteAddress: host.replace(/^\[|\]$/g, ''),
          remotePort: Number(port),
          get bytesWritten() {
            return c.asked
          },
          get bytesRead() {
            return c.answered
          },
          aside: true,
          destroy: (e) => c.lose(e.message)
        })
      child.once('exit', ended)
    }
    createInterface({ input: child.stdout! }).on('line', (l) => {
      this.answered++
      let m: any
      try {
        m = JSON.parse(l)
      } catch {
        return
      }
      if (m.unstoppable) {
        gone(FORCED, 'FORCED')
        child.kill()
        return
      }
      const w = this.waiting
      if (w) {
        this.waiting = undefined
        w(m)
      } else this.queue.push(m)
    })
    child.stderr!.on('data', (d) => {
      this.stderr = (this.stderr + d).slice(-4000)
    })
    const gone = (why: string, code?: string) => {
      if (!this.open) return
      this.open = false
      const m = { error: { message: why, code, ours: true } }
      const w = this.waiting
      this.waiting = undefined
      w ? w(m) : this.queue.push(m)
    }
    this.lose = (why) => {
      gone(why)
      child.kill()
    }
    child.on('error', (e: any) =>
      gone(
        e.code === 'ENOENT'
          ? 'Java was not found. Install a JDK, version 11 or newer, or set the path to java in this data source.'
          : e.message
      )
    )
    // The bridge is a source file, and only a JDK can run one.
    child.on('exit', (code) =>
      gone(
        /jdk\.compiler/.test(this.stderr)
          ? 'This Java can only run finished programs. Install a JDK, version 11 or newer, instead of a JRE.'
          : `The Java process ended (${code}).${this.stderr ? `\n${this.stderr.trim()}` : ''}`
      )
    )
    child.stdin!.on('error', () => {})
  }
  private next(): Promise<any> {
    const m = this.queue.shift()
    return m
      ? Promise.resolve(m)
      : !this.open
        ? Promise.resolve({ error: { message: 'The connection is closed', ours: true } })
        : new Promise((ok) => {
            this.waiting = ok
          })
  }
  private write(op: string, ...f: (string | null | undefined)[]): void {
    this.asked++
    this.child.stdin!.write([op, ...f.map(b64)].join(' ') + '\n')
  }
  /** `whole`: it has to come to its end, whoever wants its rows. */
  async call(
    op: string,
    f: (string | null | undefined)[],
    sink: Sink = { columns() {}, rows: () => true },
    whole = false
  ): Promise<any> {
    this.write(op, ...f)
    let columns: Column[] = [],
      full = false,
      failed: unknown
    for (;;) {
      const m = await this.next()
      if (m.gone) {
        // Not by closing it, which could save what is open.
        this.open = false
        this.child.kill()
      }
      if (m.done) {
        if (failed) throw failed
        return m.done
      }
      if (m.error)
        throw new DbError(m.error.message, {
          code: m.error.code ?? '',
          lost: UNKNOWN.test(m.error.code),
          ...(m.error.ours || /From another machine only/.test(m.error.message) ? {} : quoted(m.error))
        })
      try {
        if (m.cols) {
          columns = (m.cols as [string, string, number][]).map(([name, type, t]) => ({ name, type, kind: kindOf(t) }))
          sink.columns(columns)
          full = false
          continue
        }
        full ||= !(await sink.rows(
          (m.rows as Cell[][]).map((r) => r.map((v, i) => (typeof v === 'string' && columns[i]!.kind === 'number' ? exactNumber(v) : v)))
        ))
        this.write(full && !whole ? 'STOP' : 'NEXT')
      } catch (e) {
        failed = e
        if (m.rows) this.write('STOP')
      }
    }
  }
  /** It was asked to stop. */ private stopped = false
  private count = 0
  /** What runs now can be stopped. */ private busy = false
  /** SQL Server: whether a transaction is open, as nothing in a text says how a batch ended that failed. */ private tx = false
  private implicit = false
  /** Whether an error after a stop says that the server took back what it had done. Oracle is told to commit only when that went well; of others, only these two codes say so, and nobody knows of the rest whether it had just finished. */
  private undone(sql: string, code = ''): boolean {
    return this.kind === 'jdbcora' ? holds(sql, this.kind) : /^(57014|70100)$/.test(code) && !partly(sql)
  }
  async run(sql: string, sink: Sink, o: RunOptions = {}): Promise<RunInfo> {
    this.stopped = false
    this.busy = true
    this.count++
    // SQL Server takes the most rows of an answer for the most that may be written, too.
    const read = endsEarly(sql, this.kind),
      // Below zero it is committed apart from it.
      max = read ? (o.maxRows && Number.isFinite(o.maxRows) ? o.maxRows : 0) : this.kind === 'jdbcora' ? -1 : 0
    let failed = true
    const r = await this.call(
      'RUN',
      [
        this.kind === 'jdbcora' ? oracleText(sql) : this.kind === 'jdbcms' ? mergeEnds(sql.replace(/;\s*$/, '')) : sql.replace(/;\s*$/, ''),
        String(max),
        ...(o.params ?? []).flatMap((p) => [
          p.kind ?? (typeof p.value === 'number' ? 'number' : typeof p.value === 'boolean' ? 'bool' : 'text'),
          // Oracle keeps yes and no as numbers.
          p.value === null ? null : String(p.kind === 'number' && typeof p.value === 'boolean' ? Number(p.value) : p.value)
        ])
      ],
      sink,
      !read
    )
      .then((x) => {
        failed = false
        return x
      })
      .catch((e: DbError) => {
        // It was not begun then.
        const never = e.message === 'Cancelled' && e.code === '57014'
        if (this.stopped && !read && !never && !this.undone(sql, e.code)) e.lost = true
        throw e
      })
      .finally(async () => {
        this.busy = false
        this.implicit ||= /implicit_transactions|ansi_defaults/i.test(sql)
        if (failed || this.implicit || !holds(sql, this.kind) || /tran/i.test(sql)) await this.look()
      })
    return { ...(r.affected !== undefined ? { affected: r.affected } : {}), ...(r.messages?.length ? { messages: r.messages } : {}) }
  }
  async meta(what: string, schema?: string | null, table?: string): Promise<Record<string, any>[]> {
    const out: Record<string, any>[] = []
    let names: string[] = []
    const done = await this.call('META', [what, schema ?? null, table ?? null], {
      columns: (c) => {
        names = c.map((x) => x.name.toUpperCase())
      },
      rows: (r) => {
        for (const x of r) out.push(Object.fromEntries(x.map((v, i) => [names[i]!, v])))
        return true
      }
    })
    if (done.value !== undefined) return [{ VALUE: done.value }]
    // Some take the name for a pattern where it is none, as Oracle's, or cannot be told that a sign in it is none, as Derby's.
    const of = { fk: 'FKTABLE', procedures: 'PROCEDURE', functions: 'FUNCTION' }[what] ?? 'TABLE'
    return out.filter(
      (r) =>
        (!schema || (r[`${of}_SCHEM`] ?? schema) === schema || r[`${of}_CAT`] === schema) &&
        (table === undefined || (r[`${of}_NAME`] ?? table) === table)
    )
  }
  /** Asks the server. Where it does not say, what was known before stays. */
  private async look(): Promise<void> {
    if (this.open && this.kind === 'jdbcms')
      await this.call('RUN', ['SELECT @@TRANCOUNT', '0'], {
        columns() {},
        rows: (r) => {
          // With SHOWPLAN on it is a plan that comes back.
          const n = r[0]?.[0]
          if (/^\d+$/.test(String(n))) this.tx = Number(n) > 0
          return true
        }
      }).catch(() => {})
  }
  inTx(): boolean | undefined {
    return this.kind === 'jdbcms' ? this.open && this.tx : undefined
  }
  async cancel(): Promise<void> {
    if (!this.busy) return
    this.stopped = true
    this.write('CANCEL')
    const mine = this.count
    // Drivers forget one that comes just before the statement is sent. With Oracle it could meet the next one.
    if (this.kind !== 'jdbcora')
      insist(
        async () => this.write('CANCEL'),
        () => this.open && this.busy && this.count === mine
      )
  }
  private lose: (why: string) => void = () => {}
  async close(): Promise<void> {
    if (!this.open) return
    this.write('CLOSE')
    this.open = false
    // Some databases write to their files only now.
    await new Promise<void>((ok) => {
      const t = setTimeout(() => this.child.kill(), 1500)
      this.child.once('exit', () => {
        clearTimeout(t)
        ok()
      })
    })
  }
  async begin(isolation?: string): Promise<void> {
    await this.call('BEGIN', [isolation ?? null])
    this.tx = true
  }
  async commit(): Promise<void> {
    try {
      if (this.kind === 'jdbcms') await this.call('RUN', [commitLevels(1), '0'])
      await this.call('COMMIT', [])
    } finally {
      await this.look()
    }
  }
  async rollback(): Promise<void> {
    try {
      await this.call('ROLLBACK', [])
    } finally {
      await this.look()
    }
  }
  async use(schema: string): Promise<void> {
    await this.call('SCHEMA', [schema])
  }
}

/** Each version has its own, as an older one may still run beside it, and it is there whole or not at all. */
async function bridge(): Promise<string> {
  const dir = join(cacheDir(), 'jdbc', `bridge-${createHash('sha256').update(BRIDGE).digest('hex').slice(0, 16)}`),
    file = join(dir, 'Bridge.java')
  if ((await readFile(file, 'utf8').catch(() => '')) === BRIDGE) return file
  await mkdir(dir, { recursive: true })
  const part = `${file}.${randomUUID()}`
  await writeFile(part, BRIDGE)
  await rename(part, file)
  return file
}
/** Where the catalog is known, it says more about an index than the driver. */
/** What a driver says that has no word for keys or indexes, as its database has none, or as it cannot tell. */
export const noSuch = (e: { code?: string; message: string }): boolean =>
  /^(0A000|HYC00|IM001)$/.test(e.code ?? '') || /^((this )?(method|function|operation|feature) (is )?)?(not (yet )?(supported|implemented)|unsupported)[.!]?$/i.test(e.message.trim())
const CATALOG: Partial<Record<DbKind, (c: Connection, set: TableSet, schema: string, table?: string) => Promise<void>>> = {
  jdbcms: sqlserverIndexes,
  jdbcpg: postgresIndexes,
  jdbcora: oracleIndexes
}
export const jdbc: Driver = {
  params: 'question',
  async connect(cfg: ConnectConfig) {
    const j = cfg.source.jdbc
    if (!j?.url) throw new DbError('Enter a JDBC URL')
    const preset = JDBC_PRESETS.find((x) => x.id === j.preset)
    const own = (j.jars ?? '')
      .split(/[\n;]/)
      .map((s) => s.trim().replace(/^~(?=[/\\])/, homedir()))
      .filter(Boolean)
    for (const f of own) if (!existsSync(f)) throw new DbError(`Driver file not found: ${f}`)
    if (!own.length && missingJars(j.preset ?? '').length) throw new DbError('Download the driver files first', { code: 'JARS_MISSING' })
    const jars = own.length ? own : (preset?.jars ?? []).map((x) => jarPath(x.path))
    if (!jars.length) throw new DbError('Add the path of the JDBC driver file (.jar)')
    const source = await bridge()
    const java = j.java || (process.env['JAVA_HOME'] ? join(process.env['JAVA_HOME'], 'bin', 'java') : 'java')
    const version = cfg.away ? await versionOf(java) : 0
    if (version > 23)
      throw new DbError(
        `Java ${version} cannot keep a JDBC driver on the way over another machine. Choose Java 11 to 23 in the data source settings, or connect from this computer always`
      )
    // It took a while to get here.
    if (Line.here?.ended) throw new DbError('The connection is closed')
    const child = spawn(
      java,
      [
        ...(version ? [`-Dodbt.port=${cfg.port}`, ...(version > 11 ? ['-Djava.security.manager=allow'] : [])] : []),
        '-Dfile.encoding=UTF-8',
        '-Dderby.stream.error.field=java.lang.System.err',
        '--class-path',
        jars.join(delimiter),
        source
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: join(cacheDir(), 'jdbc') }
    )
    const c = new JdbcConnection(child, j.url, cfg.source.kind)
    try {
      const r = await c.call('OPEN', [
        j.url,
        j.driverClass || preset?.driverClass || '',
        cfg.user ?? null,
        cfg.password ?? null,
        cfg.source.readOnly ? '1' : '0',
        ...Object.entries(cfg.options).flat()
      ])
      c.version = r.product
      return c
    } catch (e) {
      child.kill()
      throw e
    }
  },
  async schemas(c) {
    const j = c as JdbcConnection,
      now = (await j.meta('current'))[0]?.['VALUE']
    return (await j.meta('schemas')).map((r) => ({
      name: String(r['TABLE_SCHEM'] ?? r['TABLE_CAT']),
      current: (r['TABLE_SCHEM'] ?? r['TABLE_CAT']) === now
    }))
  },
  async objects(c, schema) {
    const j = c as JdbcConnection,
      out: ObjInfo[] = []
    for (const r of await j.meta('tables', schema)) {
      const t = String(r['TABLE_TYPE'] ?? 'TABLE').toUpperCase()
      if (/INDEX|SEQUENCE/.test(t)) {
        if (/SEQUENCE/.test(t)) out.push({ name: r['TABLE_NAME'], kind: 'sequence' })
        continue
      }
      out.push({
        name: r['TABLE_NAME'],
        kind: /MATERIALIZED/.test(t) ? 'matview' : /VIEW/.test(t) ? 'view' : /SYNONYM|ALIAS/.test(t) ? 'synonym' : 'table',
        ...(r['REMARKS'] ? { comment: r['REMARKS'] } : {})
      })
    }
    // Many drivers do not answer these two.
    const seen = new Set<string>()
    for (const [what, col, kind] of [
      ['procedures', 'PROCEDURE_NAME', 'procedure'],
      ['functions', 'FUNCTION_NAME', 'function']
    ] as const)
      for (const r of await j.meta(what, schema).catch(() => []))
        if (!seen.has(r[col])) {
          seen.add(r[col])
          out.push({ name: r[col], kind })
        }
    return out
  },
  async describe(c, schema, table) {
    const j = c as JdbcConnection,
      set = new TableSet(schema),
      str = (v: unknown) => (v === null || v === undefined ? '' : String(v))
    for (const r of await j.meta('tables', schema, table))
      if (!/INDEX|SEQUENCE/.test(str(r['TABLE_TYPE']).toUpperCase())) {
        const t = set.get(r['TABLE_NAME'], /VIEW/.test(str(r['TABLE_TYPE']).toUpperCase()) ? 'view' : 'table')
        if (r['REMARKS']) t.comment = r['REMARKS']
      }
    for (const r of await j.meta('columns', schema, table)) {
      const type = bare(j.kind, str(r['TYPE_NAME'])),
        size = r['COLUMN_SIZE'],
        digits = r['DECIMAL_DIGITS']
      const sized = /\(/.test(type)
        ? type
        : j.kind === 'jdbcpg' && /^(var)?bit$/.test(type) && size
          ? `${type}(${size})`
          : j.kind === 'jdbcms' && /^(n?varchar|varbinary)$/i.test(type) && size > 8000
          ? `${type}(max)`
          : /CHAR|^VARBINARY|^BINARY$|^RAW$/i.test(type) && !/LARGE|LONG/i.test(type) && size && size < 1e7
            ? /^CHARACTER VARYING$/i.test(type)
              ? `VARCHAR(${size})`
              : / FOR BIT DATA/i.test(type)
                ? type.replace('()', `(${size})`)
                : `${type}(${size})`
            : /^(DECIMAL|NUMERIC)$/i.test(type) && size
              ? `${type}(${size},${digits ?? 0})`
              : type
      set
        .find(r['TABLE_NAME'])
        ?.columns.push({
          name: r['COLUMN_NAME'],
          type: sized,
          nullable: Number(r['NULLABLE']) !== 0,
          default: r['IS_AUTOINCREMENT'] === 'YES' ? null : (r['COLUMN_DEF'] ?? null),
          ...(r['REMARKS'] ? { comment: r['REMARKS'] } : {}),
          ...(r['IS_AUTOINCREMENT'] === 'YES' ? { auto: true } : {}),
          // What SQL Server calls a timestamp is a number it gives each row by itself.
          ...((r['IS_GENERATEDCOLUMN'] === 'YES' && r['IS_AUTOINCREMENT'] !== 'YES') || (j.kind === 'jdbcms' && type === 'timestamp')
            ? { generated: true }
            : {})
        })
    }
    // Its driver says that a column is worked out, but not how.
    if (j.kind === 'jdbcms' && set.all().some((t) => t.columns.some((c) => c.generated && c.type !== 'timestamp')))
      for (const r of await tryQuery(
        c,
        `SELECT OBJECT_NAME(object_id) AS t, name AS n, definition AS d FROM sys.computed_columns WHERE OBJECT_SCHEMA_NAME(object_id) = ${literal('sqlserver', schema)}${table === undefined ? '' : ` AND OBJECT_NAME(object_id) = ${literal('sqlserver', table)}`}`
      )) {
        const x = set.find(r['t'])?.columns.find((y) => y.name === r['n'])
        if (x) x.default = r['d']
      }
    // Whatever takes a number from a sequence numbers itself to the driver. Only one that has the sequence for itself does.
    if (j.kind === 'jdbcpg' && set.all().some((t) => t.columns.some((c) => c.auto)))
      for (const r of await tryQuery(
        c,
        `SELECT t.relname AS t, a.attname AS n, pg_get_expr(d.adbin, d.adrelid) AS d, quote_ident(m.nspname) || '.' || quote_ident(s.relname) AS s, pg_get_serial_sequence(quote_ident(n.nspname) || '.' || quote_ident(t.relname), a.attname) AS o FROM pg_catalog.pg_attrdef d JOIN pg_catalog.pg_depend p ON p.classid = 'pg_catalog.pg_attrdef'::regclass AND p.objid = d.oid AND p.refclassid = 'pg_catalog.pg_class'::regclass JOIN pg_catalog.pg_class s ON s.oid = p.refobjid AND s.relkind = 'S' JOIN pg_catalog.pg_namespace m ON m.oid = s.relnamespace JOIN pg_catalog.pg_class t ON t.oid = d.adrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum WHERE n.nspname = ${literal('postgres', schema)}${table === undefined ? '' : ` AND t.relname = ${literal('postgres', table)}`}`
      )) {
        const x = set.find(r['t'])?.columns.find((y) => y.name === r['n'])
        if (!x || (r['s'] === r['o'] && /^nextval\('(?:[^']|'')+'::regclass\)$/.test(r['d']))) continue
        delete x.auto
        x.default = r['d']
      }
    const RULE: Record<string, string> = { 0: 'CASCADE', 1: 'RESTRICT', 2: 'SET NULL', 3: 'NO ACTION', 4: 'SET DEFAULT' }
    // Not every one behind such a URL has the same catalog, as Sybase, and not every account may read it.
    const ask = CATALOG[j.kind],
      known =
        ask &&
        (await twice(
          () => ask(c, set, schema, table),
          () => c.open
        ).then(
          () => true,
          () => false
        ))
    // Where the catalog is the one we know, its driver leaves out what makes an index another one, such as a condition.
    const vague = known === false && /^(Microsoft SQL Server|PostgreSQL|Oracle)\b/i.test(j.version)
    for (const t of set.all()) {
      if (t.kind !== 'table') continue
      const unknown = new Set<Unread>()
      let spare = !vague
      if (vague) {
        t.indexes = []
        unknown.add('indexes')
        if (j.kind === 'jdbcms') unknown.add('direction')
      }
      const read = async (what: Unread, q: string) =>
        (await j.meta(q, schema, t.name).catch((e) => {
          unknown.add(what)
          if (!noSuch(e)) spare = false
        })) ?? []
      const pk = t.primaryKey
        ? []
        : (await read('primary key', 'pk')).sort((a, b) => a['KEY_SEQ'] - b['KEY_SEQ'])
      if (pk.length) t.primaryKey = { name: pk[0]!['PK_NAME'] ?? '', columns: pk.map((r) => r['COLUMN_NAME']) }
      for (const r of await read('foreign keys', 'fk'))
        set.foreignKey(t.name, r['FK_NAME'] ?? '', {
          column: r['FKCOLUMN_NAME'],
          refSchema: r['PKTABLE_SCHEM'] ?? r['PKTABLE_CAT'] ?? '',
          refTable: r['PKTABLE_NAME'],
          refColumn: r['PKCOLUMN_NAME'],
          onDelete: RULE[r['DELETE_RULE']] ?? '',
          onUpdate: RULE[r['UPDATE_RULE']] ?? ''
        })
      const tell = () => {
        if (unknown.size) Object.assign(t, { unknown: [...unknown], ...(spare ? { spare } : {}) })
      }
      if (known || vague) {
        tell()
        continue
      }
      const down = new Set<string>(),
        id = (index: string, column: string) => `${index}\0${column}`
      for (const r of await read('indexes', 'index'))
        if (r['INDEX_NAME'] && r['COLUMN_NAME']) {
          set.index(t.name, r['INDEX_NAME'], r['COLUMN_NAME'], !r['NON_UNIQUE'])
          if (r['ASC_OR_DESC'] === 'D') down.add(id(r['INDEX_NAME'], r['COLUMN_NAME']))
        }
      for (const i of t.indexes)
        if (i.columns.some((x) => down.has(id(i.name, x))))
          i.body = `(${i.columns.map((x) => quoteId(j.kind, x) + (down.has(id(i.name, x)) ? ' DESC' : '')).join(', ')})`
      tell()
      // Indexes the database made for its own constraints.
      t.indexes = t.indexes.filter(
        (i) =>
          i.columns.join('\0') !== (t.primaryKey?.columns.join('\0') ?? '') &&
          !t.foreignKeys.some((f) => f.columns.join('\0') === i.columns.join('\0') && !i.unique)
      )
    }
    return set.all()
  }
}
