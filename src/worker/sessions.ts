import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { DIALECTS, byNetwork, ping } from '../shared/dialects.ts'
import { classify, splitStatements } from '../shared/split.ts'
import { MASK, type DataSource, type Secrets, type TxMode } from '../shared/types.ts'
import { DbError, type ConnectConfig, type Connection, type Driver, within, theirsOf } from './drivers/base.ts'
import { loadDriver } from './drivers/index.ts'
import { quiet } from './transfer.ts'
import { type Far, type HostKeys, type Leg, type Tunnel, carried, expand, openFar, openTunnel } from './tunnel.ts'

const CONNECT_TIMEOUT = 15000
/** Minutes. */
const IDLE = 10

function fullOptions(source: DataSource, secrets: Secrets): Record<string, string> {
  const own = secrets.options ? (JSON.parse(secrets.options) as Record<string, string>) : {}
  return Object.fromEntries(
    Object.entries(source.options ?? {}).map(([k, v]) => {
      if (v !== MASK) return [k, v]
      if (own[k] === undefined) throw new DbError(`Enter the option ${k} again in the data source settings`)
      return [k, own[k]!]
    })
  )
}

/** The server named in a JDBC URL: every driver has its own way to write it, but nearly all have host:port. */
const JDBC_HOST = /(\/\/|@|:)([A-Za-z0-9_.-]+|\[[0-9A-Fa-f:]+\]):(\d{2,5})(?=[/;?:,&]|$)/

export interface Opened {
  conn: Connection
  driver: Driver
  release: () => void
}

/** Makes one connection from a data source. `exit`: the machine it goes out from, or null for this computer; its own SSH hosts come after that. */
export async function openConnection(
  source: DataSource,
  secrets: Secrets,
  catalog: string | undefined,
  exit: Leg | null,
  tunnels: Tunnels
): Promise<Opened> {
  const d = DIALECTS[source.kind],
    driver = await loadDriver(source.kind)
  let host = source.host || 'localhost',
    port = source.port || d.port || 0,
    release = () => {},
    connect = (c: ConnectConfig) => driver.connect(c),
    refused = (): string | undefined => undefined
  let far: ConnectConfig['far']
  if (exit && source.kind === 'sqlite') {
    const f = await tunnels.far([exit])
    release = f.release
    far = { name: 'orca' in exit ? exit.orca.name : exit.ssh.alias!, lite: () => f.lite() }
  }
  const legs = byNetwork(source.kind) ? [...(exit ? [exit] : []), ...(source.ssh?.enabled ? [{ ssh: source.ssh, secrets }] : [])] : [],
    via = legs.length > 0,
    hint = exit ? '. To connect from this computer instead, set that in the data source settings' : ''
  const inUrl = via && source.kind === 'jdbc' ? JDBC_HOST.exec(source.jdbc?.url ?? '') : undefined
  if (inUrl === null) throw new DbError(`To use an SSH tunnel, write the host and the port in the JDBC URL${hint}`)
  if (inUrl) {
    host = inUrl[2]!.replace(/^\[|\]$/g, '')
    port = Number(inUrl[3])
  }
  if (via && source.options?.['connectString'])
    throw new DbError(`An SSH tunnel cannot be used with the option connectString; fill in host, port and service${hint}`)
  const where = `${host.split(',')[0]!.trim()}:${port}`
  if (via) {
    const t = await tunnels.get(legs, { host: host.split(',')[0]!.trim(), port })
    refused = () => {
      const why = t.refused()
      return why && `The SSH host cannot reach the database at ${where}: ${why}`
    }
    host = '127.0.0.1'
    port = t.port
    const held = [t.release]
    release = () => held.forEach((f) => f())
    connect = (c) =>
      carried(
        {
          port: t.port,
          to: async (h, p) => {
            const next = await tunnels.get(legs, { host: h, port: p })
            held.push(next.release)
            return next.port
          }
        },
        () => driver.connect(c)
      )
  }
  const mode = source.ssl?.mode ?? 'disable'
  const pem = async (p?: string) => (p ? await readFile(expand(p), 'utf8') : undefined)
  try {
    const [ca, cert, key] = await Promise.all([pem(source.ssl?.ca), pem(source.ssl?.cert), pem(source.ssl?.key)])
    const servername = (source.host || 'localhost').split(',')[0]!
    const config: ConnectConfig = {
      source: inUrl
        ? {
            ...source,
            jdbc: { ...source.jdbc!, url: source.jdbc!.url.replace(JDBC_HOST, (_, before: string) => `${before}127.0.0.1:${port}`) }
          }
        : source,
      host,
      port,
      options: fullOptions(source, secrets),
      tunneled: via,
      ...(exit ? { away: true } : {}),
      ...(far ? { far } : {}),
      timeoutMs: CONNECT_TIMEOUT,
      ...(source.user ? { user: source.user } : {}),
      ...(secrets.password ? { password: secrets.password } : {}),
      ...(catalog || source.database ? { database: catalog || source.database! } : {}),
      ...(mode !== 'disable'
        ? {
            tls: {
              rejectUnauthorized: mode === 'verify',
              ...(ca ? { ca } : {}),
              ...(cert ? { cert } : {}),
              ...(key ? { key } : {}),
              ...(/^[\d.]+$|:/.test(servername) ? {} : { servername })
            }
          }
        : {})
    }
    const made = async (c: ConnectConfig): Promise<Opened> => ({ conn: await prepared(source, await connect(c)), driver, release })
    try {
      return await made(config)
    } catch (e: any) {
      if (
        mode !== 'prefer' ||
        !/not support (SSL|secure)|SSL is not|wrong version number|packet length too long|EPROTO|ECONNRESET|socket hang up/i.test(
          `${e.message} ${e.code}`
        )
      )
        throw e
      const { tls: _, ...plain } = config
      return await made(plain)
    }
  } catch (e) {
    const why = refused()
    release()
    throw why ? new DbError(why, { code: 'SSH_REFUSED' }) : e
  }
}

