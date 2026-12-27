import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { JDBC_PRESETS } from '../../shared/jdbc-presets.ts'
import type { Cell, Column, ObjInfo } from '../../shared/types.ts'
import BRIDGE from '../jdbc/Bridge.java'
import {
  DbError,
  type ConnectConfig,
  type Connection,
  type Driver,
  type RunInfo,
  type RunOptions,
  type Sink,
  TableSet,
  exactNumber,
  quoted
} from './base.ts'

function cacheDir(): string {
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
      : [91, 92, 93, 2013, 2014].includes(t)
        ? 'date'
        : [-2, -3, -4, 2004].includes(t)
          ? 'binary'
          : 'text'

class JdbcConnection implements Connection {
  version = ''
  open = true
  private stderr = ''
  private waiting: ((m: any) => void) | undefined
  private queue: any[] = []
  constructor(private readonly child: ChildProcess) {
    createInterface({ input: child.stdout! }).on('line', (l) => {
      let m: any
      try {
        m = JSON.parse(l)
      } catch {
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
    const gone = (why: string) => {
      if (!this.open) return
      this.open = false
      const m = { error: { message: why } }
      const w = this.waiting
      this.waiting = undefined
      w ? w(m) : this.queue.push(m)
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
        ? Promise.resolve({ error: { message: 'The connection is closed' } })
        : new Promise((ok) => {
            this.waiting = ok
          })
  }
  private write(op: string, ...f: (string | null | undefined)[]): void {
    this.child.stdin!.write([op, ...f.map(b64)].join(' ') + '\n')
  }
  async call(op: string, f: (string | null | undefined)[], sink: Sink = { columns() {}, rows: () => true }): Promise<any> {
    this.write(op, ...f)
    let columns: Column[] = [],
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
          ...(/From another machine only/.test(m.error.message) ? {} : quoted(m.error))
        })
      try {
        if (m.cols) {
          columns = (m.cols as [string, string, number][]).map(([name, type, t]) => ({ name, type, kind: kindOf(t) }))
          sink.columns(columns)
          continue
        }
        const more = await sink.rows(
          (m.rows as Cell[][]).map((r) => r.map((v, i) => (typeof v === 'string' && columns[i]!.kind === 'number' ? exactNumber(v) : v)))
        )
        this.write(more ? 'NEXT' : 'STOP')
      } catch (e) {
        failed = e
        if (m.rows) this.write('STOP')
      }
    }
  }
  async run(sql: string, sink: Sink, o: RunOptions = {}): Promise<RunInfo> {
    const max = o.maxRows && Number.isFinite(o.maxRows) ? o.maxRows : 0
    const r = await this.call(
      'RUN',
      [
        sql.replace(/;\s*$/, ''),
        String(max),
        ...(o.params ?? []).flatMap((p) => [
          p.kind ?? (typeof p.value === 'number' ? 'number' : typeof p.value === 'boolean' ? 'bool' : 'text'),
          p.value === null ? null : String(p.value)
        ])
      ],
      sink
    )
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
    return done.value !== undefined ? [{ VALUE: done.value }] : out
  }
  async cancel(): Promise<void> {
    this.write('CANCEL')
  }
  async close(): Promise<void> {
    if (!this.open) return
    this.write('CLOSE')
    this.open = false
    setTimeout(() => this.child.kill(), 1500).unref?.()
  }
  async begin(isolation?: string): Promise<void> {
    await this.call('BEGIN', [isolation ?? null])
  }
  async commit(): Promise<void> {
    await this.call('COMMIT', [])
  }
  async rollback(): Promise<void> {
    await this.call('ROLLBACK', [])
  }
  async use(schema: string): Promise<void> {
    await this.call('SCHEMA', [schema])
  }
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
    const source = join(cacheDir(), 'jdbc', 'Bridge.java')
    await mkdir(join(cacheDir(), 'jdbc'), { recursive: true })
    if ((await readFile(source, 'utf8').catch(() => '')) !== BRIDGE) await writeFile(source, BRIDGE)
    const java = j.java || (process.env['JAVA_HOME'] ? join(process.env['JAVA_HOME'], 'bin', 'java') : 'java')
    const version = cfg.away ? await versionOf(java) : 0
    if (version > 23)
      throw new DbError(
        `Java ${version} cannot keep a JDBC driver on the way over another machine. Choose Java 11 to 23 in the data source settings, or connect from this computer always`
      )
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
    const c = new JdbcConnection(child)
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
      const type = str(r['TYPE_NAME']),
        size = r['COLUMN_SIZE'],
        digits = r['DECIMAL_DIGITS']
      const sized = /\(/.test(type)
        ? type
        : /CHAR|^VARBINARY|^BINARY$/i.test(type) && !/LARGE|LONG/i.test(type) && size && size < 1e7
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
          ...(r['IS_GENERATEDCOLUMN'] === 'YES' && r['IS_AUTOINCREMENT'] !== 'YES' ? { generated: true } : {})
        })
    }
    const RULE: Record<string, string> = { 0: 'CASCADE', 1: 'RESTRICT', 2: 'SET NULL', 3: 'NO ACTION', 4: 'SET DEFAULT' }
    for (const t of set.all()) {
      if (t.kind !== 'table') continue
      const pk = (await j.meta('pk', schema, t.name).catch(() => [])).sort((a, b) => a['KEY_SEQ'] - b['KEY_SEQ'])
      if (pk.length) t.primaryKey = { name: pk[0]!['PK_NAME'] ?? '', columns: pk.map((r) => r['COLUMN_NAME']) }
      for (const r of await j.meta('fk', schema, t.name).catch(() => []))
        set.foreignKey(t.name, r['FK_NAME'] ?? '', {
          column: r['FKCOLUMN_NAME'],
          refSchema: r['PKTABLE_SCHEM'] ?? r['PKTABLE_CAT'] ?? '',
          refTable: r['PKTABLE_NAME'],
          refColumn: r['PKCOLUMN_NAME'],
          onDelete: RULE[r['DELETE_RULE']] ?? '',
          onUpdate: RULE[r['UPDATE_RULE']] ?? ''
        })
      for (const r of await j.meta('index', schema, t.name).catch(() => []))
        if (r['INDEX_NAME'] && r['COLUMN_NAME']) set.index(t.name, r['INDEX_NAME'], r['COLUMN_NAME'], !r['NON_UNIQUE'])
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