/** One setting of the session, and nothing after it: SQL Server needs no semicolon before the next statement. */
const VALUE = String.raw`(?:'(?:[^'\\]|'')*'|"[^"\\]*"|[-+]?[\w.]+)`,
  SETTING = new RegExp(
    String.raw`^\s*(?:set\s+(?:(?:session|local)\s+)?[\w.]+(?:\s*=\s*|\s+to\s+|\s+)${VALUE}(?:\s*,\s*${VALUE})*|set\s+time\s+zone\s+${VALUE}|set\s+transaction\s+isolation\s+level\s+(?:read\s+(?:un)?committed|repeatable\s+read|serializable|snapshot)|alter\s+session\s+set(?:\s+\w+\s*=\s*${VALUE})+|pragma\s+(?:busy_timeout|cache_size|case_sensitive_like|foreign_keys|mmap_size|temp_store)\s*=\s*${VALUE}|use\s+${VALUE})\s*;?\s*$`,
    'i'
  ),
  /** Those that reach beyond the session, change who asks, or end being read-only. */
  BEYOND = /read_?only|query_only|^\s*set\s+((session|local)\s+)?(global|persist|password|role\b|(session_)?authorization)/i
/** What the settings want to run first. A read-only source may set things for its session, and nothing more. */
async function prepared(source: DataSource, conn: Connection): Promise<Connection> {
  try {
    for (const { text } of splitStatements(source.session?.startup ?? '', source.kind)) {
      if (!SETTING.test(text) || BEYOND.test(text)) guard(source, text)
      await conn.run(text, quiet)
    }
    return conn
  } catch (e: any) {
    await conn.close().catch(() => {})
    throw new DbError(`Startup SQL: ${e.message}`, { code: e.code, theirs: theirsOf(e) })
  }
}
/** One tunnel per data source and target, and one helper per machine for its files, closed when the last connection is. */
export class Tunnels {
  private readonly map = new Map<string, { tunnel: Promise<Tunnel | Far>; users: number }>()
  constructor(private readonly keys: HostKeys) {}
  async get(
    legs: Leg[],
    target: { host: string; port: number }
  ): Promise<{ port: number; release: () => void; refused: () => string | undefined }> {
    const { it, release } = await this.share(legs, target, () => openTunnel(legs, target, this.keys, CONNECT_TIMEOUT))
    return { port: it.port, release, refused: () => it.refused }
  }
  async far(legs: Leg[]): Promise<Pick<Far, 'lite' | 'bench'> & { release: () => void }> {
    const { it, release } = await this.share(legs, 'files', () => openFar(legs, this.keys, CONNECT_TIMEOUT))
    return { lite: () => it.lite(), bench: (b) => it.bench(b), release }
  }
  private async share<T extends Tunnel | Far>(legs: Leg[], what: unknown, make: () => Promise<T>): Promise<{ it: T; release: () => void }> {
    // Other credentials get a tunnel of their own, or testing a wrong password would succeed on an open one.
    const id = createHash('sha256')
      .update(JSON.stringify([what, ...legs.map((l) => ('orca' in l ? l : [l.ssh, l.secrets.sshPassword, l.secrets.sshPassphrase]))]))
      .digest('hex')
    let e = this.map.get(id)
    if (
      e &&
      !(await e.tunnel.then(
        (t) => t.open,
        () => false
      ))
    ) {
      if (this.map.get(id) === e) this.map.delete(id)
      e = this.map.get(id)
    }
    if (!e) this.map.set(id, (e = { tunnel: make(), users: 0 }))
    const entry = e
    entry.users++
    let released = false
    const release = () => {
      if (released) return
      released = true
      if (--entry.users === 0) {
        if (this.map.get(id) === entry) this.map.delete(id)
        entry.tunnel.then(
          (t) => t.close(),
          () => {}
        )
      }
    }
    try {
      return { it: (await entry.tunnel) as T, release }
    } catch (err) {
      release()
      throw err
    }
  }
}

/** A connection with a queue in front, so callers never overlap on it. */
class Session {
  private opened: Opened | undefined
  private opening: Promise<Opened> | undefined
  private tail: Promise<unknown> = Promise.resolve()
  private schema: string | undefined
  private closed = false
  /** Ends what is running now, whether or not the database still answers. */
  private abort: ((e: Error) => void) | undefined
  private stopping = 0
  pending = 0
  lastUsed = Date.now()
  mode: TxMode
  isolation: string | undefined
  inTx = false
  constructor(
    readonly source: DataSource,
    readonly catalog: string | undefined,
    private readonly open: () => Promise<Opened>,
    private readonly changed: () => void,
    /** What it begins with. */ private readonly usual: TxMode
  ) {
    this.mode = usual
  }
  /** Whether nobody chose another way to commit. */
  get asUsual(): boolean {
    return this.mode === this.usual
  }

  get connected(): boolean {
    return !!this.opened?.conn.open
  }
  get connecting(): boolean {
    return !!this.opening
  }
  private async connection(): Promise<Opened> {
    if (this.closed) throw new DbError('This session was closed', { code: 'CLOSED' })
    if (this.opened && !this.opened.conn.open) {
      const lost = this.inTx
      void this.drop(undefined, false)
      // Going on silently would run the rest of a transaction without its beginning. Whether a COMMIT that was typed got there, nobody knows.
      if (lost)
        throw new DbError(
          'The connection was lost, and what was not committed with it. If a commit was running, check the data before doing it again.',
          { code: 'TX_LOST' }
        )
    }
    if (this.opened) return this.opened
    if (!this.opening) {
      // One that is stopped while connecting leaves it to the next. Nobody may see it as neither connecting nor connected.
      this.opening = this.open().then(
        (o) => {
          this.opened = o
          this.opening = undefined
          return o
        },
        (e) => {
          this.opening = undefined
          this.changed()
          throw e
        }
      )
      this.changed()
    }
    const o = await this.opening
    if (this.closed) {
      void this.drop(undefined, false)
      throw new DbError('This session was closed', { code: 'CLOSED' })
    }
    this.changed()
    return o
  }
  private async drop(why = 'This session was closed', running = true): Promise<void> {
    const o = this.opened,
      abort = running ? this.abort : undefined
    this.opened = undefined
    this.inTx = false
    this.schema = undefined
    this.changed()
    if (!o) {
      abort?.(new DbError(why, { code: 'CLOSED' }))
      return
    }
    // Closing the line alone leaves the statement running on the server.
    if (abort) {
      const stopped = within(o.conn.cancel(), 1500)
      abort(new DbError(why, { code: 'CLOSED' }))
      await stopped
    }
    await o.conn
      .close()
      .catch(() => {})
      .finally(o.release)
  }

  /** `turn` is told when the wait for earlier work is over. */
  use<T>(fn: (conn: Connection, driver: Driver) => Promise<T>, schema?: string, turn?: () => void): Promise<T> {
    this.pending++
    const run = this.tail
      .then(
        () =>
          new Promise<T>((ok, fail) => {
            this.abort = fail
            turn?.()
            const go = async () => {
              const { conn, driver } = await this.connection()
              this.lastUsed = Date.now()
              // Stopped while it was still connecting; the connection stays for the next query.
              if (this.abort !== fail) return undefined as T
              if (schema && schema !== this.schema && conn.use) {
                await conn.use(schema)
                this.schema = schema
              }
              return fn(conn, driver)
            }
            go().then(ok, fail)
          })
      )
      .finally(() => {
        this.pending--
        this.lastUsed = Date.now()
        this.abort = undefined
        this.stopping = 0
        this.stayAlive()
      })
    this.tail = run.catch(() => {})
    return run
  }
  private beat: NodeJS.Timeout | undefined
  /** Asks now and then while nothing else does. That is no use of it, so it still ends when it is idle for long. */
  private stayAlive(): void {
    clearTimeout(this.beat)
    const s = this.source.session?.alive,
      sql = ping(this.source.kind)
    if (!s || !sql || !this.connected) return
    this.beat = setTimeout(() => {
      if (this.pending || !this.connected) return
      const at = this.lastUsed
      this.use((c) => c.run(sql, quiet))
        .catch(() => {})
        .finally(() => {
          this.lastUsed = at
        })
    }, s * 1000)
    this.beat.unref?.()
  }
  /** The database's own schema may have been changed by a statement. */
  forgetSchema(): void {
    this.schema = undefined
  }
  /** A second try, some seconds after one that did not help, gives up the connection. */
  async cancel(): Promise<void> {
    if (!this.abort) return
    if (!this.opened) {
      this.abort(new DbError('Cancelled'))
      return
    }
    if (this.stopping && Date.now() - this.stopping > 3000)
      return this.drop('The query did not stop, so its connection was closed; an open transaction was not saved')
    this.stopping ||= Date.now()
    if (this.opened) await within(this.opened.conn.cancel(), 5000)
  }
  /** Opens the transaction a manual session needs before its next statement. */
  async ensureTx(conn: Connection): Promise<void> {
    if (this.mode !== 'manual' || this.inTx || !conn.begin) return
    await conn.begin(this.isolation)
    this.inTx = true
    this.changed()
  }
  finish(how: 'commit' | 'rollback'): Promise<void> {
    return this.use(async (conn) => {
      if (!this.inTx) return
      let open = false
      try {
        await conn[how]!()
      } catch (e) {
        // SQLite keeps a transaction open whose commit it refuses, and with it the lock on the file, until it is rolled back.
        open = !!conn.inTx?.()
        throw e
      } finally {
        this.inTx = open
        this.changed()
      }
    })
  }
  /** Some drivers know better than the text whether a transaction is open. An error may have ended it. */
  askTx(conn: Connection): void {
    const now = conn.inTx?.() ?? this.inTx
    if (now !== this.inTx) {
      this.inTx = now
      this.changed()
    }
  }
  /** BEGIN, COMMIT and ROLLBACK typed by hand. */
  noteTx(sql: string, conn?: Connection): void {
    if (conn?.inTx?.() !== undefined) {
      this.askTx(conn)
      return
    }
    const k = this.source.kind,
      w = sql.replace(/^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, '').slice(0, 60)
    const before = this.inTx
    if (
      (k !== 'oracle' && /^begin\s*(;|$|tran|work|transaction|isolation|read|immediate|exclusive|deferred)/i.test(w)) ||
      /^start\s+transaction/i.test(w)
    )
      this.inTx = true
    else if (/^(commit|end)\b/i.test(w) || (/^(rollback|abort)\b/i.test(w) && !/^rollback\s+(work\s+|transaction\s+)?to\b/i.test(w)))
      this.inTx = false
    if (before !== this.inTx) this.changed()
  }
  close(): Promise<void> {
    this.closed = true
    clearTimeout(this.beat)
    return this.drop()
  }
}

export class Sessions {
  private readonly map = new Map<string, Session>()
  /** Those being closed, by data source. */
  private readonly ending = new Map<string, Promise<void>>()
  private readonly timer: NodeJS.Timeout
  readonly tunnels: Tunnels
  constructor(
    private readonly sourceOf: (id: string) => DataSource,
    private readonly open: (s: DataSource, catalog: string | undefined) => Promise<Opened>,
    keys: HostKeys,
    private readonly changed: () => void
  ) {
    this.tunnels = new Tunnels(keys)
    this.timer = setInterval(() => this.sweep(), 60_000)
    this.timer.unref?.()
  }
  /** `purpose` keeps consoles, the explorer and grids off each other's connection, unless the source wants one for all. */
  private key(ds: string, catalog: string | undefined, purpose: string): string {
    return JSON.stringify([ds, catalog ?? '', this.sourceOf(ds).session?.shared ? 'all' : purpose])
  }
  get(ds: string, catalog: string | undefined, purpose: string): Session {
    const key = this.key(ds, catalog, purpose)
    let s = this.map.get(key)
    if (!s) {
      const source = this.sourceOf(ds)
      const open = async () => {
        // Until the old ones are gone, a tunnel that no longer answers would be taken again.
        await within(this.ending.get(ds) ?? Promise.resolve(), 3000)
        return this.open(source, catalog)
      }
      this.map.set(key, (s = new Session(source, catalog, open, this.changed, firstMode(source, purpose))))
    }
    return s
  }
  peek(ds: string, catalog: string | undefined, purpose: string): Session | undefined {
    return this.map.get(this.key(ds, catalog, purpose))
  }
  closeWhere(test: (ds: string, catalog: string, purpose: string) => boolean): void {
    for (const [k, s] of this.map) {
      const [d, c, p] = JSON.parse(k) as [string, string, string]
      if (test(d, c, p)) {
        this.map.delete(k)
        const all = Promise.allSettled([this.ending.get(d), s.close()]).then(() => {
          if (this.ending.get(d) === all) this.ending.delete(d)
        })
        this.ending.set(d, all)
      }
    }
    this.changed()
  }
  private sweep(): void {
    for (const [k, s] of this.map) {
      const idle = s.source.session?.idle ?? IDLE
      if (idle && !s.inTx && !s.pending && Date.now() - s.lastUsed > idle * 60_000 && s.asUsual) {
        this.map.delete(k)
        void s.close()
      }
    }
  }
  stats(): { connected: string[]; connecting: string[]; transactions: number } {
    const connected = new Set<string>(),
      connecting = new Set<string>()
    let transactions = 0
    for (const [k, s] of this.map) {
      const ds = (JSON.parse(k) as string[])[0]!
      if (s.connected) connected.add(ds)
      if (s.connecting) connecting.add(ds)
      if (s.inTx) transactions++
    }
    return { connected: [...connected], connecting: [...connecting], transactions }
  }
  inTx(test: (ds: string, purpose: string) => boolean): boolean {
    return [...this.map].some(([k, s]) => {
      const [ds, , purpose] = JSON.parse(k) as [string, string, string]
      return s.inTx && test(ds, purpose)
    })
  }
  async closeAll(): Promise<void> {
    clearInterval(this.timer)
    const all = [...this.map.values()]
    this.map.clear()
    await within(Promise.all(all.map((s) => s.close())), 2500)
  }
}

/** Refuses anything not known to only read. The connection is read-only too where the database allows it. */
export function guard(source: DataSource, sql: string): void {
  if (source.readOnly && !classify(sql, source.kind).read) throw new DbError('This data source is read-only', { code: 'READ_ONLY' })
}
/** In a console of a connection that needs care, nothing is final until it is committed. One session for all has the edits of tables in it, too, which nobody would think of. */
export const firstMode = (s: DataSource, purpose: string): TxMode =>
  s.careful && purpose.startsWith('c:') && !s.session?.shared && hasTx(s) ? 'manual' : 'auto'
export const hasTx = (s: DataSource): boolean => DIALECTS[s.kind].transactions
