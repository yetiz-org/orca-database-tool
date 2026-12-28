import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { cp, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual } from 'node:util'
import {
  baseType,
  byNetwork,
  DIALECTS,
  fromThere,
  isCql,
  isJdbc,
  isMy,
  isPg,
  kindOfType,
  numbered,
  literal,
  paginate,
  qualify,
  quoteId,
  spoken,
  written,
  stored
} from '../shared/dialects.ts'
import { classify, codeOnly, familyOf, hasComment, holds, stripLeading } from '../shared/split.ts'
import { clock } from '../shared/clock.ts'
import { plainSelect } from '../shared/lint.ts'
import { countedBy, likeSql } from '../shared/filters.ts'
import pkg from '../../package.json'
import { Agents } from './mcp/server.ts'
import { bridgePath } from './mcp/link.ts'
import {
  type Part,
  changeSql,
  copyParts,
  createSchema,
  createTable,
  mongoColl,
  selectPage,
  truncateTable,
  wholeCopy
} from '../shared/sqlgen.ts'
import {
  bareKey,
  type Cell,
  type Column,
  ColumnMap,
  type ColumnInfo,
  type DataSource,
  type DbKind,
  type HistoryItem,
  type Marks,
  type SavedQuery,
  type EditableResult,
  type TableLook,
  type JobState,
  MASK,
  type OddFile,
  type ObjInfo,
  type ObjRef,
  type PageRequest,
  type PageResult,
  type Project,
  type RowChange,
  type Secrets,
  type StatementResult,
  type TableInfo,
  type TxMode
} from '../shared/types.ts'
import { isSecret, parseUrl } from '../shared/url.ts'
import { rebased } from '../shared/rebase.ts'
import { type Account, hasAccounts } from '../shared/admin.ts'
import { NOWHERE, ORCA, baseId, goesTo, idAt, onLoopback, placeIn } from '../shared/places.ts'
import { accountGrants, listAccounts } from './accounts.ts'
import { type DataDiff, DataDiffer, type DiffStatus, diffChanges, stillSame } from './datadiff.ts'
import {
  DbError,
  type Connection,
  type Driver,
  UNSURE,
  around,
  commit,
  doubtful,
  query,
  within,
  tryQuery,
  theirsOf,
  unsure
} from './drivers/base.ts'
import { downloadJars, missingJars } from './drivers/jdbc.ts'
import { type Machine, hasTerminal, isNamed, proofOf, seatOf, waysTo, whoCommand } from './machine.ts'
import { Projects, gitDir, repoOf } from './projects.ts'
import { Kept, Results, trimPage } from './results.ts'
import { Line } from './line.ts'
import { unreadOf } from '../shared/diff.ts'
import { type Opened, type Session, Sessions, firstMode, guard, hasTx, legsOf, openConnection } from './sessions.ts'
import { type Seat, leave } from './far.ts'
import { WORKBENCH, benchFile, makeBench } from './far/workbench.ts'
import { type Leg, NoExit, looked, openTunnel, runAt, wayThrough } from './tunnel.ts'
import { SharedFolder, alone, answered, foldersFrom, isFolder } from './shared-folder.ts'
import { sshHosts } from './ssh-config.ts'
import {
  followRows,
  settle,
  CodePages,
  type ExportOptions,
  Files,
  KEEP_ZERO,
  Out,
  RowWriter,
  fileSink,
  collations,
  oneZone,
  quiet,
  fitValues,
  translateTable
} from './transfer.ts'
import { definition, dump } from './dump.ts'
import { Structures, type Where } from './structure.ts'
import { type Copied, KINDS, addExtras, addTypes, relations } from './extras.ts'
import { fromBytes, moved, Script, unowned, utf8 } from './script.ts'

type Side = Awaited<ReturnType<typeof openConnection>> & { source: DataSource }
/** What the service needs from Orca; tests pass their own. */
export interface Host {
  storage: { get(key: string): Promise<unknown>; set(key: string, value: any): Promise<void>; delete(key: string): Promise<void> }
  secrets: {
    available(): Promise<boolean>
    get(key: string): Promise<string | null>
    set(key: string, value: string): Promise<void>
    delete(key: string): Promise<void>
  }
  post(event: string, payload: any): void
  status(text: string, tone: 'neutral' | 'warning'): void
  log(message: string): void
  /** The folder for the structure of databases; without one it is not kept. */ structures?: string
  /** On the desktop, if the person allows it. */
  notify(title: string, body: string): void
  workspaces(): Promise<
    {
      id: string
      path: string
      name: string
      local: boolean
      focused: boolean
      /** The machine it is on, or what it belongs to there: '' for this computer; left out when Orca does not tell. */ place?:
        string | undefined
      /** Left out when Orca does not tell. */ project?: Project | undefined
    }[]
  >
  /** Finds the machine of a `place`; `known` is the id of the one it was on before. */
  machineOf(place: string, known?: string): Promise<Machine | undefined>
  /** `path` is relative to the workspace. */
  openFile(workspaceId: string, path: string): Promise<void>
}
interface Job {
  state: JobState
  cancel: () => Promise<void>
  wake: (() => void)[]
  cancelled: boolean
  /** The connections of its own, and those on their way. */
  live: Opened[]
  opening: Set<Line>
  /** What is there already when it is stopped now. */ stays?: string
  /** When it was stopped first. */
  stopping?: number
  seen?: boolean
  finishedAt?: number
  ended: Promise<void>
}
interface StatementInput {
  text: string
  repeat?: number
  params?: { value: Cell; kind?: Column['kind'] }[]
}

interface Found {
  /** When it began, then when it ended. */ since: number
  done: Promise<void>
  busy: boolean
  /** Whether hosts that led there before are tried, too. */ again?: boolean
  /** The machine. */ name?: string
  at?: Machine
  alias?: string
  /** Where that host led when it was found. */ proof?: string
  address?: string
  /** Another machine answers at that address. */ other?: boolean
  why?: string[]
}

const SECRET_FIELDS = ['password', 'sshPassword', 'sshPassphrase', 'options'] as const,
  HOST_FIELDS = ['sshPassword', 'sshPassphrase'] as const

/** Goes back to a savepoint. A stop that comes late may meet this, too. */
/** Where only what was done last should have been taken back. */
const STUCK = '\nThe transaction could not be set back to where it was before this. Roll it back, and do its work again.'
/** More worth telling than that it was stopped. */
const stuck = (e: any): Error => Object.assign(around(e, e.message + STUCK), { stuck: true })
async function wentBack(conn: Connection, sql: string): Promise<boolean> {
  for (let n = 0; n < 3; n++)
    try {
      await conn.run(sql, quiet)
      return true
    } catch {
      if (!conn.open) return false
    }
  return false
}
/** Something the person did not ask for, or only wants to see. In PostgreSQL an error in it would end the transaction that is open. */
async function aside<T>(s: Session, c: Connection, kind: DbKind, look: () => Promise<T>): Promise<T> {
  if (written(kind) !== 'postgres' && kind !== 'cockroachdb') return look()
  if (!s.inTx) return look()
  const release = () => s.hold(() => c.run('RELEASE SAVEPOINT odbt_look', quiet))
  await s.hold(() => c.run('SAVEPOINT odbt_look', quiet))
  try {
    const r = await look()
    await release()
    return r
  } catch (e: any) {
    const back =
      (await s.hold(() => wentBack(c, 'ROLLBACK TO SAVEPOINT odbt_look'))) &&
      (await release().then(
        () => true,
        () => false
      ))
    throw back || !c.open ? e : stuck(e)
  }
}
/** Whether Oracle can take a statement back by itself, within a transaction. */
const takesBack = (sql: string): boolean => /^(insert|update|delete|merge|with|begin|declare|call|<<)/i.test(stripLeading(sql, 'oracle'))

const aliasLeg = (alias: string, secrets: Secrets = {}): Extract<Leg, { secrets: Secrets }> => ({
  ssh: { enabled: true, host: '', port: 22, user: '', auth: 'key', alias },
  secrets
})

export class Service {
  /** Changes with every worker start, so a panel can tell its sessions are gone. */
  readonly epoch = randomUUID()
  /** What takes longer is worth a notification. */
  longMs = 10_000
  /** As they are stored. What the rest sees is `sources`. */
  private raw: DataSource[] = []
  private projects = new Projects()
  /** Where they are kept besides Orca, when the person chose to. */
  private folder: SharedFolder | undefined
  /** Why it cannot be used now; the connections are then those it had last. */
  private trouble = ''
  private odd: OddFile[] = []
  /** Those changed elsewhere while a transaction is open here. */
  private late = new Set<string>()
  private pulling: Promise<void> | undefined
  /** The Git remotes of projects, by their folder, and the folders to read them from. */
  private readonly remotes = new Map<string, string | undefined>()
  private readonly unnamed = new Set<string>()
  private naming: { since: number; done: Promise<void> } | undefined
  private retry: NodeJS.Timeout | undefined
  /** Secrets that could not be kept, by their name, and the server each is for. */
  private readonly memory = new Map<string, { value: string; to: string }>()
  /** The servers each kept secret was entered for, by its name (see `goesTo`), or NOWHERE while another one takes its place. */
  private entered: Record<string, string> = {}
  /** `places`: the host of ~/.ssh/config somebody chose to lead to a machine, or '' to connect from this computer; the machine goes by its id, or by the place while that is not known. `machines`: the id of the one a place is on. `proven`: hosts that did lead to a machine. `addresses`: where Orca itself reaches machines, which need no entry in that file. `hosts`: every one that ever led somewhere. `keys`: the one of them that a machine found without asking keeps its own passwords by, whatever leads there later. */
  private routes: {
    places: Record<string, string>
    hosts: string[]
    machines?: Record<string, string>
    proven?: string[]
    addresses?: string[]
    keys?: Record<string, string>
  } = { places: {}, hosts: [] }
  /** What was found out about places nobody chose a host for. */
  private readonly found = new Map<string, Found>()
  private queue: Promise<void> = Promise.resolve()
  private again: NodeJS.Timeout | undefined
  private readonly hostKeys = {
    get: async (h: string) => ((await this.host.storage.get('sshHosts')) as Record<string, string> | null)?.[h] ?? null,
    set: (h: string, f: string) =>
      this.oneByOne(async () => {
        await this.host.storage.set('sshHosts', { ...((await this.host.storage.get('sshHosts')) as object | null), [h]: f })
      })
  }
  private readonly jobs = new Map<string, Job>()
  private readonly results = new Results()
  private readonly kept = new Kept()
  /** Tabs for the main area of a workspace, until a workbench there takes them. */
  private waiting: { ws: string; tabs: unknown[] } | undefined
  /** Reads of a table that can still be stopped, by the name the page gave them. */
  /** How to stop what runs, by the name that who asked for it gave it. */
  private readonly stops = new Map<string, (force?: boolean) => Promise<boolean>>()
  /** Workbench files being made on other machines, by workspace. */
  private readonly making = new Map<string, Promise<void>>()
  readonly files = new Files()
  readonly sessions: Sessions
  private readonly imports = new Map<string, Import>()
  private history: HistoryItem[] = []
  private marks: Marks = { pins: [], recent: [], queries: [] }
  private marking: Promise<unknown> = Promise.resolve()
  private looks: Record<string, { at: number; look: TableLook }> = {}
  /** The connections agents may read, on this computer only: a shared folder must not open one here. */
  private toAgents: string[] = []
  private writing: Promise<unknown> = Promise.resolve()
  readonly agents = new Agents(
    {
      sources: (cwd) => this.agentSources(cwd),
      connect: (s, catalog, line) => this.connect(s, catalog, undefined, line),
      remember: (h) => this.remember(h),
      log: (m) => this.host.log(m)
    },
    pkg.version
  )
  private saving: Promise<void> = Promise.resolve()

  private readonly structures: Structures
  constructor(private readonly host: Host) {
    this.structures = new Structures(host.structures, host.storage)
    this.sessions = new Sessions(
      (id) => this.source(id),
      (s, catalog, line) => this.connect(s, catalog, undefined, line),
      this.hostKeys,
      () => this.announce()
    )
  }
  async start(): Promise<void> {
    // Version 0.1.0 kept one project for each source.
    const saved = (await this.host.storage.get('dataSources')) as (DataSource & { project?: Project })[] | null
    this.raw = (saved ?? []).map(({ project, ...s }) => {
      const l = project ? [project] : s.projects
      return l ? { ...s, projects: [...new Map(l.map((p) => [bareKey(p.key), { ...p, key: bareKey(p.key) }])).values()] } : s
    })
    this.projects = new Projects(
      ((await this.host.storage.get('sameProjects')) as Projects['said'] | null) ?? {},
      ((await this.host.storage.get('pairedProjects')) as Project[] | null) ?? []
    )
    this.routes = ((await this.host.storage.get('routes')) as typeof this.routes | null) ?? this.routes
    const entered = (await this.host.storage.get('secretsFor')) as Service['entered'] | null
    // Those kept by an earlier version are taken to be for the server there is now.
    this.entered = {
      ...Object.fromEntries(
        this.raw.flatMap((s) => SECRET_FIELDS.flatMap((f) => this.secretNames(s.id, f).map((name) => [name, seenBy(s, f)] as const)))
      ),
      ...entered
    }
    if (!isDeepStrictEqual(entered, this.entered)) await this.host.storage.set('secretsFor', this.entered).catch(() => {})
    const dir = (await this.host.storage.get('folder')) as string | null
    this.folder = dir ? new SharedFolder(dir, clean) : undefined
    this.projects.strict = !!this.folder
    if (this.folder) this.folder.trying = false
    // Not waited for: a drive that does not answer must not keep the window empty.
    void this.pull()
    this.history = ((await this.host.storage.get('history')) as HistoryItem[] | null) ?? []
    this.marks = { ...this.marks, ...((await this.host.storage.get('marks')) as Marks | null) }
    this.looks = ((await this.host.storage.get('looks')) as Service['looks'] | null) ?? {}
    this.toAgents = ((await this.host.storage.get('agents')) as string[] | null) ?? []
    this.announce()
    void this.structures.sweep(this.raw.map((s) => s.id))
  }
  private last = ''
  private announce(): void {
    if (this.late.size) void this.pull()
    const s = this.sessions?.stats() ?? { connected: [], connecting: [], transactions: 0 }
    const key = JSON.stringify(s)
    if (key === this.last) return
    this.last = key
    this.host.status(
      s.transactions ? `DB ${s.connected.length} · TX ${s.transactions}` : s.connected.length ? `DB ${s.connected.length}` : 'DB',
      s.transactions ? 'warning' : 'neutral'
    )
    this.host.post('connections', s)
  }
  /** With the projects as this Orca shows them. */
  private get sources(): DataSource[] {
    return this.raw.map((s) => this.projects.shown(s))
  }
  /** As used from the place in the id. */
  private source(id: string): DataSource {
    const s = this.sources.find((x) => x.id === baseId(id))
    if (!s) throw new DbError('This data source no longer exists', { code: 'NO_SOURCE' })
    return { ...spoken(s), id }
  }

  // ---- data sources ------------------------------------------------------
  /** The SSH host a source goes out from, or ORCA; '' for this computer. */
  private hostOf(s: DataSource): string {
    const place = placeIn(s.id)
    if (!place || s.direct || !fromThere(s.kind)) return ''
    const alias = this.wayTo(place)
    // From here it could reach another server of the same address, and give it the password.
    if (place === NOWHERE) throw new DbError('Orca does not say yet which machine this workspace is on; try again', { code: 'NO_ROUTE' })
    if (alias === undefined)
      throw new DbError('This workspace is on another machine; choose in the explorer how to connect from there', { code: 'NO_ROUTE' })
    return alias
  }
  /** What tells the machine of a place from others. */
  private machine(place: string): string {
    return this.routes.machines?.[place] ?? place
  }
  private wayTo(place: string): string | undefined {
    return this.picked(place) ?? this.found.get(place)?.alias
  }
  /** The one somebody chose. */
  private picked(place: string): string | undefined {
    const { places } = this.routes
    return places[this.machine(place)] ?? places[place]
  }
  /** What its own passwords are kept by. */
  private keyOf(place: string): string {
    const chosen = this.picked(place),
      machine = this.machine(place)
    if (chosen !== undefined && chosen !== ORCA) return this.isOthers(chosen, place) ? `${chosen} ${machine}` : chosen
    return this.wayTo(place) === ''
      ? ''
      : (this.routes.keys?.[machine] ?? (this.wayTo(place) === undefined ? NOWHERE : `${ORCA}${machine}`))
  }
  /** Whether another machine has its own passwords by this name: a host in ~/.ssh/config can be led elsewhere. */
  private isOthers(key: string, place: string): boolean {
    const own = this.routes.machines?.[place]
    return !!own && Object.entries(this.routes.keys ?? {}).some(([m, k]) => m !== own && k === key)
  }
  private keepKey(machine: string, key: string): Promise<void> {
    if (this.routes.keys?.[machine]) return Promise.resolve()
    return this.keepRoutes((r) => ({ keys: { ...r.keys, [machine]: key }, hosts: [...new Set([...r.hosts, key])] }))
  }
  /** What people know the machine by. */
  private nameOf(place: string): string {
    const way = this.wayTo(place)
    return this.found.get(place)?.name ?? (way === ORCA ? 'Orca' : (way ?? ''))
  }
  /** What reads something kept and writes it back goes one after the other, or one takes back the change of another. */
  private oneByOne(f: () => Promise<void>): Promise<void> {
    const done = this.queue.then(f)
    this.queue = done.catch(() => {})
    return done
  }
  /** None counts before it is kept. */
  private keepRoutes(change: (r: Service['routes']) => Partial<Service['routes']>): Promise<void> {
    return this.oneByOne(async () => {
      const next = { ...this.routes, ...change(this.routes) }
      await this.host.storage.set('routes', next)
      this.routes = next
    })
  }
  /** Looks for the SSH host that leads to a place, unless one is known; after a failure not before `patience` ms. */
  private find(place: string, patience: number): Promise<void> {
    const was = this.found.get(place)
    if (!place || place === NOWHERE || this.wayTo(place) !== undefined) return Promise.resolve()
    if (was && (was.busy || Date.now() - was.since < patience)) return was.done
    const f: Found = { since: Date.now(), busy: true, done: Promise.resolve() }
    this.found.set(place, f)
    f.done = this.lookFor(place, f)
      .catch((e: Error) => {
        f.why = [e.message]
      })
      .then(async () => {
        f.busy = false
        f.since = Date.now()
        await this.astray(place).catch(() => {})
        this.host.post('sources', {})
        // Orca could not tell. What is in view asks again; to go on signing in where that failed is left to the person.
        if (f.name) return
        clearTimeout(this.again)
        this.again = setTimeout(() => this.host.post('sources', {}), 61_000).unref()
      })
    return f.done
  }
  private async lookFor(place: string, f: Found): Promise<void> {
    const m = await this.host.machineOf(place, this.routes.machines?.[place])
    if (!m) return
    f.name = m.name
    f.at = m
    if (this.routes.machines?.[place] !== m.id) await this.keepRoutes((r) => ({ machines: { ...r.machines, [place]: m.id } }))
    // Somebody may have chosen for another project there.
    if (this.picked(place) !== undefined) return
    const before = this.routes
    if (m.here) {
      f.alias = ''
      return
    }
    const { address } = m
    if (address) {
      f.address = address
      await this.keepRoutes((r) => ({ addresses: [...new Set([...(r.addresses ?? []), address])] }))
    }
    const ways = await Promise.all(
        (await waysTo(m)).map(async (alias) => {
          const proof = await proofOf(m, alias)
          // An SSH host of Orca has nothing but its name to go by.
          return { alias, proof, proven: m.id.startsWith('ssh:') || !!this.routes.proven?.includes(proof) }
        })
      ),
      known = f.again ? undefined : ways.find((w) => w.proven),
      tries = known
        ? [{ ...known, key: '', why: undefined }]
        : await Promise.all(ways.map(async (w) => ({ ...w, ...(await this.ask(m, w.alias)) }))),
      right = tries.filter((x) => !x.why),
      [one] = right
    let key = `${ORCA}${m.id}`
    // Which of them it is, only the person can tell.
    if (new Set(right.map((x) => x.key)).size > 1) {
      f.why = [`Several machines are called ${m.self}: ${right.map((x) => x.alias).join(', ')}`]
      f.other = true
    } else if (one) {
      await this.keepRoutes((r) => ({
        hosts: [...new Set([...r.hosts, one.alias])],
        proven: [...new Set([...(r.proven ?? []), one.proof])]
      }))
      f.alias = one.alias
      f.proof = one.proof
      // Passwords from before may be there by the name of the host, if it led to this machine then, too.
      if (!before.hosts.includes(one.alias) || before.proven?.includes(one.proof)) key = one.alias
    } else {
      f.why = tries.map((x) => x.why!.message)
      f.other = tries.some((x) => x.alias === address && (x.why as DbError).code === 'OTHER_HOST')
    }
    if (f.alias === undefined) {
      if (!hasTerminal(m)) return
      await this.keepKey(m.id, key)
      f.alias = ORCA
    } else await this.keepKey(m.id, this.isOthers(key, place) ? `${ORCA}${m.id}` : key)
  }
  /** Goes on over Orca when the SSH host found for a place cannot be reached. One that somebody chose stays. */
  private async instead(place: string): Promise<boolean> {
    const f = this.found.get(place)
    if (this.picked(place) !== undefined || !f?.at || f.alias === ORCA || !hasTerminal(f.at)) return false
    for (const x of this.found.values())
      if (x.at?.id === f.at.id) {
        x.alias = ORCA
        x.since = Date.now()
      }
    this.host.post('sources', {})
    await this.astray(place)
    return true
  }
  /** Forgets the SSH host found for a place when ~/.ssh/config leads it elsewhere now. */
  private async checkFound(place: string): Promise<void> {
    const f = this.found.get(place)
    if (!f?.at || !f.alias || f.alias === ORCA || this.picked(place) !== undefined) return
    const proof = await proofOf(f.at, f.alias)
    if ((proof !== f.proof || !this.routes.proven?.includes(proof)) && this.found.get(place) === f) this.found.delete(place)
  }
  /** SSH is faster, so while Orca stands in for it, it is tried again now and then, beside what goes on. */
  private retrySsh(place: string): void {
    const f = this.found.get(place)
    if (f?.alias !== ORCA || f.busy || this.picked(place) !== undefined || Date.now() - f.since < 300_000) return
    f.since = Date.now()
    const next: Found = { since: f.since, busy: false, again: true, done: Promise.resolve() }
    void this.lookFor(place, next)
      .then(() => {
        if (next.alias === undefined || next.alias === ORCA || this.found.get(place) !== f) return
        this.found.set(place, next)
        this.host.post('sources', {})
      })
      .catch(() => {})
  }
  /** Signs in to an SSH host to see whether it is the machine: the host key it has, or why it is not taken for it. */
  private async ask(m: Machine, alias: string): Promise<{ key: string; why?: Error }> {
    try {
      if (!m.self) throw new DbError(`${m.name} does not answer Orca`)
      const { said, key } = await runAt(await this.legTo(alias), whoCommand(m), this.hostKeys, 10_000)
      if (isNamed(m.self, said)) return { key }
      throw new DbError(`SSH ${alias} leads to ${said[0]?.slice(0, 100) ?? 'a machine without a name'}, not to ${m.self}`, {
        code: 'OTHER_HOST'
      })
    } catch (e) {
      return { key: '', why: e as Error }
    }
  }
  /** Something to wait for while it is not known how to get to where a source is used. What was known stays in the same turn, before anybody can change it. */
  private lost(s: DataSource): Promise<void> | undefined {
    return !s.direct && fromThere(s.kind) && placeIn(s.id) && this.wayTo(placeIn(s.id)) === undefined
      ? this.find(placeIn(s.id), 3000)
      : undefined
  }
  /** All that are being opened, whoever asked for them. */ private readonly coming = new Set<Line>()
  /** The one way to a database. */
  private async connect(s: DataSource, catalog?: string, given = () => this.secretsOf(s), line = new Line()): Promise<Opened> {
    const place = placeIn(s.id)
    if (!s.direct) await this.checkFound(place)
    const lost = this.lost(s)
    if (lost) await lost
    const way = this.hostOf(s),
      key = this.keyOf(place),
      secrets = await given()
    this.retrySsh(place)
    return this.over(place, way, (exit) => {
      // The passwords are those for the machine it was then.
      if (this.keyOf(place) !== key) throw new DbError('The way to this machine was changed meanwhile; try again')
      // Nobody is left to close what opens after the end.
      const ended = () => new DbError('This session was closed', { code: 'CLOSED' })
      if (this.stopped) throw ended()
      this.coming.add(line)
      return openConnection(s, secrets, catalog, exit, this.sessions.tunnels, line)
        .then(async (o) => {
          if (!this.stopped) return o
          await shut(o)
          throw ended()
        })
        .finally(() => this.coming.delete(line))
    })
  }
  /** Goes that way, and over Orca when nobody chose it and it leads nowhere. */
  private async over<T>(place: string, way: string, open: (exit: Leg | null) => Promise<T>): Promise<T> {
    const go = async (way: string) => open(!way ? null : way === ORCA ? await this.terminalAt(place) : await this.legTo(way))
    try {
      return await go(way)
    } catch (e) {
      if (!way || !(e instanceof NoExit) || !(await this.instead(place))) throw e
      return go(ORCA)
    }
  }
  /** The machines that a terminal of Orca led to, by place. */
  private readonly seats = new Map<string, string>()
  private async terminalAt(place: string): Promise<Leg> {
    try {
      const m = this.found.get(place)?.at ?? (await this.host.machineOf(place, this.routes.machines?.[place]))
      if (!m) throw new Error('Orca does not say which machine this workspace is on')
      const seat = await seatOf(m, place)
      this.seats.set(place, seat.id)
      return { orca: seat }
    } catch (e: any) {
      throw new NoExit(e.message)
    }
  }
  private async legTo(alias: string, given: Secrets = {}): Promise<Extract<Leg, { secrets: Secrets }>> {
    // Without the config its name alone may lead anywhere.
    if (!this.routes.addresses?.includes(alias) && !(await sshHosts()).some((h) => h.alias === alias))
      throw new NoExit(`The SSH host ${alias} is no longer in ~/.ssh/config`)
    const secrets: Secrets = {}
    for (const f of HOST_FIELDS) {
      const v = given[f] ?? (await this.secret(`host:${alias}.${f}`))
      if (v) secrets[f] = v
    }
    return aliasLeg(alias, secrets)
  }
  /** The name a secret is kept by. On another machine localhost is another server, so what signs in there is kept apart. */
  private secretName(s: DataSource, f: keyof Secrets): string {
    const place = placeIn(s.id),
      apart = place && (f === 'password' || f === 'options') && !s.direct && byNetwork(s.kind) && onLoopback(s),
      host = apart ? this.keyOf(place) : ''
    return `${idAt(s.id, host)}.${f}`
  }
  private async secret(name: string): Promise<string | undefined> {
    return this.memory.get(name)?.value ?? (await this.host.secrets.get(name).catch(() => null)) ?? undefined
  }
  /** Keeps it in Orca's encrypted store, or only in memory when that takes nothing: false. What the store had stays there then. */
  private async keepSecret(name: string, v: string | undefined, to = ''): Promise<boolean> {
    this.memory.delete(name)
    try {
      if (v === undefined) await this.host.secrets.delete(name)
      else await this.host.secrets.set(name, v)
      return true
    } catch {
      this.memory.set(name, { value: v ?? '', to })
      return false
    }
  }
  /** Every name something of a source may be kept by. */
  private secretNames(id: string, field?: keyof Secrets): string[] {
    return (field ? [field] : SECRET_FIELDS)
      .flatMap((f) => [`.${f}`, ...(f === 'password' || f === 'options' ? this.routes.hosts.map((h) => `@${h}.${f}`) : [])])
      .map((x) => id + x)
  }
  private keepEntered(change: Record<string, string | undefined>): Promise<void> {
    return this.oneByOne(async () => {
      const next = JSON.parse(JSON.stringify({ ...this.entered, ...change }))
      if (isDeepStrictEqual(next, this.entered)) return
      await this.host.storage.set('secretsFor', next)
      this.entered = next
    })
  }
  /** What to connect with. */
  private async secretsOf(s: DataSource): Promise<Secrets> {
    const out = await this.stored(s, {}, true),
      name = this.secretName(s, 'password'),
      own = `${baseId(s.id)}.password`
    if (out.password === undefined && name !== own && ((await this.secret(own)) || this.folder?.hasPassword(baseId(s.id))))
      throw new DbError(
        `On ${this.nameOf(placeIn(s.id))}, localhost is another server than on this computer; enter its password in the data source settings`,
        { code: 'NO_PASSWORD' }
      )
    if (out.password === undefined && name === own && this.folder?.hasPassword(baseId(s.id)))
      throw new DbError('This computer does not have the password of this connection yet; enter it in the data source settings', {
        code: 'NO_PASSWORD'
      })
    return out
  }
  /** All at once: the machine may be changed while they are read or kept. */
  private namesOf(s: DataSource) {
    return SECRET_FIELDS.map((f) => [f, this.secretName(s, f)] as const)
  }
  private async stored(s: DataSource, given: Secrets = {}, ask = false): Promise<Secrets> {
    const out: Secrets = {}
    for (const [f, name] of this.namesOf(s)) {
      const v = await this.secret(name)
      if (v === undefined) continue
      if (seenBy(s, f) === (this.memory.get(name)?.to ?? this.entered[name])) out[f] = v
      else if (ask && given[f] === undefined && (f === 'password' || (f === 'sshPassword' && s.ssh?.enabled)))
        throw new DbError(
          f === 'password'
            ? 'The server of this connection was changed; enter its password again in the data source settings'
            : 'The SSH host of this connection was changed; enter its password again in the data source settings',
          { code: 'NO_PASSWORD' }
        )
    }
    return out
  }
  /** Tells whether all are kept for good. An empty one is removed, except where it says that a server on another machine asks for none. */
  private async keepSecrets(s: DataSource, names: ReturnType<Service['namesOf']>, given: Secrets): Promise<boolean> {
    let kept = true
    for (const [f, name] of names) {
      const v = given[f],
        to = seenBy(s, f),
        moved = this.entered[name] !== to
      if (v === undefined) continue
      // Whatever goes wrong on the way, the one from before is never taken for the new server.
      if (moved) await this.keepEntered({ [name]: NOWHERE })
      const stored = await this.keepSecret(name, v || (name.includes('@') ? '' : undefined), to)
      if (moved && stored) await this.keepEntered({ [name]: to })
      kept &&= stored || !v
    }
    return kept
  }
  /** What reads or changes the list, one after the other. */
  private inTurn(f: () => Promise<void>): Promise<void> {
    return (this.saving = this.saving.catch(() => {}).then(f))
  }
  /** Changes the list and keeps it. `f` must leave alone what it does not change: only the rest is written. */
  private update(f: (l: DataSource[]) => DataSource[], password?: { id: string; has: boolean }): Promise<void> {
    return this.inTurn(async () => {
      if (this.folder) await this.take()
      if (this.trouble) throw new DbError(this.trouble)
      const before = this.sources,
        after = f(before),
        changed = new Map<string, { password?: boolean }>()
      const raw = after.map((s) => {
        const was = this.raw.find((x) => x.id === s.id)
        if (was && before.includes(s)) return was
        if (this.late.has(s.id))
          throw new DbError('This connection was changed on another computer; end its transaction here first', { code: 'IN_TX_LATE' })
        changed.set(s.id, password?.id === s.id ? { password: password.has } : {})
        return this.projects.stored(stored(s), was?.projects)
      })
      const gone = this.raw.filter((s) => !raw.some((x) => x.id === s.id)).map((s) => s.id)
      if (this.folder) await answered(this.folder.write(raw, changed, gone))
      await this.host.storage.set('dataSources', raw)
      this.raw = raw
    })
  }
  /** Takes over what other computers changed in the folder. */
  private pull(): Promise<void> {
    if (!this.folder) return Promise.resolve()
    // One that has begun may have missed what this one is for.
    this.pulling ??= this.inTurn(() => {
      this.pulling = undefined
      return this.take()
    }).catch(() => {})
    return this.pulling
  }
  private async take(): Promise<void> {
    const folder = this.folder
    if (!folder) return
    const was = JSON.stringify([this.trouble, this.odd])
    clearTimeout(this.retry)
    let raw = this.raw
    try {
      const { sources, odd, lost } = await answered(folder.read())
      this.trouble = ''
      this.odd = odd
      this.late.clear()
      const now = new Map(sources.map((s) => [s.id, s])),
        stays = (s: DataSource) => {
          const next = now.get(s.id)
          if (lost.has(s.id) && !next) return true
          // What is under way goes on with what it began with.
          const busy = (!next || !isDeepStrictEqual(wire(next), wire(s))) && this.sessions.inTx((d) => baseId(d) === s.id)
          if (busy) this.late.add(s.id)
          return busy
        },
        kept = new Map(this.raw.filter(stays).map((s) => [s.id, s]))
      raw = [...sources.map((s) => kept.get(s.id) ?? s), ...[...kept.values()].filter((s) => !now.has(s.id))]
      folder.follow(() => void this.pull())
    } catch (e: any) {
      this.trouble = e instanceof DbError ? e.message : `The folder cannot be read: ${e.message}`
      this.odd = []
      folder.unfollow()
      this.retry = setTimeout(() => void this.pull(), 15_000)
      this.retry.unref()
    }
    const before = this.raw
    if (!isDeepStrictEqual(raw, before)) {
      this.raw = raw
      await this.host.storage.set('dataSources', raw)
      for (const s of before) {
        const next = raw.find((x) => x.id === s.id)
        if (!next || !isDeepStrictEqual(wire(next), wire(s))) {
          this.sessions.closeWhere((d) => baseId(d) === s.id)
          void this.structures.forget(s.id, !next)
          this.host.post('structure', { ds: s.id, gone: true })
        }
      }
    } else if (was === JSON.stringify([this.trouble, this.odd])) return
    this.host.post('sources', {})
  }

  readonly methods = {
    /** `workspaceId`: the workspace a window says it shows now; without it, the one Orca has in focus. A window in the main area stays where it is while another workspace is in focus: `file` names its workbench, `place` is what it was told at first. */
    hello: async ({ workspaceId, file, place }: { workspaceId?: string | null; file?: string; place?: string } = {}) => {
      const spaces = await this.spaces().catch(() => undefined),
        shown = workspaceId === null ? undefined : spaces?.find((x) => (workspaceId ? x.id === workspaceId : x.focused)),
        home = file && (await this.homes())[file],
        focus = workspaceId === null || (spaces && !shown && !workspaceId) ? '' : shown?.place,
        at = (home ? placeOfHome(home, spaces ?? []) : (place ?? focus)) ?? NOWHERE,
        sources = this.sources,
        by = at ? this.wayTo(at) : ''
      if (by === undefined) void this.find(at, 60_000)
      const found = this.found.get(at)
      void this.pull()
      return {
        epoch: this.epoch,
        sources: sources.map((s) => ({ ...spoken(s), id: idAt(s.id, at) })),
        /** The machine what is opened here goes out from: `by` is the SSH host that leads there, '' when connections go out from this computer all the same, null when that is not known. `machine`: the name of the machine, when nobody chose the host. `why`: what went wrong with those that were tried. `address`: where Orca reaches it; `other`: but another machine answers there. */
        at: {
          place: at,
          by: by ?? null,
          ...(found?.name && by === found.alias ? { machine: found.name } : {}),
          ...((by === undefined || by === ORCA) && found?.address ? { address: found.address } : {}),
          ...((by === undefined || by === ORCA) && found?.other ? { other: true } : {}),
          ...(by === undefined && found?.busy ? { finding: true } : {}),
          ...(by === undefined && found?.why?.length ? { why: found.why } : {})
        },
        /** Whether it goes together with the one of its name on another machine, or could. */
        joins: shown?.project ? (this.projects.joins(shown.project) ?? null) : null,
        /** Other names of the project in view, which tabs may have. */
        also: shown?.project ? this.projects.also(shown.project, this.raw) : [],
        /** The folder they are kept in, and what is the matter there. */
        folder: this.folder ? { dir: this.folder.dir, trouble: this.trouble, odd: this.odd.length } : null,
        /** Projects of other computers that may be this one. */
        twins: this.folder && shown?.project ? this.projects.twins(shown.project, this.raw) : [],
        /** The one the window is looking at, or null when it shows none. */
        project: shown?.project ? this.projects.here(shown.project) : null,
        /** It shows one, but Orca does not tell whose. */
        unknown: shown ? !shown.project : !!workspaceId,
        /** Those agents may read. */
        agents: this.toAgents,
        projects: [...new Map(spaces?.flatMap((x) => (x.project ? [this.projects.here(x.project)] : [])).map((p) => [p.key, p])).values()],
        secrets: await this.host.secrets.available(),
        ...this.sessions.stats()
      }
    },
    /** `base`: what it was when the changes began; what others changed since then stays, unless it was changed here too. */
    'ds.save': async (p: { source: DataSource; secrets?: Secrets; force?: boolean; base?: DataSource }) => {
      // By the machine there is now, though that may be changed meanwhile.
      const wanted = clean(p.source)
      const lost = this.lost(wanted)
      if (lost) await lost
      const names = this.namesOf(wanted),
        { source, secrets } = hideOptions(wanted, p.secrets, await this.stored(wanted)),
        given = this.grouped({ ...source, id: baseId(source.id) }),
        was = this.sources.find((x) => x.id === given.id)
      // Says that nobody has chosen the machine yet, before anything is changed.
      if (names.some(([f, name]) => secrets[f] !== undefined && name.includes(`@${NOWHERE}.`))) this.hostOf(source)
      // A name, a group and the like say nothing about the connection, which then stays.
      const same = !!was && !Object.keys(secrets).length && isDeepStrictEqual(wire(was), wire(given))
      if (!same && !p.force && this.sessions.inTx((d) => baseId(d) === given.id))
        throw new DbError('A transaction is still open', { code: 'IN_TX' })
      let s = given
      await this.update(
        (l) => {
          const now = l.find((x) => x.id === s.id)
          if (p.base) s = rebased(given, { ...clean(p.base), id: given.id }, now ?? this.source(given.id))
          return now ? l.map((x) => (x === now ? s : x)) : [...l, s]
        },
        secrets.password === undefined || names[0]![1].includes('@') ? undefined : { id: s.id, has: !!secrets.password }
      )
      const kept = await this.keepSecrets(source, names, secrets)
      if (!same) {
        this.sessions.closeWhere((d) => baseId(d) === s.id)
        await this.structures.forget(s.id)
        this.host.post('structure', { ds: s.id, gone: true })
      }
      this.host.post('sources', {})
      this.host.post('saved', { id: s.id })
      return { source: { ...s, id: source.id }, kept }
    },
    /** The projects a source belongs to, or the databases it lists; none of them means all. */
    'ds.assign': async ({ id, ...p }: { id: string; projects?: Project[]; databases?: string[] }) => {
      await this.update((l) => {
        const next = { ...this.source(baseId(id)), ...p }
        if (!next.projects?.length) delete next.projects
        if (!next.databases?.length) delete next.databases
        return l.map((s) => (s.id === next.id ? next : s))
      })
      this.host.post('sources', {})
    },
    'ds.duplicate': async (p: { id: string }) => {
      const from = this.source(baseId(p.id)),
        s = { ...structuredClone(from), id: randomUUID(), name: `${from.name} copy` }
      await this.update((l) => [...l, s], {
        id: s.id,
        has: !!(await this.secret(`${from.id}.password`)) || !!this.folder?.hasPassword(from.id)
      })
      const names = this.secretNames(s.id)
      for (const [i, name] of this.secretNames(from.id).entries()) {
        const v = await this.secret(name)
        if (v === undefined) continue
        const to = this.memory.get(name)?.to ?? this.entered[name] ?? NOWHERE
        await this.keepEntered({ [names[i]!]: to })
        await this.keepSecret(names[i]!, v, to)
      }
      this.host.post('sources', {})
      return { ...s, id: idAt(s.id, placeIn(p.id)) }
    },
    /** Puts data sources in a group (none for ''), from one project into another or into all of them (null), and beside another one in the list. */
    'ds.move': async (p: {
      ids: string[]
      folder?: string
      /** Of the group; '' for none. Without it, a connection takes the one its new group has. */
      color?: string
      project?: { from?: string; to: Project | null }
      near?: { id: string; after: boolean }
    }) => {
      await this.update((l) => {
        const all = new Map(l.map((s) => [s.id, s]))
        const moved = p.ids.map((id) => {
          const { folder, folderColor, projects, ...s } = all.get(baseId(id)) ?? this.source(id),
            group = p.folder ?? folder,
            { from, to } = p.project ?? {},
            l = !p.project ? projects : to ? [...(projects ?? []).filter((x) => x.key !== from && x.key !== to.key), to] : undefined
          const color = p.color ?? (group === folder ? folderColor : undefined),
            next = {
              ...s,
              ...(group ? { folder: group } : {}),
              ...(group && color ? { folderColor: color } : {}),
              ...(l?.length ? { projects: l } : {})
            }
          return p.color === undefined ? this.grouped(next) : next
        })
        const by = new Map(moved.map((s) => [s.id, s])),
          rest = l.filter((s) => !by.has(s.id)),
          i = rest.findIndex((s) => p.near && s.id === baseId(p.near.id))
        return i < 0 ? l.map((s) => by.get(s.id) ?? s) : rest.toSpliced(i + (p.near!.after ? 1 : 0), 0, ...moved)
      })
      this.host.post('sources', {})
    },
    'ds.delete': async (p: { id: string }) => {
      const id = baseId(p.id)
      await this.openTo([id], false)
      await this.update((l) => l.filter((x) => x.id !== id))
      this.looks = Object.fromEntries(Object.entries(this.looks).filter(([k]) => (JSON.parse(k) as string[])[0] !== id))
      await this.host.storage.set('looks', this.looks)
      // A query is worth something without its connection.
      await this.mark({ pins: this.marks.pins.filter((x) => x.ds !== id), recent: this.marks.recent.filter((x) => x.ds !== id) })
      this.sessions.closeWhere((d) => baseId(d) === id)
      await this.structures.forget(id, true)
      for (const name of this.secretNames(id)) await this.keepSecret(name, undefined)
      await this.keepEntered(Object.fromEntries(this.secretNames(id).map((name) => [name, undefined])))
      this.host.post('sources', {})
    },
    /** What choosing this folder would do; the folders to go on with from what was typed. */
    'folder.look': async (p: { dir: string }) => {
      const folder = new SharedFolder(SharedFolder.at(p.dir), clean)
      return answered(
        (async () => {
          const folders = await foldersFrom(p.dir)
          if (await folder.exists()) {
            const ids = new Set((await folder.read()).sources.map((s) => s.id))
            return { folders, dir: folder.dir, has: ids.size, adds: this.raw.filter((s) => !ids.has(s.id)).length }
          }
          return (await isFolder(dirname(folder.dir))) ? { folders, dir: folder.dir, has: 0, adds: this.raw.length } : { folders }
        })()
      )
    },
    /** Keeps the connections in this folder from now on, together with those that are there; or in Orca only again. */
    'folder.set': async (p: { dir: string | null }) => {
      await this.inTurn(async () => {
        const folder = p.dir === null ? undefined : new SharedFolder(SharedFolder.at(p.dir), clean)
        if (folder) {
          await this.spaces(5000).catch(() => {})
          await answered(folder.create())
          const { sources } = await answered(folder.read()),
            added = new Map<string, { password?: boolean }>(),
            rest: DataSource[] = [],
            other: DataSource[] = []
          for (const s of this.raw) {
            const same = folder.same(s, (x) => this.projects.shown(x))
            if (same === false) other.push(this.projects.stored(s))
            if (same !== undefined) continue
            rest.push(this.projects.stored(this.projects.shown(s), s.projects))
            added.set(s.id, { password: !!(await this.secret(`${s.id}.password`)) || !!this.folder?.hasPassword(s.id) })
          }
          await answered(folder.write([...sources, ...rest], added, []))
          for (const s of other) await answered(folder.putBeside(s))
          await this.host.storage.set('folder', folder.dir)
        } else {
          // From here on nobody translates the projects of other computers.
          const raw = this.sources
          await this.host.storage.set('dataSources', raw)
          await this.host.storage.delete('folder')
          this.raw = raw
        }
        this.folder?.unfollow()
        clearTimeout(this.retry)
        this.folder = folder
        this.projects.strict = !!folder
        if (folder) folder.trying = false
        this.trouble = ''
        this.odd = []
        this.late.clear()
        await this.take()
      })
      this.host.post('sources', {})
    },
    'folder.odd': async () => this.odd,
    /** Ends a conflict with one of the two versions. */
    'folder.settle': (p: { file: string; use: boolean }) =>
      this.inTurn(async () => {
        if (this.folder) await answered(this.folder.settle(p.file, p.use))
        await this.take()
      }),
    /** Whether a project of another computer is `at`, one of this computer. */
    'project.same': async (p: { key: string; at: string; yes: boolean }) => {
      this.projects.answer(p.key, p.at, p.yes)
      await this.host.storage.set('sameProjects', this.projects.said)
      this.host.post('sources', {})
    },
    'ds.test': async (p: { source: DataSource; secrets?: Secrets }) => {
      const t0 = performance.now()
      return this.probe(p, async (c) => ({ version: c.version.split('\n')[0], ms: Math.round(performance.now() - t0) }))
    },
    /** Every database this account can see. */
    'ds.databases': (p: { source: DataSource; secrets?: Secrets }) => this.probe(p, (c, d) => (d.catalogs ?? d.schemas)(c)),
    'ds.disconnect': async (p: { id: string; force?: boolean }) => {
      if (!p.force && this.sessions.inTx((d) => d === p.id)) throw new DbError('A transaction is still open', { code: 'IN_TX' })
      this.sessions.closeWhere((d) => d === p.id)
    },
    'ds.forgetHost': async (p: { host: string }) => {
      await this.oneByOne(async () => {
        const all = { ...((await this.host.storage.get('sshHosts')) as Record<string, string> | null) }
        delete all[p.host]
        await this.host.storage.set('sshHosts', all)
      })
    },
    /** Chooses how to get to the machine of a place: over a host of ~/.ssh/config, '' for connections that go out from this computer, or null to find it out. Only this computer knows it: in the shared folder, others could lead connections elsewhere. */
    'route.set': async (p: { place: string; alias: string | null; secrets?: Secrets; force?: boolean }) => {
      const machine = this.machine(p.place),
        here = (ds: string) => this.machine(placeIn(ds)) === machine,
        was = this.wayTo(p.place)
      if (!p.place || p.place === NOWHERE) throw new DbError('Open a workspace first')
      if (was !== p.alias && !p.force && this.sessions.inTx(here)) throw new DbError('A transaction is still open', { code: 'IN_TX' })
      if (p.alias && p.alias !== ORCA)
        for (const f of HOST_FIELDS)
          if (p.secrets?.[f] !== undefined) await this.keepSecret(`host:${p.alias}.${f}`, p.secrets[f] || undefined)
      await this.keepRoutes((r) => {
        const { [p.place]: _, [machine]: __, ...places } = r.places
        return {
          places: p.alias === null ? places : { ...places, [machine]: p.alias },
          hosts: [...new Set([...r.hosts, ...(p.alias && p.alias !== ORCA ? [p.alias] : [])])]
        }
      })
      if (p.alias === ORCA) await this.keepKey(machine, `${ORCA}${machine}`)
      const key = this.keyOf(p.place)
      if (p.alias && !this.routes.hosts.includes(key)) await this.keepRoutes((r) => ({ hosts: [...r.hosts, key] }))
      for (const place of this.found.keys()) if (this.machine(place) === machine) this.found.delete(place)
      if (was !== this.wayTo(p.place)) {
        this.sessions.closeWhere(here)
        // Only what goes out from there; the others stay as they are.
        this.unlead((at, _, s) => this.machine(at) === machine && !s.direct && fromThere(s.kind))
      }
      await this.find(p.place, 0)
      this.host.post('sources', {})
    },
    /** Signs in to a host of ~/.ssh/config, or opens the terminal of Orca. */
    'route.test': async (p: { place: string; alias: string; secrets?: Secrets }) => {
      const t = await openTunnel(
        [p.alias === ORCA ? await this.terminalAt(p.place) : await this.legTo(p.alias, p.secrets)],
        { host: '127.0.0.1', port: 0 },
        this.hostKeys,
        15000
      )
      t.close()
    },
    /** Reads .env files of local workspaces for connection URLs. Runs only when asked. */
    'ds.detect': async (p: { project?: string; place?: string } = {}) => {
      const out: { source: Partial<DataSource>; password?: string; from: string }[] = []
      // The localhost in those files is not the one of another machine.
      if (p.place) return out
      for (const w of (await this.host.workspaces()).filter(
        (x) => x.local && (!p.project || (x.project && this.projects.here(x.project).key === p.project))
      )) {
        const names = (await readdir(w.path).catch(() => [])).filter(
          (n) => /^\.env(\.|$)|^database\.url$/.test(n) && !/example|sample/.test(n)
        )
        for (const n of names)
          for (const line of (await readFile(join(w.path, n), 'utf8').catch(() => '')).split('\n')) {
            const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.+?)\s*$/.exec(line),
              u = m && parseUrl(m[2]!)
            if (u) out.push({ ...u, from: `${w.name}/${n} · ${m![1]}` })
          }
      }
      return out.slice(0, 100)
    },
    /** Hosts of ~/.ssh/config to pick from. */
    'ssh.hosts': async () =>
      (await sshHosts()).map((h) => ({
        alias: h.alias,
        host: h.host,
        port: h.port,
        user: h.user,
        keys: h.keys,
        jump: h.jump,
        ...(h.ignoreHostKey ? { ignoreHostKey: true } : {}),
        ...(h.proxyCommand ? { unsupported: 'ProxyCommand' } : {})
      })),
    'jdbc.missing': async (p: { preset: string }) => missingJars(p.preset),
    'jdbc.download': async (p: { preset: string }) =>
      this.job(async (job) => {
        await downloadJars(p.preset, (s) => this.progress(job, s))
      }).id,

    // ---- explorer --------------------------------------------------------
    // `fresh`: somebody asked to read it again, and with it what is kept of the structure.
    'tree.catalogs': async (p: { ds: string; fresh?: boolean }) => {
      if (p.fresh) {
        this.structures.outdate(p.ds)
        this.host.post('structure', { ds: p.ds })
      }
      return this.meta(p.ds, undefined, async (c, d) => (d.catalogs ? this.chosen(p.ds, await d.catalogs(c)) : []))
    },
    'tree.schemas': async (p: { ds: string; catalog?: string; fresh?: boolean }) => {
      if (p.fresh) this.structures.outdate(p.ds)
      const l = await this.meta(p.ds, p.catalog, async (c, d) => (d.catalogs ? d.schemas(c) : this.chosen(p.ds, await d.schemas(c))))
      if (p.fresh) this.host.post('structure', { ds: p.ds, ...(p.catalog ? { catalog: p.catalog } : {}), schemas: l })
      this.learn(p.ds, p.catalog, l, p.fresh)
      return l
    },
    'tree.objects': async (p: { ds: string; catalog?: string; schema: string; fresh?: boolean }) => {
      if (p.fresh) {
        this.structures.outdate(p.ds, p)
        this.learn(p.ds, p.catalog, [{ name: p.schema, current: true }], true)
      }
      return this.meta(p.ds, p.catalog, (c, d) => d.objects(c, p.schema))
    },
    'tree.table': (p: { ds: string; ref: ObjRef }) =>
      this.meta(p.ds, p.ref.catalog, async (c, d) => (await d.describe(c, p.ref.schema ?? '', p.ref.name))[0] ?? null),
    'tree.model': async (p: { ds: string; catalog?: string; schema: string }): Promise<TableInfo[]> => {
      const w = await this.placed(p.ds, p.catalog, p.schema),
        theirs = this.reading.get(this.readAs(w)),
        tables = this.readSchema(w),
        // Of the same session it is as if it had asked itself.
        shared = tables === theirs?.tables && theirs.purpose !== 'meta'
      try {
        return await tables
      } catch (e: any) {
        // Who disconnects ends it for everybody, and nobody connects again for it. What went wrong on another connection may work on this one.
        if (!shared || this.stopped || e.code === 'CLOSED') throw e
        return this.describe(p.ds, p.catalog, p.schema)
      }
    },
    /** The same as it was read last, without asking the database. `have`: the time of the one that is there already, which then comes without its tables. */
    'tree.kept': async (p: {
      ds: string
      catalog?: string
      schema: string
      have?: number
    }): Promise<{ at: number; old: boolean; tables?: TableInfo[] } | null> => {
      // Before it is known what leads there, nothing is known of what is there.
      await this.found.get(placeIn(p.ds))?.done
      const w = await this.whereIs(p.ds, p.catalog, p.schema)
      if (w.way === undefined) return null
      this.led(p.ds, p.catalog, w.way)
      const k = await this.structures.get(w)
      return k ? { at: k.at, old: k.old, ...(k.at === p.have ? {} : { tables: k.tables }) } : null
    },
    /** Something in the database was changed, in whichever schema: what is shown of it is read again, the rest when it is used. */
    'tree.changed': async (p: { ds: string }) => {
      this.structures.outdate(p.ds)
      this.host.post('structure', { ds: p.ds })
    },
    ddl: (p: { ds: string; ref: ObjRef }) =>
      this.meta(p.ds, p.ref.catalog, async (c, d) => {
        const own = await d.ddl?.(c, p.ref),
          { kind } = this.source(p.ds)
        if (own) return own
        if (p.ref.kind !== 'table' && p.ref.kind !== 'collection')
          return `-- ${DIALECTS[kind].label}: no definition available for this ${p.ref.kind}`
        // Names are written with their schema then, and mean the same elsewhere.
        const path = /^(postgres|greenplum)$/.test(written(kind))
          ? (await query(c, "SELECT current_setting('search_path') AS p, set_config('search_path', 'pg_catalog', false) AS x"))[0]?.['p']
          : undefined
        try {
          const t = (await d.describe(c, p.ref.schema ?? '', p.ref.name))[0]
          if (!t) throw new DbError(`${p.ref.name} was not found`)
          const sql = (await definition(c, kind, p.ref.schema ?? '', t)).map((s) => s + ';').join('\n\n')
          return t.unknown ? `-- Could not be read: ${unreadOf(t)}.\n${sql}` : sql
        } finally {
          if (path !== undefined) await query(c, `SELECT set_config('search_path', ${literal('postgres', path)}, false) AS x`)
        }
      }),

    // ---- console ---------------------------------------------------------
    'exec.start': async (p: {
      ds: string
      catalog?: string
      schema?: string
      session: string
      statements: StatementInput[]
      maxRows: number
      keepGoing?: boolean
      /** What to notify with when it took long and nobody saw it end. */
      tell?: { ok: string; bad: string }
    }) => {
      const source = this.source(p.ds),
        s = this.sessions.get(p.ds, p.catalog, `c:${p.session}`),
        began = Date.now()
      for (const x of p.statements) guard(source, x.text)
      const all = p.statements.flatMap((x) => Array.from({ length: x.repeat ?? 1 }, () => x))
      let mine = false,
        /** What runs now is there for good once it is done. */ saving = false
      const job = this.job(
        (j) =>
          s
            .use(
              async (conn) => {
                for (const [i, x] of all.entries()) {
                  if (j.cancelled) throw new DbError('Cancelled')
                  j.state.current = i
                  const t0 = performance.now(),
                    out: StatementResult = { sql: x.text, ms: 0 }
                  j.state.statements.push(out)
                  let stored: ReturnType<Results['create']> | undefined,
                    back = false
                  const finish = () => {
                    if (stored)
                      out.result = { id: stored.id, columns: stored.columns, rowCount: stored.rows.length, truncated: stored.truncated }
                  }
                  try {
                    if (
                      !/^\s*(begin|start\s|commit|rollback|end|abort)\b/i.test(stripLeading(x.text, familyOf(source.kind))) ||
                      familyOf(source.kind) === 'oracle'
                    )
                      await s.ensureTx(conn)
                    saving =
                      !classify(x.text, source.kind).read &&
                      (!s.inTx || !holds(x.text, source.kind) || /^(commit|end)\b/i.test(stripLeading(x.text, familyOf(source.kind))))
                    // A stop meets Oracle just as the statement is done, and nothing tells: in a transaction it would stay.
                    if (s.inTx && written(source.kind) === 'oracle' && takesBack(x.text)) {
                      await conn.run('SAVEPOINT odbt_statement', quiet).catch((e) => {
                        // Nothing of it was begun.
                        e.lost = false
                        throw e
                      })
                      back = true
                      if (j.cancelled) throw new DbError('Cancelled')
                    }
                    if (j.cancelled) throw new DbError('Cancelled')
                    const info = await conn.run(
                      x.text,
                      {
                        columns: (c) => {
                          // A procedure can return several sets; each gets its own entry.
                          if (stored) {
                            finish()
                            j.state.statements.push({ sql: x.text, ms: 0, result: out.result! })
                            delete out.result
                          }
                          stored = this.results.create(c)
                        },
                        rows: (r) => {
                          const room = p.maxRows - stored!.rows.length
                          if (r.length > room) {
                            stored!.truncated = true
                            r = r.slice(0, room)
                          }
                          if (!this.results.push(stored!, r)) stored!.truncated = true
                          finish()
                          this.wake(j)
                          return !stored!.truncated && !j.cancelled
                        }
                      },
                      { maxRows: p.maxRows + 1, ...(x.params?.length ? { params: x.params } : {}) }
                    )
                    finish()
                    Object.assign(
                      out,
                      info.affected !== undefined ? { affected: info.affected } : {},
                      info.messages ? { messages: info.messages } : {}
                    )
                    s.noteTx(x.text, conn)
                    if (!classify(x.text, source.kind).read) this.forgetShapes(p.ds)
                    // USE and SET search_path move the default away from the one picked in the toolbar.
                    if (/^\s*(use|set|alter\s+session)\b/i.test(x.text)) s.forgetSchema()
                  } catch (e: any) {
                    if (back && j.cancelled && conn.open) {
                      // It may have committed on its way.
                      e.lost = !(await wentBack(conn, 'ROLLBACK TO SAVEPOINT odbt_statement'))
                    }
                    s.askTx(conn)
                    // One that was stopped by the end of its connection may have been saving.
                    const stopped = j.cancelled && (!doubtful(e, conn) || !(saving || s.inTx))
                    out.error = stopped ? 'Cancelled' : e.message
                    if (e.pos) out.errorPos = e.pos
                    const theirs = !stopped && theirsOf(e)
                    if (theirs) out.theirs = theirs
                    // In a transaction that went with its connection, what comes next is told so. One that is still open may have it.
                    if (doubtful(e, conn) && e.code !== 'FORCED' && (saving || (conn.open && s.inTx))) out.error += UNSURE
                  }
                  saving = false
                  out.ms = Math.round(performance.now() - t0)
                  this.remember({
                    at: Date.now(),
                    ds: baseId(p.ds),
                    dsName: source.name,
                    sql: x.text.slice(0, 20000),
                    ms: out.ms,
                    ok: !out.error,
                    ...(out.result ? { rows: out.result.rowCount } : out.affected !== undefined ? { rows: out.affected } : {})
                  })
                  this.wake(j)
                  if (out.error && (!p.keepGoing || j.cancelled)) {
                    // Or everything after this would be read and not run, without a word.
                    if (written(source.kind) === 'sqlserver' && /\bset\s+noexec\s+on\b/i.test(x.text))
                      await conn.run('SET NOEXEC OFF', quiet).catch(() => {})
                    if (unsettled(all.slice(0, i).map((y) => stripLeading(y.text, familyOf(source.kind)))))
                      out.error +=
                        '\nThe statements before changed settings of this session, such as foreign key checks or the time zone, and stopped before they were set back. Disconnect before you go on.'
                    break
                  }
                }
                j.state.inTransaction = s.inTx
              },
              p.schema,
              () => {
                mine = true
              }
            )
            .catch((e) => {
              // Its connection was closed by somebody.
              throw saving && e.code === 'CLOSED' ? unsure(e) : e
            })
            .finally(() => {
              mine = false
            }),
        async () => {
          if (mine) await s.cancel()
        }
      )
      job.state.total = all.length
      const j = this.jobs.get(job.id)!
      if (p.tell)
        void j.ended.then(() => {
          const ms = Date.now() - began
          if (j.cancelled || ms < this.longMs) return
          // Time for the page to say that it is being looked at.
          setTimeout(() => {
            const bad = !!j.state.error || j.state.statements.some((x) => x.error)
            if (!j.seen && !this.stopped) this.host.notify(bad ? p.tell!.bad : p.tell!.ok, `${source.name} · ${clock(ms)}`)
          }, 1500)
        })
      return job.id
    },
    'tx.mode': async (p: { ds: string; catalog?: string; session: string; mode: TxMode; isolation?: string }) => {
      const s = this.sessions.get(p.ds, p.catalog, `c:${p.session}`)
      if (p.mode === 'auto' && s.inTx) throw new DbError('Commit or roll back first', { code: 'IN_TX' })
      if (p.isolation && !/^(READ UNCOMMITTED|READ COMMITTED|REPEATABLE READ|SERIALIZABLE)$/.test(p.isolation))
        throw new DbError('Unknown isolation level')
      s.mode = p.mode
      s.isolation = p.isolation
      // The others that share it have to know.
      this.host.post('connections', this.sessions.stats())
    },
    /** To stop it is to end its connection: no database takes a commit back. */
    'tx.finish': async (p: { ds: string; catalog?: string; session: string; how: 'commit' | 'rollback'; run?: string }) => {
      const s = this.sessions.get(p.ds, p.catalog, `c:${p.session}`),
        turn = new Turn()
      await this.stoppable(p.run, () => turn.stop(() => s.giveUp()), turn.or(s.finish(p.how, turn.come)))
    },
    'session.state': async (p: { ds: string; catalog?: string; session: string }) => {
      const s = this.sessions.peek(p.ds, p.catalog, `c:${p.session}`)
      return {
        connected: !!s?.connected,
        inTx: !!s?.inTx,
        isolation: s?.isolation,
        mode: s?.mode ?? firstMode(this.source(p.ds), `c:${p.session}`),
        epoch: this.epoch
      }
    },
    'session.close': async (p: { session: string }) => {
      this.sessions.closeWhere((_d, _c, x) => x === `c:${p.session}`)
      this.kept.delete(p.session)
    },
    'result.page': async (p: { id: string; offset: number; limit: number }) => {
      const r = this.results.get(p.id),
        t = trimPage(r.rows.slice(p.offset, p.offset + Math.min(p.limit, 2000)))
      return { rows: t.rows, cut: t.cut }
    },
    'result.cell': async (p: { id: string; row: number; col: number }) => this.results.get(p.id).rows[p.row]?.[p.col] ?? null,
    'result.find': (p: { id: string; text: string }) => this.results.find(p.id, p.text, 20_000),
    /** The table whose rows a result shows, when they can be edited there: found where the query ran, as its name may stand for another table elsewhere. */
    'result.table': (p: {
      ds: string
      catalog?: string
      session: string
      schema?: string
      sql: string
      columns: string[]
    }): Promise<EditableResult | null> => {
      const s = this.source(p.ds),
        q = plainSelect(p.sql, s.kind)
      // A session that has ended is not begun again for this: what it was led to is gone with it.
      if (!q || s.readOnly || !editsResults(s.kind) || !this.sessions.peek(p.ds, p.catalog, `c:${p.session}`)?.connected)
        return Promise.resolve(null)
      const session = this.sessions.get(p.ds, p.catalog, `c:${p.session}`)
      return session.use(async (c, d) => {
        const at = await aside(session, c, s.kind, () => whereIs(c, s.kind, q)),
          info = at && (await aside(session, c, s.kind, () => d.describe(c, at.schema, at.name)))[0]
        if (!info || info.kind !== 'table') return null
        const all = info.columns.filter((x) => !x.invisible),
          of = (n: string) => info.columns.find((x) => x.name === n) ?? info.columns.find((x) => x.name.toLowerCase() === n.toLowerCase()),
          names = q.columns.flatMap((x) => (x === '*' ? all.map((y) => y.name) : [x === undefined ? null : (of(x)?.name ?? null)])),
          key = keyOf(info)
        // Not what it was taken for.
        if (names.length !== p.columns.length) return null
        // The same column twice could be given two values.
        const once = names.map((n, i) => (n !== null && names.indexOf(n) === i ? n : null))
        if (!key.length || !key.every((k) => once.includes(k))) return null
        return {
          ref: { ...(p.catalog ? { catalog: p.catalog } : {}), schema: info.schema ?? at!.schema, name: info.name, kind: 'table' as const },
          key,
          columns: once.map((n) => {
            const x = n === null ? undefined : info.columns.find((y) => y.name === n)
            return x && !x.generated ? { name: x.name, type: x.type, kind: kindOfType(baseType(x), s.kind), nullable: x.nullable } : null
          }),
          keyAt: key.map((k) => once.indexOf(k))
        }
      }, p.schema)
    },
    'result.drop': async (p: { ids: string[] }) => {
      for (const id of p.ids) this.results.drop(id)
    },
    plan: async (p: { ds: string; catalog?: string; schema?: string; session: string; sql: string; analyze: boolean }) => {
      const source = this.source(p.ds),
        read = classify(p.sql, source.kind).read
      if (p.analyze && !read && !isPg(source.kind)) throw new DbError('This would run the statement for real; use Explain Plan')
      if (p.analyze) guard(source, p.sql)
      const session = this.sessions.get(p.ds, p.catalog, `c:${p.session}`)
      return session.use(async (c, d) => {
        const { explain } = d
        if (!explain) throw new DbError(`${DIALECTS[source.kind].label} has no plan to show here`)
        if (!p.analyze || read) return aside(session, c, source.kind, () => explain(c, p.sql, p.analyze))
        // EXPLAIN ANALYZE runs the statement; a savepoint would do too, but an own transaction cannot leak.
        if (session.inTx) throw new DbError('Commit or roll back before analysing a statement that writes')
        await c.begin!()
        try {
          return await explain(c, p.sql, true)
        } finally {
          await c.rollback!()
        }
      }, p.schema)
    },

    // ---- jobs ------------------------------------------------------------
    /** Answers when something changed, at the latest after 20 seconds. */
    'job.wait': async (p: { id: string; seen?: number }) => {
      const j = this.jobs.get(p.id)
      if (!j) throw new DbError('This job is unknown; the database worker may have restarted', { code: 'NO_JOB' })
      if (!j.state.done) await within(new Promise<void>((ok) => j.wake.push(ok)), 20000)
      return j.state
    },
    /** Somebody watched it end. */
    'job.seen': async (p: { id: string }) => {
      const j = this.jobs.get(p.id)
      if (j) j.seen = true
    },
    /** Resolves to whether it has ended. A second time, some seconds later, ends its connection. */
    'job.cancel': async (p: { id: string }): Promise<boolean> => {
      const j = this.jobs.get(p.id)
      if (!j || j.state.done) return true
      j.cancelled = true
      for (const l of j.opening) l.cut()
      if (j.stopping && Date.now() - j.stopping > 3000) for (const o of j.live) o.cut()
      j.stopping ??= Date.now()
      await within(j.cancel(), 5000)
      await within(j.ended, 3100)
      return j.state.done
    },

    // ---- table data ------------------------------------------------------
    'data.page': (p: PageRequest & { ds: string; run?: string }) =>
      this.read(p, (c, d, going) => this.page(this.source(p.ds), c, d, p, going)),
    /** Ends a read, an edit, a commit or an import, also one that waits for its turn. The others on the same connection go on. False when it goes on, too, as an open transaction could be lost with it; `force` says to do it all the same. */
    'data.stop': async (p: { run: string; force?: boolean }): Promise<boolean> => (await this.stops.get(p.run)?.(p.force)) ?? true,
    'data.count': (p: { ds: string; ref: ObjRef; where?: string; run?: string }) =>
      this.read(p, async (c, d) => {
        const s = this.source(p.ds)
        if (s.kind === 'mongodb')
          return countOf(
            await query(c, `use ${p.ref.schema}`).then(() =>
              query(c, `${mongoColl(p.ref.name)}.countDocuments(${p.where?.trim() || '{}'})`)
            )
          )
        if (s.kind === 'redis') return null
        if (p.where) checkFragment(s, p.where)
        const from =
          s.kind === 'couchbase'
            ? p.ref
                .schema!.split('.')
                .map((x) => quoteId('couchbase', x))
                .join('.') +
              '.' +
              quoteId('couchbase', p.ref.name) +
              ' AS d'
            : tableOf(s.kind, p.ref)
        if (d.count) return d.count(c, p.ref, p.where?.trim() || undefined)
        return countOf(
          await query(
            c,
            // ClickHouse lets a condition see the alias, and a column may be called n.
            `SELECT COUNT(*) AS odbt_n FROM ${from}${p.where?.trim() ? ` WHERE ${p.where.trim()}${isCql(s.kind) ? ' ALLOW FILTERING' : ''}` : ''}`
          )
        )
      }),
    /** The values of a column and how often each is there, the most frequent first. */
    'data.values': (p: { ds: string; ref: ObjRef; column: Column; where?: string; run?: string }) =>
      this.read(p, async (c) => {
        const s = this.source(p.ds),
          q = countedBy(s.kind, p.column),
          out: { value: Cell; count: number }[] = []
        if (!q) throw new DbError('The values of this column cannot be counted')
        if (p.where) checkFragment(s, p.where)
        const sql = `SELECT ${q}, COUNT(*) AS odbt_n FROM ${tableOf(s.kind, p.ref)}${p.where?.trim() ? ` WHERE ${p.where.trim()}` : ''} GROUP BY ${q}`
        await c.run(
          paginate(s.kind, sql, `COUNT(*) DESC, ${q}`, 0, VALUES + 1),
          {
            columns() {},
            rows: (l) => {
              for (const r of l) out.push({ value: r[0] ?? null, count: Number(r[1]) })
              return true
            }
          },
          { maxRows: VALUES + 1 }
        )
        return { values: out.slice(0, VALUES), more: out.length > VALUES }
      }),
    /** What the enumerated types of a table allow, by column. The other databases have it in the name of the type. */
    'data.enums': (p: { ds: string; ref: ObjRef }): Promise<Record<string, string[]>> =>
      this.sessions.get(p.ds, p.ref.catalog, 'data').use(async (c) => {
        const out: Record<string, string[]> = {}
        if (isPg(this.source(p.ds).kind))
          for (const r of await tryQuery(
            c,
            `SELECT a.attname AS c, e.enumlabel AS v FROM pg_attribute a JOIN pg_class r ON r.oid = a.attrelid JOIN pg_namespace n ON n.oid = r.relnamespace
              JOIN pg_type t ON t.oid = a.atttypid JOIN pg_enum e ON e.enumtypid = CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE t.oid END
              WHERE n.nspname = $1 AND r.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum, e.enumsortorder`,
            [p.ref.schema ?? 'public', p.ref.name]
          ))
            (out[r['c']] ??= []).push(r['v'])
        return out
      }),
    /** How a table was last looked at: the widths of its columns, those that are hidden or stay in sight, and its filters. */
    'look.get': async (p: { ds: string; ref: ObjRef }): Promise<TableLook> => this.looks[lookKey(p)]?.look ?? {},
    'look.set': async (p: { ds: string; ref: ObjRef; look: TableLook }) => {
      const key = lookKey(p),
        l = Object.entries({ ...this.looks, [key]: { at: Date.now(), look: { ...this.looks[key]?.look, ...p.look } } })
      this.looks = Object.fromEntries(l.sort(([, a], [, b]) => b.at - a.at).slice(0, 300))
      await this.host.storage.set('looks', this.looks)
    },
    'data.cell': (p: { ds: string; ref: ObjRef; key: Record<string, Cell>; column: string; type?: string }) =>
      this.sessions.get(p.ds, p.ref.catalog, 'data').use(async (c, d) => {
        const s = this.source(p.ds)
        if (d.cell) return d.cell(c, p.ref, p.key, p.column, p.type)
        if (s.kind === 'couchbase') {
          const where = `META(d).id = ${JSON.stringify(p.key['_id'])}`
          const r = await d.browse!(c, p.ref, { offset: 0, limit: 1, where })
          return r.rows[0]?.[r.columns.findIndex((x) => x.name === p.column)] ?? null
        }
        const info = (await d.describe(c, p.ref.schema ?? '', p.ref.name))[0],
          types = Object.fromEntries((info?.columns ?? []).map((x) => [x.name, baseType(x)]))
        const b = changeSql(s.kind, p.ref, { type: 'delete', key: p.key }, types, d.params)
        let value: Cell = null
        await c.run(
          `SELECT ${quoteId(s.kind, p.column)} ${b.sql.replace(/^DELETE /, '')}`,
          {
            columns() {},
            rows: (r) => {
              value = r[0]?.[0] ?? null
              return true
            }
          },
          { params: b.params }
        )
        return value
      }),
    /** `types` are those of the page the edits were made on. */
    'data.changes': (p: {
      ds: string
      ref: ObjRef
      changes: RowChange[]
      types?: Record<string, string>
      dryRun?: boolean
      /** The console they are made in, so that they go into its transaction. */ session?: string
      run?: string
    }) => this.changes(p),

    // ---- transfer --------------------------------------------------------
    'export.start': async (p: {
      ds: string
      name: string
      from:
        | { type: 'table'; ref: ObjRef; where?: string; orderBy?: string }
        | { type: 'result'; id: string; rows?: number[] }
        | { type: 'rows'; columns: Column[]; rows: Cell[][] }
        | { type: 'sql'; sql: string; catalog?: string; schema?: string }
        | { type: 'dump'; catalog?: string; schema: string; tables?: string[]; ddl: boolean; data: boolean; empty: boolean }
      options: Omit<ExportOptions, 'kind'>
    }) => {
      const source = this.source(p.ds),
        f = p.from
      if (f.type === 'sql') guard({ ...source, readOnly: true }, f.sql)
      return this.job(async (j) => {
        const file = await this.files.create(p.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')),
          out = new Out(file.path)
        const sink = fileSink(out, { ...p.options, kind: source.kind }, (n) => {
          this.progress(j, String(n))
          if (j.cancelled) throw new DbError('Cancelled')
        })
        try {
          if (f.type === 'rows') {
            sink.columns(f.columns)
            await sink.rows(f.rows)
          } else if (f.type === 'result') {
            const r = this.results.get(f.id),
              rows = f.rows ? f.rows.map((i) => r.rows[i]!).filter(Boolean) : r.rows
            sink.columns(r.columns)
            for (let i = 0; i < rows.length; i += 1000) await sink.rows(rows.slice(i, i + 1000))
          } else {
            // A connection of its own: a long export must not hold up the grids.
            const catalog = f.type === 'table' ? f.ref.catalog : f.catalog
            const o = await this.own(j, source, catalog)
            try {
              if (f.type === 'dump')
                await dump(o.conn, o.driver, source, f.schema, f.tables, f, out, (s) => {
                  this.progress(j, s)
                  if (j.cancelled) throw new DbError('Cancelled')
                })
              else if (f.type === 'table' && o.driver.browse) {
                // One set of columns has to fit every page, and only the last page completes it: rows wait in a file.
                const wait = await this.files.create('rows'),
                  hold = new Out(wait.path)
                let columns: Column[] = [],
                  more = true,
                  n = 0
                try {
                  for (let offset = 0; more; offset += 1000) {
                    if (j.cancelled) throw new DbError('Cancelled')
                    const r = await o.driver.browse(o.conn, f.ref, {
                      offset,
                      limit: 1000,
                      ...(f.where ? { where: f.where } : {}),
                      ...(f.orderBy ? { orderBy: f.orderBy } : {})
                    })
                    for (const c of r.columns) if (!columns.some((x) => x.name === c.name)) columns = [...columns, c]
                    const at = r.columns.map((c) => columns.findIndex((x) => x.name === c.name))
                    await hold.write(
                      r.rows
                        .map((x) => {
                          const y: Cell[] = []
                          x.forEach((v, i) => {
                            y[at[i]!] = v
                          })
                          return JSON.stringify(y) + '\n'
                        })
                        .join('')
                    )
                    more = r.hasMore && r.rows.length > 0
                    this.progress(j, String((n += r.rows.length)))
                  }
                  await hold.end()
                  sink.columns(columns)
                  let batch: Cell[][] = []
                  for await (const line of createInterface({ input: createReadStream(wait.path), crlfDelay: Infinity })) {
                    const r = JSON.parse(line) as Cell[]
                    batch.push(columns.map((_, i) => r[i] ?? null))
                    if (batch.length >= 1000) {
                      await sink.rows(batch)
                      batch = []
                    }
                  }
                  if (batch.length) await sink.rows(batch)
                } finally {
                  await hold.end().catch(() => {})
                  await this.files.drop(wait.id)
                }
              } else {
                if (f.type === 'sql' && f.schema && o.conn.use) await o.conn.use(f.schema)
                const table = f.type === 'table' ? (await o.driver.describe(o.conn, f.ref.schema ?? '', f.ref.name))[0] : undefined
                const sql = f.type === 'sql' ? f.sql : exportSelect(source, table, f)
                sink.identity = !!table?.columns.some((c) => c.auto)
                sink.table = table
                const writable = p.options.format.startsWith('sql-')
                  ? (table?.columns
                      .filter((c) => c.generated || (numbered(c) && p.options.skipAuto && /^sql-(insert|rows)$/.test(p.options.format)))
                      .map((c) => c.name) ?? [])
                  : []
                const exact = { written: p.options.format.startsWith('sql-') }
                if (!writable.length) await o.conn.run(sql, sink, exact)
                else {
                  let keep: number[] = []
                  await o.conn.run(
                    sql,
                    {
                      columns: (c) => {
                        keep = c.map((_, i) => i).filter((i) => !writable.includes(c[i]!.name))
                        sink.columns(keep.map((i) => c[i]!))
                      },
                      rows: (r) => sink.rows(r.map((x) => keep.map((i) => x[i]!)))
                    },
                    exact
                  )
                }
              }
            } finally {
              await shut(o)
            }
          }
          await sink.finish()
          return { file: file.id, name: p.name, size: await out.end() }
        } catch (e) {
          await out.end().catch(() => {})
          await this.files.drop(file.id)
          throw e
        }
      }).id
    },
    'file.read': (p: { id: string; offset: number; length: number }) => this.files.read(p.id, p.offset, p.length),
    'file.downloads': (p: { id: string }) => this.files.toDownloads(p.id),
    'file.drop': (p: { id: string }) => this.files.drop(p.id),
    /** Takes a file in pieces. */
    'file.put': async (p: { id?: string; data: string }) => {
      const id = p.id ?? (await this.files.create('')).id
      await this.files.append(id, Buffer.from(p.data, 'base64'))
      return id
    },
    /** Runs an SQL file on a connection of its own, so that nothing it sets stays. */
    'script.start': async (p: { ds: string; catalog?: string; schema?: string; file: string; keepGoing?: boolean }) => {
      const source = this.source(p.ds)
      if (source.readOnly) throw new DbError('This data source is read-only', { code: 'READ_ONLY' })
      return this.job(async (j) => {
        try {
          const { path } = this.files.at(p.file),
            { size } = await stat(path),
            o = await this.own(j, source, p.catalog)
          try {
            if (p.schema && o.conn.use) await o.conn.use(p.schema)
            let text: TextDecoder | undefined,
              read = 0
            const bytes = isMy(source.kind)
            const script = new Script(o.conn, source.kind, {
              ...(p.keepGoing ? { optional: /^/ } : {}),
              ...(bytes ? { edit: (s) => (text ? s : fromBytes(s)) } : {}),
              step: () => {
                this.progress(j, `${Math.floor((read / size) * 100)}% · ${script.statements}`)
                if (script.statements) j.stays = `\nThe ${script.statements} statements before this were run.`
                if (j.cancelled) throw new DbError('Cancelled')
              }
            })
            for await (const b of createReadStream(path, { highWaterMark: 1 << 18 }) as AsyncIterable<Buffer>) {
              const wide = b[0] === 0xff && b[1] === 0xfe
              if (!read && (wide || !bytes)) text = new TextDecoder(wide ? 'utf-16le' : 'utf-8', { fatal: true })
              read += b.length
              await script.write(text ? utf8(text, b) : b.toString('latin1'))
            }
            await script.write(text ? utf8(text) : '')
            await script.end()
            return { statements: script.statements, failed: script.failed }
          } finally {
            this.forgetShapes(p.ds)
            await shut(o)
          }
        } finally {
          await this.files.drop(p.file)
        }
      }).id
    },
    /** Its `run` stops it until it is over, whatever part of it is on its way. */
    'import.open': async (p: { ds: string; ref: ObjRef; columns: string[]; create?: TableInfo; truncate?: boolean; run?: string }) => {
      const source = this.source(p.ds)
      if (source.readOnly) throw new DbError('This data source is read-only', { code: 'READ_ONLY' })
      const i = new Import(),
        id = p.run ?? randomUUID()
      this.stops.set(id, i.stop)
      try {
        const { conn, driver } = await i.connect(this.connect(source, p.ref.catalog, undefined, i.line))
        await i.step(async () => {
          if (p.create)
            for (const s of createTable(source.kind, p.create)) {
              i.going()
              await conn.run(s, quiet).catch((e) => {
                throw !i.made && doubtful(e, conn) ? unsure(e) : e
              })
              i.made = `DROP TABLE ${qualify(source.kind, p.create)}`
            }
          const info = (await driver.describe(conn, p.ref.schema ?? '', p.ref.name))[0]
          if (!info && !driver.browse) throw new DbError(`${p.ref.name} was not found`)
          const columns = p.columns.map((name): Column => {
            const c = info?.columns.find((x) => x.name === name)
            if (!c && !driver.browse) throw new DbError(`Column ${name} was not found`)
            const type = c ? baseType(c) : 'text'
            return { name, type, kind: kindOfType(type, source.kind) }
          })
          i.writer = new RowWriter(conn, driver, source.kind, p.ref, columns, info, i.going)
          i.tx = hasTx(source) && !!conn.begin
          i.going()
          if (i.tx) await conn.begin!()
          i.going()
          // DELETE, not TRUNCATE: it can still be undone when a later row fails.
          // CQL has no DELETE for a whole table, and nothing to undo it with either.
          if (p.truncate)
            await conn.run(isCql(source.kind) ? truncateTable(source.kind, p.ref) : `DELETE FROM ${qualify(source.kind, p.ref)}`, quiet)
        })
        this.imports.set(id, i)
        return { id, transactional: i.tx }
      } catch (e) {
        this.stops.delete(id)
        if (i.o) {
          if (i.made) await i.o.conn.run(i.made, quiet).catch(() => {})
          await shut(i.o)
        }
        throw e
      }
    },
    'import.rows': async (p: { id: string; rows: Cell[][] }) => {
      const i = this.imports.get(p.id)
      if (!i) throw new DbError('This import has ended')
      const step = i.tail.then(() => i.step(() => i.writer.write(p.rows)))
      i.tail = step.catch(() => {})
      try {
        await step
      } catch (x: any) {
        const e = !i.tx && doubtful(x, i.o!.conn) ? unsure(x) : x
        await this.endImport(p.id, false).catch(() => {})
        throw around(e, e.message + (i.tx ? '\nNothing was saved.' : `\n${i.writer.written} rows before this were saved.`))
      }
      return i.writer.written
    },
    'import.close': async (p: { id: string; commit: boolean }) => this.endImport(p.id, p.commit),
    /** What a copy would be like: a type for each column, and how much there is to take along. */
    'copy.plan': async (p: { from: { ds: string; ref: ObjRef }; to: { ds: string; ref: ObjRef }; create: boolean }) => {
      const a = this.source(p.from.ds).kind,
        b = this.source(p.to.ds).kind,
        { ref } = p.from,
        [table, triggers] = await this.meta(p.from.ds, ref.catalog, async (c, d) => [
          (await d.describe(c, ref.schema ?? '', ref.name))[0],
          (await d.objects(c, ref.schema ?? '')).filter((x) => x.kind === 'trigger' && x.detail === ref.name).length
        ])
      if (!table) throw new DbError(`${ref.name} was not found`)
      const near = translateTable(table, a, b, p.to.ref).columns,
        // Any column fits where the rows have no fixed shape, and DynamoDB fixes no more than its key.
        free = !p.create && (!DIALECTS[b].editStructure || b === 'dynamodb'),
        there =
          p.create || free
            ? undefined
            : (
                await this.meta(p.to.ds, p.to.ref.catalog, (c, d) => d.describe(c, p.to.ref.schema ?? '', p.to.ref.name))
              )[0]?.columns.filter((c) => !c.generated)
      return {
        columns: table.columns.map((c, i) => ({
          name: c.name,
          type: c.type,
          key: !!table.primaryKey?.columns.includes(c.name),
          to: there ? (there.find((x) => x.name.toLowerCase() === c.name.toLowerCase())?.name ?? '') : c.name,
          near: near[i]!.type
        })),
        there: there?.map((c) => ({ name: c.name, type: c.type })),
        free,
        count: { indexes: table.indexes.length, foreignKeys: table.foreignKeys.length, checks: table.checks?.length ?? 0, triggers }
      }
    },
    'copy.start': async (p: {
      from: { ds: string; ref: ObjRef; where?: string }
      to: { ds: string; ref: ObjRef }
      create: boolean
      columns?: ColumnMap[]
      parts?: Part[]
    }) =>
      this.between(p.from.ds, p.from.ref.catalog, p.to.ds, p.to.ref.catalog, async (j, src, dst) => {
        const step = this.stepOf(j),
          { ref } = p.from,
          { ref: to } = p.to,
          parts = p.create ? (p.parts ?? []) : [],
          at = { schema: ref.schema ?? '', to: to.schema ?? '', beside: beside(p.from.ds, ref, p.to.ds, to), whole: false }
        // The statements that made the table say the most. They need what it refers to.
        if (
          p.create &&
          p.parts &&
          !p.columns &&
          !p.from.where &&
          to.name === ref.name &&
          ref.kind === 'table' &&
          complete(parts, src.source.kind, dst.source.kind) &&
          wholeCopy(src.source.kind, dst.source.kind, at.schema, at.to)
        ) {
          const t = (await src.driver.describe(src.conn, at.schema, ref.name))[0],
            there = new Set((await dst.driver.objects(dst.conn, at.to)).map((x) => x.name))
          if (
            t &&
            !t.childOf &&
            !calls(src.source.kind, await src.driver.objects(src.conn, at.schema), [t.name]) &&
            t.foreignKeys.every((f) => f.refTable === t.name || ((f.refSchema ?? at.schema) === at.schema && there.has(f.refTable)))
          ) {
            const { rows, failed } = await this.rebuild(src, dst, at.schema, at.to, [ref.name], true, step),
              more = await addExtras(src, dst, [{ table: t, to }], parts, { ...at, made: true }, step)
            return { rows: rows ?? 0, left: more.left, failed: [...failed, ...more.failed] }
          }
        }
        if (p.create) await addTypes(src, dst, [{ table: (await src.driver.describe(src.conn, at.schema, ref.name))[0]!, to }], at)
        const one = await this.copyTable(src, dst, { ...p.from, map: p.columns, parts, beside: at.beside }, to, p.create, (n) =>
          step(String(n))
        )
        return {
          rows: one.rows,
          ...(p.create && p.parts
            ? await addExtras(src, dst, [{ table: one.table, to, map: p.columns }], parts, at, step)
            : { left: [], failed: [] })
        }
      }),
    /** Tables that are there already are left alone: then nothing is copied at all. */
    'copy.schema': async (p: {
      from: { ds: string; catalog?: string; schema: string }
      to: { ds: string; catalog?: string; schema: string }
      /** All of them, and everything else in the schema, when left out. */
      tables?: string[]
      make: boolean
      data: boolean
      /** All that can go along, when left out. */
      parts?: Part[]
      /** Tables whose columns go elsewhere than to the same name and the nearest type. */
      columns?: Record<string, ColumnMap[]>
    }) =>
      this.between(p.from.ds, p.from.catalog, p.to.ds, p.to.catalog, async (j, src, dst) => {
        const a = src.source.kind,
          b = dst.source.kind,
          { schema } = p.to,
          step = this.stepOf(j),
          parts = p.parts ?? copyParts(a, b)
        const every = await src.driver.objects(src.conn, p.from.schema),
          rows = every.filter((x) => x.kind === 'table' || x.kind === 'collection'),
          names = p.tables ?? rows.map((x) => x.name)
        if (p.make) {
          const sql = createSchema(b, schema)
          if (!sql) throw new DbError(`${DIALECTS[b].label} cannot make a schema from a name alone`)
          const set =
            a === b && isMy(a)
              ? await query(
                  src.conn,
                  'SELECT default_character_set_name AS s, default_collation_name AS c FROM information_schema.schemata WHERE schema_name = ?',
                  [p.from.schema]
                )
              : []
          await dst.conn.run(set[0] ? `${sql} CHARACTER SET ${set[0]['s']} COLLATE ${set[0]['c']}` : sql, quiet)
        } else {
          const there = new Set((await dst.driver.objects(dst.conn, schema)).map((x) => x.name.toLowerCase())),
            both = names.filter((n) => there.has(n.toLowerCase()))
          if (both.length)
            throw new DbError(
              `Already in ${schema || dst.source.name}: ${both.slice(0, 5).join(', ')}${both.length > 5 ? ` (+${both.length - 5})` : ''}. Nothing was copied.`,
              { code: 'EXISTS' }
            )
        }
        const at = { schema: p.from.schema, to: schema, beside: false, whole: !p.tables },
          kind = b === 'mongodb' || b === 'couchbase' ? 'collection' : 'table',
          to = (name: string): ObjRef => ({ ...(schema ? { schema } : {}), name, kind })
        const list: Copied[] = (await src.driver.describe(src.conn, p.from.schema))
          .filter((t) => names.includes(t.name))
          .map((table) => ({ table, to: to(table.name), map: p.columns?.[table.name] }))
        // The statements of the database itself say the most, but those of tables alone lack the functions that triggers call.
        const skip = p.tables
          ? undefined
          : (['views', 'routines'] as const).flatMap((x) => (copyParts(a, b).includes(x) && !parts.includes(x) ? KINDS[x] : []))
        if (
          complete(parts, a, b) &&
          !p.columns &&
          wholeCopy(a, b, p.from.schema, schema) &&
          !((!skip || skip.includes('function')) && calls(a, every, names))
        ) {
          const { failed } = await this.rebuild(src, dst, p.from.schema, schema, p.tables, p.data, step, skip)
          if (skip) return { tables: names.length, left: every.filter((x) => skip.includes(x.kind)).map((x) => x.name), failed }
          const more = await addExtras(src, dst, list, parts, { ...at, made: true }, step)
          return { tables: names.length, left: more.left, failed: [...failed, ...more.failed] }
        }
        await addTypes(src, dst, list, at)
        for (const [i, name] of names.entries()) {
          const where = `${i + 1}/${names.length} ${name}`,
            map = p.columns?.[name]
          if (i) j.stays = `\nThe ${i} tables before it were copied and stay.`
          try {
            await this.copyTable(
              src,
              dst,
              {
                ref: { schema: p.from.schema, name, kind: rows.find((x) => x.name === name)?.kind ?? 'table' },
                rows: p.data,
                map,
                parts,
                among: list
              },
              to(name),
              true,
              (n) => step(`${where}: ${n}`)
            )
          } catch (e: any) {
            throw around(e, `${name}: ${e.message}${i ? `\nThe ${i} tables before it were copied and stay.` : ''}`)
          }
        }
        return { tables: names.length, ...(await addExtras(src, dst, list, parts, at, step)) }
      }),
    /** Where a name is used: foreign keys, and the source text of views, routines and triggers. */
    'usages.start': async (p: { ds: string; catalog?: string; schema: string; name: string }) => {
      const s = this.source(p.ds)
      return this.job(async (j) => {
        const o = await this.own(j, s, p.catalog)
        const hits: { ref: ObjRef; how: 'fk' | 'code'; line?: number; text: string }[] = [],
          base = { ...(p.catalog ? { catalog: p.catalog } : {}), schema: p.schema }
        const word = new RegExp(`(?<![\\p{L}\\p{N}_$#])${p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_$#])`, 'iu')
        try {
          for (const x of await o.driver.describe(o.conn, p.schema))
            for (const f of x.foreignKeys)
              if (f.refTable === p.name)
                hits.push({
                  ref: { ...base, name: x.name, kind: 'table' },
                  how: 'fk',
                  text: `${f.name}: ${f.columns.join(', ')} → ${f.refTable} (${f.refColumns.join(', ')})`
                })
          const objects = (await o.driver.objects(o.conn, p.schema)).filter((x) =>
            [
              'view',
              'matview',
              'function',
              'aggregate',
              'procedure',
              'package',
              'trigger',
              ...(isCql(this.source(p.ds).kind) ? ['type'] : [])
            ].includes(x.kind)
          )
          for (const [i, x] of objects.entries()) {
            if (j.cancelled) throw new DbError('Cancelled')
            this.progress(j, `${i + 1}/${objects.length} ${x.name}`)
            const ref: ObjRef = { ...base, name: x.name, kind: x.kind, ...(x.detail ? { detail: x.detail } : {}) },
              text = await o.driver.ddl?.(o.conn, ref).catch(() => undefined)
            // An object always names itself in its own first line.
            const lines = (text ?? '').split('\n'),
              n = lines.findIndex((l, k) => word.test(k === 0 && x.name === p.name ? l.replace(word, '') : l))
            if (n >= 0) hits.push({ ref, how: 'code', line: n + 1, text: lines[n]!.trim().slice(0, 300) })
          }
        } finally {
          await shut(o)
        }
        return hits
      }).id
    },
    'accounts.list': (p: { ds: string; catalog?: string }) => {
      const k = this.source(p.ds).kind
      if (!hasAccounts(k)) throw new DbError(`${DIALECTS[k].label}: users are not available here`)
      return this.meta(p.ds, p.catalog, (c) => listAccounts(k, c))
    },
    'accounts.grants': (p: { ds: string; catalog?: string; account: Account }) =>
      this.meta(p.ds, p.catalog, (c) => accountGrants(this.source(p.ds).kind, c, p.account)),

    /** How the name of this MySQL database has to be written: as a pattern (false), or as it is (true) with partial_revokes on. Taking a grant back uses the ways it was given. */
    'accounts.plain': (p: { ds: string; catalog?: string; account: Account; schema: string; on: boolean }) =>
      this.meta(p.ds, p.catalog, async (c): Promise<boolean[]> => {
        const k = this.source(p.ds).kind
        if (!isMy(k) || !/[\\_%]/.test(p.schema)) return [false]
        if (p.on) return [Number((await tryQuery(c, 'SELECT @@global.partial_revokes AS v'))[0]?.['v'] ?? 0) === 1]
        const have = (await accountGrants(k, c, p.account)).join('\n'),
          as = [false, true].filter((plain) =>
            have.includes(` ON ${quoteId(k, plain ? p.schema : p.schema.replace(/[\\_%]/g, '\\$&'))}.* `)
          )
        return as.length ? as : [false]
      }),

    /** Compares the rows of two tables by key, in any order and across databases. */
    'datadiff.start': async (p: {
      from: { ds: string; ref: ObjRef; where?: string }
      to: { ds: string; ref: ObjRef; where?: string }
      key?: string[]
    }) => {
      const a = this.source(p.from.ds),
        b = this.source(p.to.ds)
      for (const s of [a, b])
        if (!DIALECTS[s.kind].sql || isCql(s.kind) || ['dynamodb', 'couchbase'].includes(s.kind))
          throw new DbError(`${DIALECTS[s.kind].label}: data cannot be compared here`)
      return this.job(async (j) => {
        const x = await this.own(j, a, p.from.ref.catalog)
        try {
          const y = await this.own(j, b, p.to.ref.catalog)
          try {
            const [ta, tb] = [
              (await x.driver.describe(x.conn, p.from.ref.schema ?? '', p.from.ref.name))[0],
              (await y.driver.describe(y.conn, p.to.ref.schema ?? '', p.to.ref.name))[0]
            ]
            if (!ta || !tb) throw new DbError(`${(ta ? p.to : p.from).ref.name} was not found`)
            // The target's zone: what is written later is written in it.
            if (isMy(a.kind) && isMy(b.kind)) await oneZone(y.conn, x.conn, true)
            const key = p.key?.length ? p.key : keyOf(tb).length ? keyOf(tb) : keyOf(ta)
            // Names meet without case, so ID in one database is id in the other.
            const pairs = tb.columns
              .filter((c) => !c.generated)
              .flatMap((c) => {
                const f = ta.columns.find((z) => z.name === c.name) ?? ta.columns.find((z) => z.name.toLowerCase() === c.name.toLowerCase())
                return f ? [{ to: c, from: f }] : []
              })
            const columns = pairs.map((q): Column => ({ name: q.to.name, type: baseType(q.to), kind: kindOfType(baseType(q.to)) }))
            if (!key.length) throw new DbError('These tables have no key; name the columns that identify a row')
            for (const k of key) if (!columns.some((c) => c.name === k)) throw new DbError(`Column ${k} is not in both tables`)
            const d = new DataDiffer(columns, key, a.kind === 'oracle' || b.kind === 'oracle'),
              read = (...x: Parameters<Service['readSide']> extends [Job, ...infer R] ? R : never) => this.readSide(j, ...x)
            const fit = fitValues(
              a.kind,
              b.kind,
              columns.map((c) => c.type)
            )
            await read(
              b,
              y.conn,
              tb,
              p.to,
              pairs.map((q) => q.to.name),
              (r) => d.addTarget(r)
            )
            await read(
              a,
              x.conn,
              ta,
              p.from,
              pairs.map((q) => q.from.name),
              (r) => d.addSource(r.map(fit))
            )
            d.finish()
            const id = randomUUID()
            this.diffs.set(id, {
              ds: b.id,
              ref: p.to.ref,
              ...(p.to.where ? { where: p.to.where } : {}),
              columns,
              key,
              rows: d.rows,
              same: d.same
            })
            // Only the last few are kept; each can be large.
            for (const old of [...this.diffs.keys()].slice(0, -4)) this.diffs.delete(old)
            const count = (s: DiffStatus) => d.rows.reduce((n, r) => n + (r.status === s ? 1 : 0), 0)
            return {
              id,
              columns,
              key,
              same: d.same,
              added: count('added'),
              changed: count('changed'),
              removed: count('removed'),
              skipped: [...ta.columns, ...tb.columns]
                .filter((c) => !pairs.some((q) => q.to.name.toLowerCase() === c.name.toLowerCase()))
                .map((c) => c.name)
            }
          } finally {
            await shut(y)
          }
        } finally {
          await shut(x)
        }
      }).id
    },
    'datadiff.page': async (p: { id: string; only: DiffStatus[]; offset: number; limit: number }) => {
      const d = this.diffOf(p.id),
        rows = d.rows.filter((r) => p.only.includes(r.status)),
        cut = (r?: Cell[]) => r?.map((v) => (typeof v === 'string' && v.length > 500 ? v.slice(0, 500) + '…' : v))
      return {
        total: rows.length,
        rows: rows
          .slice(p.offset, p.offset + Math.min(p.limit, 500))
          .map((r) => ({ ...r, ...(r.a ? { a: cut(r.a)! } : {}), ...(r.b ? { b: cut(r.b)! } : {}) }))
      }
    },
    /** The first statements, to read before anything runs. */
    'datadiff.sql': async (p: { id: string; only: DiffStatus[]; limit: number }) => {
      const d = this.diffOf(p.id),
        k = this.source(d.ds).kind,
        all = diffChanges(d, p.only),
        types = Object.fromEntries(d.columns.map((c) => [c.name, c.type]))
      return { total: all.length, sql: all.slice(0, Math.min(p.limit, 2000)).map((c) => changeSql(k, d.ref, c, types, 'inline').sql) }
    },
    'datadiff.apply': async (p: { id: string; only: DiffStatus[] }) => {
      const d = this.diffOf(p.id),
        run = randomUUID()
      return this.job(
        async (j) => {
          await this.checkTarget(j, d, p.only)
          if (j.cancelled) throw new DbError('Cancelled')
          const l = await this.changes({ ds: d.ds, ref: d.ref, changes: diffChanges(d, p.only), run }, (n) => this.progress(j, String(n)))
          this.diffs.delete(p.id)
          return { changes: l.length }
        },
        async (j) => {
          await this.stops.get(run)?.()
          await Promise.all(j.live.map((o) => o.conn.cancel().catch(() => {})))
        }
      ).id
    },
    'search.start': async (p: { ds: string; catalog?: string; schema: string; text: string; tables?: string[] }) => this.search(p),

    // ---- agents ----------------------------------------------------------
    'agents.get': async () => ({ on: this.toAgents, bridge: bridgePath(), ready: this.agents.ready }),
    'agents.set': async (p: { ids: string[]; on: boolean }) => {
      await this.openTo(p.ids.map(baseId), p.on)
      this.host.post('sources', {})
    },
    // ---- language --------------------------------------------------------
    /** Null follows Orca. */
    'language.set': async (p: { language: string | null }) => {
      await this.host.storage.set('language', p.language)
      this.host.post('language', p.language)
    },
    // ---- history, workbench ---------------------------------------------
    /** What a person marked, or opened lately. */
    'marks.get': async () => this.marks,
    'marks.pin': (p: { ds: string; ref: ObjRef; on: boolean }) =>
      this.mark({ pins: [...this.marks.pins.filter((x) => !sameMark(x, p)), ...(p.on ? [{ ds: baseId(p.ds), ref: p.ref }] : [])] }),
    'marks.opened': async (p: { ds: string; ref: ObjRef }) => {
      if (this.marks.recent[0] && sameMark(this.marks.recent[0], p)) return
      await this.mark({ recent: [{ ds: baseId(p.ds), ref: p.ref }, ...this.marks.recent.filter((x) => !sameMark(x, p))].slice(0, 30) })
    },
    'marks.query': (p: { query: SavedQuery; gone?: boolean }) => {
      if (!p.gone && !p.query.name.trim()) throw new DbError('Enter a name')
      return this.mark({ queries: [...this.marks.queries.filter((x) => x.id !== p.query.id), ...(p.gone ? [] : [p.query])] })
    },
    'history.list': async () => this.history,
    'history.clear': async () => {
      this.history = []
      await this.host.storage.delete('history')
      // The filters of tables are of the same kind.
      for (const x of Object.values(this.looks)) delete x.look.past
      await this.host.storage.set('looks', this.looks)
    },
    /** Opens the wide view in the focused workspace, with `tab` in it. `once`: it is only wanted now, so it is not kept for a page that comes later. */
    'workbench.open': async (p: { tab?: unknown; once?: boolean }) => {
      try {
        return await this.bench(p.tab, !!p.once)
      } finally {
        // Once it was taken, it is not in there.
        if (p.once && this.waiting) {
          this.waiting.tabs = this.waiting.tabs.filter((x) => x !== p.tab)
          if (!this.waiting.tabs.length) this.waiting = undefined
        }
      }
    },
    /** A workbench that is in sight asks for what is meant for it. Orca shows one of another workspace as in sight too, so it goes by where the file was first seen. */
    'workbench.take': async (p: { id: string }): Promise<unknown[]> => {
      let homes = await this.homes()
      if (!homes[p.id]) {
        const w = await this.focused()
        // One of another workspace can be loaded again while this one is in front. Here it can be told: the file is not there.
        if (!w || (w.local && !(await untitled(w.path)))) return []
        homes = await this.keepHomes((l) => (l[p.id] ? l : Object.fromEntries([...Object.entries(l).slice(-199), [p.id, w.id]])))
        if (w.local) await ignoreUntitled(w.path).catch(() => {})
      }
      if (!this.waiting || this.waiting.ws !== homes[p.id]) return []
      const { tabs } = this.waiting
      this.waiting = undefined
      this.host.post('shown', {})
      return tabs
    },
    'workbench.file': async (p: { id: string }): Promise<string | null> => (await this.ownFile(p.id))?.text ?? null,
    'workbench.write': async (p: { id: string; text: string }): Promise<boolean> => {
      const f = await this.ownFile(p.id)
      if (!f) return false
      // In one step: Orca reads it as soon as it changes.
      await writeFile(f.path + '~', p.text)
      await rename(f.path + '~', f.path)
      return true
    },
    'workbench.forget': async () => {
      this.waiting = undefined
    },
    /** What a tab has that is not in its file, by its parts. `n` rises: a slower message must not undo a later one. */
    'kept.set': async (p: { id: string; part: string; value: unknown; n: number }) => {
      this.kept.set(p.id, p.part, p.value, p.n)
    },
    'kept.get': async (p: { id: string }) => this.kept.get(p.id),
    /** What closing these tabs would lose. */
    'tabs.held': async (p: { ids: string[] }) => {
      const held: Record<string, 'edits' | 'tx'> = {}
      for (const id of p.ids)
        if (this.kept.edited(id)) held[id] = 'edits'
        else if (this.sessions.inTx((_, x) => x === `c:${id}`)) held[id] = 'tx'
      return held
    }
  }

  // ---- helpers -----------------------------------------------------------
  /** A connection that came into a group has its color. */
  private grouped(s: DataSource): DataSource {
    const { folderColor, ...bare } = s
    if (!s.folder) return bare
    const now = this.raw.find((x) => x.id === s.id)
    if (folderColor && now?.folder === s.folder) return s
    const in_ = (x: DataSource) => x.projects?.map((p) => this.projects.here(p).key) ?? [''],
      at = in_(s),
      mate = this.raw.find((x) => x.id !== s.id && x.folder === s.folder && x.folderColor && in_(x).some((k) => at.includes(k)))
    return mate ? { ...bare, folderColor: mate.folderColor! } : bare
  }
  private async bench(tab: unknown, once: boolean): Promise<{ opened: boolean; reason?: string; why?: string }> {
    const w = await this.focused()
    if (!w) return { opened: false, reason: 'no-workspace' }
    if (w.local) await this.workbenchOf(w)
    if (tab) {
      if (this.waiting?.ws !== w.id) this.waiting = { ws: w.id, tabs: [] }
      this.waiting.tabs.push(tab)
      this.host.post('show', {})
      if (await this.taken(300)) return { opened: true }
    }
    if (w.local) {
      await this.host.openFile(w.id, `${WORKBENCH}/workbench.orcadb`)
      return !once || (await this.taken(5000)) ? { opened: true } : { opened: false, reason: 'late' }
    }
    const id = benchOf(w.id),
      show = async (path: string) => {
        await this.host.openFile(w.id, path)
        return !tab || this.taken(5000)
      },
      homes = await this.homes()
    if (homes[id] !== w.id && Object.values(homes).includes(w.id)) {
      // One that was made with + before.
      if (await show('untitled.orcadb').catch(() => false)) return { opened: true }
      await this.keepHomes((l) => Object.fromEntries(Object.entries(l).filter(([, x]) => x !== w.id)))
    }
    try {
      // Each time: it may have been deleted, and Orca goes on showing that one it opened is not there.
      await this.benchAt(w)
    } catch (e) {
      // One that was made before may still be there.
      if (tab && homes[id] === w.id && (await show(benchFile(id)).catch(() => false))) return { opened: true }
      return { opened: false, reason: 'remote', why: (e as Error).message }
    }
    return (await show(benchFile(id)))
      ? { opened: true }
      : {
          opened: false,
          reason: 'remote',
          why: 'The file is there, but Orca has not loaded it yet; if its tab shows an error, press Retry there'
        }
  }
  /** The workspaces; with a folder also what names their projects on every computer, if that is known within `patience` ms. */
  private async spaces(patience = this.folder ? 1000 : 0) {
    const l = (await this.host.workspaces()).map((w) =>
      // Orca may fail to say it now, but did before.
      w.place === undefined && w.project ? { ...w, place: this.projects.placeOf(w.project.key) } : w
    )
    if (!patience) return this.met(l)
    const at = new Map<string, string>()
    // The one in view first, in case another hangs.
    for (const w of l.toSorted((a, b) => Number(b.focused) - Number(a.focused)))
      if (w.local && w.project && !at.has(w.project.key)) at.set(w.project.key, w.path)
    if (at.size) {
      const paths = [...at.values()],
        { since, done } = this.nameProjects(paths)
      if (paths.some((p) => !this.remotes.has(p))) await within(done, since + patience - Date.now())
    }
    const all = l.map((w) => {
      const git = w.project && this.remotes.get(at.get(w.project.key) ?? '')
      return git ? { ...w, project: { ...w.project!, git } } : w
    })
    return this.met(all)
  }
  private met<T extends { project?: Project | undefined; place?: string | undefined }>(l: T[]): T[] {
    const was = JSON.stringify(this.projects.seen)
    this.projects.see(l)
    const { seen } = this.projects
    if (JSON.stringify(seen) !== was) void this.host.storage.set('pairedProjects', seen).catch(() => {})
    return l
  }
  /** Reads the remotes of these folders anew, one after the other: a project on a drive that hangs must not hold up the list. */
  private nameProjects(paths: string[]): { since: number; done: Promise<void> } {
    for (const p of paths) this.unnamed.add(p)
    this.naming ??= {
      since: Date.now(),
      done: (async () => {
        let news = false
        for (const p of this.unnamed) {
          this.unnamed.delete(p)
          const was = this.remotes.get(p),
            git = await alone(p, true, () => repoOf(p)).catch(() => was)
          news ||= git !== was
          this.remotes.set(p, git)
        }
        this.naming = undefined
        if (news) this.host.post('sources', {})
      })()
    }
    return this.naming
  }
  private async focused() {
    const w = (await this.host.workspaces()).find((x) => x.focused)
    return w && { ...w, local: w.local && existsSync(w.path) }
  }
  /** The file made by `workbenchOf`, if that is the one with this name. */
  private async ownFile(id: string): Promise<{ path: string; text: string } | undefined> {
    const home = (await this.homes())[id],
      w = home && (await this.host.workspaces()).find((x) => x.id === home && x.local)
    if (!w) return
    const path = join(w.path, WORKBENCH, 'workbench.orcadb'),
      text = await readFile(path, 'utf8').catch(() => '')
    try {
      return JSON.parse(text).id === id ? { path, text } : undefined
    } catch {
      return
    }
  }
  /** Makes the workbench file of a workspace on this computer, and notes which one it is. */
  private async workbenchOf(w: { id: string; path: string }): Promise<void> {
    const dir = join(w.path, WORKBENCH),
      file = join(dir, 'workbench.orcadb')
    await mkdir(dirname(dir), { recursive: true })
    // Its places up to 0.4.0 and 0.2.0.
    for (const old of ['.orca/database', '.orca-db'].map((x) => join(w.path, x)))
      if (existsSync(join(old, 'workbench.orcadb')) && !existsSync(dir))
        // In a container a folder of its image cannot be renamed.
        await rename(old, dir).catch(async () => {
          await cp(old, dir, { recursive: true })
          await rm(old, { recursive: true })
        })
    await mkdir(dir, { recursive: true })
    // The folder ignores itself, so it never shows up in the project's changes.
    if (!existsSync(join(dir, '.gitignore'))) await writeFile(join(dir, '.gitignore'), '*\n')
    let made: { id?: string }
    try {
      made = JSON.parse((existsSync(file) && (await readFile(file, 'utf8'))) || '{}')
    } catch {
      // The editor says what is wrong with it.
      return
    }
    // One without a name is new, or of an earlier version.
    if (!made.id) await writeFile(file, JSON.stringify({ version: 1, tabs: [], ...made, id: (made.id = randomUUID()) }, null, 2) + '\n')
    const { id } = made
    await this.keepHomes((l) => (l[id] === w.id ? l : { ...l, [id]: w.id }))
  }
  /** Makes the workbench file of a workspace on another machine, the way its connections go, and notes which one it is. */
  private benchAt(w: { id: string; path: string; place?: string | undefined }): Promise<void> {
    let made = this.making.get(w.id)
    if (!made) {
      made = this.makeAt(w).finally(() => this.making.delete(w.id))
      this.making.set(w.id, made)
    }
    return made
  }
  private async makeAt({ id: home, path: root, place }: { id: string; path: string; place?: string | undefined }): Promise<void> {
    if (!place || !root) throw new DbError('Orca does not say where the folder of this workspace is')
    await this.checkFound(place)
    await this.find(place, 3000)
    const bench = { root, id: benchOf(home) },
      way = this.wayTo(place)
    if (way === undefined)
      throw new DbError(this.found.get(place)?.why?.join('; ') || 'Orca does not say which machine this workspace is on')
    if (way)
      await this.over(place, way, async (exit) => {
        const far = await this.sessions.tunnels.far([exit!])
        try {
          await far.bench(bench)
        } finally {
          far.release()
        }
      })
    else if (this.found.get(place)?.at?.here) await makeBench(bench)
    else throw new DbError('It was set that connections of this workspace go out from this computer, so there is no way to that machine')
    await this.keepHomes((l) => (l[bench.id] === home ? l : { ...l, [bench.id]: home }))
  }
  /** The workspace of each workbench file, by the name in it. */
  private async homes(): Promise<Record<string, string>> {
    return ((await this.host.storage.get('workbenches')) as Record<string, string> | null) ?? {}
  }
  private async keepHomes(change: (l: Record<string, string>) => Record<string, string>): Promise<Record<string, string>> {
    let now = {}
    await this.oneByOne(async () => {
      const was = await this.homes()
      now = change(was)
      if (now !== was) await this.host.storage.set('workbenches', now)
    })
    return now
  }
  private async taken(ms: number): Promise<boolean> {
    for (let t = 0; this.waiting && t < ms; t += 25) await new Promise((ok) => setTimeout(ok, 25))
    return !this.waiting
  }
  private readonly diffs = new Map<string, DataDiff>()
  private diffOf(id: string): DataDiff {
    const d = this.diffs.get(id)
    if (!d) throw new DbError('This comparison is no longer in memory; run it again')
    return d
  }
  /** Connects with settings that may not be saved yet, for one question. */
  private async probe<T>(p: { source: DataSource; secrets?: Secrets }, ask: (c: Connection, d: Driver) => Promise<T>): Promise<T> {
    const o = await this.connect(clean(p.source), undefined, async () => {
      const old = await this.stored(p.source, p.secrets, true),
        { secrets } = hideOptions(clean(p.source), p.secrets, old)
      return { ...old, ...Object.fromEntries(Object.entries(secrets).filter(([, v]) => v !== undefined)) }
    })
    try {
      return await ask(o.conn, o.driver)
    } finally {
      await shut(o)
    }
  }
  /** Those the source is set to list. The one it is connected to stays, since statements run there. */
  private chosen<T extends { name: string; current: boolean }>(ds: string, all: T[]): T[] {
    const only = this.source(ds).databases
    return only ? all.filter((x) => x.current || only.includes(x.name)) : all
  }
  private async mark(part: Partial<Marks>): Promise<Marks> {
    this.marks = { ...this.marks, ...part }
    // One after the other, so that an older one is never written last.
    this.marking = this.marking.catch(() => {}).then(() => this.host.storage.set('marks', this.marks))
    await this.marking
    this.host.post('marks', {})
    return this.marks
  }
  private async openTo(ids: string[], on: boolean): Promise<void> {
    const rest = this.toAgents.filter((x) => !ids.includes(x))
    this.toAgents = on ? [...rest, ...ids.filter((x) => this.raw.some((s) => s.id === x))] : rest
    // One after the other, as with the marks. What could not be written is written when it is asked for again, though nothing changes here.
    this.writing = this.writing.catch(() => {}).then(() => this.host.storage.set('agents', this.toAgents))
    await Promise.all([on || this.agents.shut((id) => ids.includes(id)), this.writing])
  }
  /** Those open to agents: of the project whose folder this is in, and those for all projects. In no known folder it is all of them. */
  private async agentSources(cwd: string): Promise<DataSource[]> {
    const open = this.sources.filter((s) => this.toAgents.includes(s.id)).map(spoken),
      real = (dir: string) => realpath(dir).catch(() => dir),
      at = await real(cwd),
      spaces = (await this.spaces().catch(() => [])).filter((x) => x.local && x.project && x.path),
      home = (await Promise.all(spaces.map(async (x) => ({ ...x, path: await real(x.path) }))))
        .filter((x) => {
          const way = relative(x.path, at)
          return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way)
        })
        .sort((a, b) => b.path.length - a.path.length)[0]
    if (!home) return open
    const keys = [this.projects.here(home.project!).key, ...this.projects.also(home.project!, this.raw)]
    return open.filter((s) => !s.projects || s.projects.some((p) => keys.includes(p.key)))
  }
  /** What the next connection goes over; nothing while that is not known. */
  private async wayOf(s: DataSource): Promise<string | undefined> {
    const place = placeIn(s.id)
    let exit: Leg | null = null
    if (place && !s.direct && fromThere(s.kind)) {
      await this.checkFound(place)
      const way = this.wayTo(place)
      if (way === undefined) return undefined
      if (way === ORCA) {
        // Somebody may have chosen it before the machine was known.
        if (!this.seats.has(place) && !this.routes.machines?.[place]) {
          const m = await this.host.machineOf(place).catch(() => undefined)
          if (m) this.seats.set(place, m.id)
        }
        exit = { orca: { id: this.seats.get(place) ?? this.machine(place) } as Seat }
      } else if (way) exit = aliasLeg(way)
    }
    return wayThrough(await looked(legsOf(s, {}, exit)))
  }
  /** What the structure that is shown was read over, by data source and database. */
  private readonly ways = new Map<string, string>()
  /** Tells who shows a structure when another way leads to it now, as that may be another database. */
  private led(ds: string, catalog = '', way?: string): void {
    const key = JSON.stringify([ds, catalog]),
      was = this.ways.get(key)
    if (way === undefined || way === was) return
    this.ways.set(key, way)
    if (was !== undefined) this.host.post('structure', { ds, catalog, gone: true })
  }
  /** The ways that pass are no more: tells who shows what was read over them. */
  private unlead(test: (place: string, way: string, s: DataSource) => boolean): void {
    for (const [k, way] of this.ways) {
      const [ds, catalog] = JSON.parse(k) as [string, string],
        s = this.sources.find((x) => x.id === baseId(ds))
      if (s && !test(placeIn(ds), way, s)) continue
      this.ways.delete(k)
      if (s) this.host.post('structure', { ds, catalog, gone: true })
    }
  }
  /** Tells who shows what was read over a way that the next connection will not go. What is still connected goes on as before. */
  private async astray(place: string): Promise<void> {
    for (const [k, way] of [...this.ways]) {
      const [ds, catalog] = JSON.parse(k) as [string, string],
        s = this.sources.find((x) => x.id === baseId(ds)),
        live = () => this.sessions.peek(ds, catalog || undefined, 'meta')?.way === way
      if (!s || this.machine(placeIn(ds)) !== this.machine(place) || live()) continue
      const next = await this.wayOf({ ...s, id: ds })
      if (next === undefined || next === way || live() || this.ways.get(k) !== way) continue
      this.ways.delete(k)
      this.host.post('structure', { ds, catalog, gone: true })
    }
  }
  /** Which database a schema is in, as far as this computer can tell: the one the explorer is connected to, or else would be. */
  private async whereIs(ds: string, catalog: string | undefined, schema: string): Promise<Where> {
    const s = this.source(ds),
      open = () => this.sessions.peek(ds, catalog, 'meta')?.way,
      next = open() === undefined ? await this.wayOf(s) : undefined
    return { id: baseId(ds), ds, source: wire(s), way: open() ?? next, catalog, schema }
  }
  /** What is being read just now, for whoever else wants it. `way` is `known` once it is connected. */
  private readonly reading = new Map<
    string,
    { turn: number; purpose: string; way?: string | undefined; known: Promise<unknown>; live: () => boolean; tables: Promise<TableInfo[]> }
  >()
  private readAs(w: Where): string {
    return this.structures.key({ ...w, way: undefined })
  }
  private async describe(ds: string, catalog: string | undefined, schema: string, purpose = 'meta'): Promise<TableInfo[]> {
    return this.readSchema(await this.placed(ds, catalog, schema, purpose), purpose)
  }
  /** Where to read from. */
  private placed(ds: string, catalog: string | undefined, schema: string, purpose = 'meta'): Promise<Where> {
    return this.sessions.before(ds, catalog, purpose, async () => {
      const w = await this.whereIs(ds, catalog, schema),
        now = this.reading.get(this.readAs(w))
      // Another session is at it, and may be on its way to the same place.
      if (now?.live() && now.purpose !== purpose && now.way === undefined) await within(now.known, 1000)
      return w
    })
  }
  /** Refusals that whoever shows the schema knows of. */
  private readonly said = new WeakSet<Error>()
  /** Reads a schema, unless somebody else is at it. */
  private readSchema(w: Where, purpose = 'meta'): Promise<TableInfo[]> {
    const { ds, catalog, schema } = w,
      key = this.readAs(w),
      now = this.reading.get(key)
    // Another session may go elsewhere, so it has to be known that it does not.
    if (now?.live() && (now.purpose === purpose || (now.way !== undefined && now.way === w.way)) && !this.structures.asked(w, now.turn))
      return now.tables
    let know = () => {}
    const turn = this.structures.begin(w),
      session = this.sessions.get(ds, catalog, purpose),
      // What a line that is cut leaves behind is not all there is.
      live = () => this.sessions.peek(ds, catalog, purpose) === session,
      whole = (c: Connection) => c.open && live(),
      tables = session.use(async (c, d) => {
        // Only the connection tells what it went over.
        const { way } = session,
          here = { ...w, way }
        its.way = way
        know()
        // What is shown is what the explorer is connected to.
        if (purpose === 'meta') this.led(ds, catalog, way)
        let l: TableInfo[]
        await turn.mark
        try {
          l = await aside(session, c, this.source(ds).kind, () => d.describe(c, schema))
        } catch (e: any) {
          // Only what it says itself: it may also have been too slow, or out of reach.
          if (way !== undefined && d.denied?.test(e.code) && (await this.structures.refused(here, turn))) {
            // Whoever shows it asks again, and is told why there is nothing.
            this.host.post('structure', { ds, ...(catalog ? { catalog } : {}), schema })
            this.said.add(e)
          }
          throw e
        }
        if (!whole(c)) throw new DbError('This session was closed', { code: 'CLOSED' })
        if (way !== undefined) await this.structures.keep(here, turn, l)
        return l
      }),
      its: NonNullable<typeof now> = { turn: turn.turn, purpose, known: new Promise<void>((ok) => (know = ok)), live, tables },
      done = () => {
        know()
        if (this.reading.get(key) === its) this.reading.delete(key)
      }
    this.reading.set(key, its)
    tables.then(done, done)
    return tables
  }
  /** Schemas still to read, by database, and whether what is kept of them is out of date. */
  private readonly unread = new Map<string, Map<string, boolean>>()
  /** One database of a connection after the other. */
  private readonly learning = new Map<string, Promise<void>>()
  /** Reads the structure of a database that was just connected to, unless it is kept already, one schema after the other. On a connection of its own, so that nobody waits for it; on another machine, where the way may be slow, on that of the explorer and only the schema at hand. `again`: what is kept is out of date, and whoever shows it is told of the new one, or to ask for it. */
  private learn(ds: string, catalog: string | undefined, schemas: { name: string; current: boolean }[], again = false): void {
    const MOST = 50,
      s = this.source(ds),
      d = DIALECTS[s.kind],
      away = !s.direct && !!placeIn(ds),
      key = JSON.stringify([ds, catalog ?? '']),
      busy = this.unread.get(key),
      // Of all its databases.
      waiting = () => [...this.unread].reduce((n, [k, x]) => n + ((JSON.parse(k) as string[])[0] === ds ? x.size : 0), 0),
      // Those two ask every table for it, a JDBC driver starts another Java, and one session for all would have it in its transaction.
      able = d.sql && !/^(dynamodb|couchbase)$/.test(s.kind) && !isJdbc(s.kind) && !s.over && !s.session?.shared,
      all = schemas
        .filter((x) => (x.name || !d.schemas) && (x.current || !d.systemSchemas?.test(x.name)))
        .sort((a, b) => Number(b.current) - Number(a.current))
        .map((x) => x.name)
    let room = able ? (away ? 1 : MOST) - waiting() : 0
    // Those that wait already, and as many as there is room for.
    const wanted = all.filter((x) => busy?.has(x) || room-- > 0)
    // Whoever shows one of the others asks for it.
    if (again && wanted.length < all.length) this.host.post('structure', { ds })
    if (busy) {
      for (const x of wanted) busy.set(x, again || !!busy.get(x))
      return
    }
    if (!wanted.length || this.stopped) return
    const left = new Map(wanted.map((x) => [x, again])),
      purpose = away ? 'meta' : 'structure'
    this.unread.set(key, left)
    const run = (this.learning.get(ds) ?? Promise.resolve()).then(async () => {
      try {
        for (const [schema, anew] of left) {
          left.delete(schema)
          const have = await this.structures.get(await this.whereIs(ds, catalog, schema))
          // What is only old is read when it is used.
          if (have && !(anew && have.asked)) continue
          // Whoever disconnected does not want it back.
          if (this.stopped || !this.sessions.peek(ds, catalog, 'meta')?.connected) break
          try {
            await this.describe(ds, catalog, schema, purpose)
            this.host.post('structure', { ds, ...(catalog ? { catalog } : {}), schema })
          } catch (e: any) {
            // One that may not be read, or was dropped meanwhile, is no reason to leave out the others. Whoever needs it asks again, and is told why.
            const its = this.sessions.peek(ds, catalog, purpose),
              // One that was asked for by somebody else needed no connection here.
              cut = !!its && !its.connected
            // Somebody asked for the new one, and what is shown is still the old one.
            if (anew && e.code !== 'CLOSED' && !this.said.has(e))
              this.host.post('structure', { ds, ...(cut ? {} : { ...(catalog ? { catalog } : {}), schema }) })
            if (e.code === 'CLOSED' || cut) break
          }
        }
      } catch {
        // The connection was deleted.
      } finally {
        this.unread.delete(key)
        if (this.learning.get(ds) === run) this.learning.delete(ds)
        if (!away) this.sessions.closeWhere((x, c, p) => x === ds && c === (catalog ?? '') && p === purpose)
      }
    })
    this.learning.set(ds, run)
  }

  private meta<T>(ds: string, catalog: string | undefined, fn: (c: Connection, d: Driver) => Promise<T>): Promise<T> {
    const session = this.sessions.get(ds, catalog, 'meta')
    return session.use((c, d) => {
      this.led(ds, catalog, session.way)
      // All of a connection may share one session, with the transaction of a console.
      return aside(session, c, this.source(ds).kind, () => fn(c, d))
    })
  }

  /** A job with a connection of its own to each of two databases. */
  private between(
    from: string,
    fromCatalog: string | undefined,
    to: string,
    toCatalog: string | undefined,
    run: (j: Job, src: Side, dst: Side) => Promise<unknown>
  ): string {
    const a = this.source(from),
      b = this.source(to)
    if (b.readOnly) throw new DbError('The target data source is read-only', { code: 'READ_ONLY' })
    return this.job(async (j) => {
      const src = { ...(await this.own(j, a, fromCatalog)), source: a }
      try {
        const dst = { ...(await this.own(j, b, toCatalog)), source: b }
        try {
          return await run(j, src, dst)
        } finally {
          this.forgetShapes(to)
          await shut(dst)
        }
      } finally {
        await shut(src)
      }
    }).id
  }
  private stepOf(j: Job): (s: string) => void {
    return (s) => {
      this.progress(j, s)
      if (j.cancelled) throw new DbError('Cancelled')
    }
  }
  /** Makes tables, or a whole schema, by the statements the database itself has for them. */
  private async rebuild(
    src: Side,
    dst: Side,
    from: string,
    to: string,
    tables: string[] | undefined,
    data: boolean,
    step: (s: string) => void,
    skip: ObjInfo['kind'][] = []
  ): Promise<{ rows: number | undefined; failed: string[] }> {
    let at = ''
    const { kind } = dst.source,
      tell = (s: string) => {
        at = s
        step(s)
      },
      script = new Script(dst.conn, kind, {
        edit: (s) => moved(unowned(s, kind), kind, from, to),
        // An account or a role of the one server need not be known to the other.
        optional: /^(GRANT|DENY|CREATE POLICY)\b/,
        // Nothing more is sent once it was stopped.
        step: () => step(at)
      })
    try {
      const rows = await dump(src.conn, src.driver, src.source, from, tables, { ddl: true, data, empty: false, skip }, script, tell)
      await script.end()
      return { rows, failed: script.failed }
    } catch (e: any) {
      if (/^(postgres|greenplum|sqlserver|sqlite)$/.test(kind)) throw e
      throw around(e, `${e.message}\nWhat was copied before this stays.`)
    }
  }
  /** Columns, primary key and rows. */
  private async copyTable(
    src: Side,
    dst: Side,
    from: {
      ref: ObjRef
      where?: string
      rows?: boolean
      map?: ColumnMap[] | undefined
      parts?: Part[]
      beside?: boolean
      among?: Copied[]
    },
    to: ObjRef,
    create: boolean,
    step: (rows: number) => void
  ): Promise<{ rows: number; table: TableInfo }> {
    const a = src.source.kind,
      b = dst.source.kind
    const table = (await src.driver.describe(src.conn, from.ref.schema ?? '', from.ref.name))[0]
    if (!table) throw new DbError(`${from.ref.name} was not found`)
    let tx = false,
      made = false
    try {
      if (isMy(a) && isMy(b)) await oneZone(src.conn, dst.conn, !!from.where)
      const target = translateTable(table, a, b, to, create ? from.map : undefined)
      // Nothing can be added to a table of SQLite later on. Its keys are not checked while rows come in.
      if (b === 'sqlite' && create) {
        const me = { table, to, map: from.map },
          { foreignKeys, checks } = relations(me, from.among ?? [me], a, b, from.parts ?? [], !!from.beside)
        Object.assign(target, { foreignKeys, checks })
        await dst.conn.run('PRAGMA foreign_keys = OFF', quiet)
      }
      // Without it the text would get the code page the other database happens to use.
      if (create && a === 'sqlserver' && b === 'sqlserver') {
        const l = await collations(src.conn, from.ref)
        for (const [i, c] of target.columns.entries()) target.columns[i] = await settle(dst.conn, c, l.get(from.map?.[i]?.from ?? c.name))
      }
      if (create && DIALECTS[b].editStructure)
        for (const s of createTable(b, target)) {
          await dst.conn.run(a === b ? moved(s, b, from.ref.schema ?? '', to.schema ?? '') : s, quiet).catch((e) => {
            throw !made && doubtful(e, dst.conn) ? unsure(e) : e
          })
          made = true
        }
      if (from.rows === false) return { rows: 0, table }
      if (src.driver.copy && a === b && !from.map)
        return {
          rows: await src.driver.copy(src.conn, from.ref, dst.conn, to, from.where, step).catch((e) => {
            throw e.lost && !made ? unsure(e) : e
          }),
          table
        }
      const goes = (name: string) => (from.map ? from.map.find((m) => m.from === name)?.to : name)
      const info = create ? target : (await dst.driver.describe(dst.conn, to.schema ?? '', to.name))[0]
      tx = hasTx(dst.source) && !!dst.conn.begin
      if (tx) await dst.conn.begin!()
      // DynamoDB fixes the types of its keys only.
      const fixed = (c: ColumnInfo) => !c.generated && (b !== 'dynamodb' || info?.primaryKey?.columns.includes(c.name))
      const types = new Map((info?.columns ?? []).filter(fixed).map((c) => [c.name, baseType(c)]))
      // The driver of SQL Server gives decimals as text, so the table itself is asked.
      const given = new Map(src.driver.browse ? [] : table.columns.map((c) => [c.name, baseType(c)]))
      const typeOf = (c: Column) => {
        const type = types.get(goes(c.name) ?? '') ?? given.get(c.name) ?? c.type,
          parts = type.split(' | ')
        // Only DynamoDB marks the text in a column of several types that could be taken for something else.
        if (b !== 'dynamodb' || a === 'dynamodb') return type
        return parts.every((x) => kindOfType(x) === kindOfType(parts[0]!)) ? parts[0]! : 'text'
      }
      let writer: RowWriter | undefined,
        earlier = 0,
        keep: number[] = [],
        fit: ReturnType<typeof fitValues>
      const put = async (columns: Column[], rows: Cell[][]) => {
        if (!writer) {
          // Without a fixed structure, the target's columns are only those of a few of its rows.
          const any = !types.size || !DIALECTS[b].editStructure
          keep = columns
            .map((_, i) => i)
            .filter((i) => {
              const name = goes(columns[i]!.name)
              return name !== undefined && (any || types.has(name))
            })
          writer = new RowWriter(
            dst.conn,
            dst.driver,
            b,
            to,
            keep.map((i) => {
              const c = columns[i]!,
                type = typeOf(c)
              return { name: goes(c.name)!, type, kind: kindOfType(type, b) }
            }),
            info
          )
          fit = fitValues(
            a,
            b,
            keep.map((i) => typeOf(columns[i]!))
          )
        }
        if (rows.length)
          await writer.write(rows.map((r) => fit(keep.map((i) => r[i]!)))).catch((e) => {
            // What was made for this copy goes away again, and a transaction with the line.
            throw !tx && !made && doubtful(e, dst.conn) ? unsure(e) : e
          })
        step(earlier + writer.written)
      }
      if (src.driver.browse)
        for (let offset = 0, more = true; more; offset += 1000) {
          const r = await src.driver.browse(src.conn, from.ref, { offset, limit: 1000, ...(from.where ? { where: from.where } : {}) })
          earlier += writer?.written ?? 0
          writer = undefined
          await put(r.columns, r.rows)
          more = r.hasMore && r.rows.length > 0
        }
      else {
        let columns: Column[] = []
        await src.conn.run(
          exportSelect(src.source, table, from),
          {
            columns: (c) => {
              columns = c
            },
            rows: async (r) => {
              await put(columns, r)
              return true
            }
          },
          { written: a === b }
        )
      }
      await writer?.finish()
      if (tx) {
        await commit(dst.conn)
        tx = false
      }
      made = false
      // Oracle's sequence does not follow the rows, and moving it would commit them.
      const id = written(b) === 'oracle' && create && writer?.written ? info?.columns.find((c) => c.auto) : undefined
      if (id)
        await dst.conn.run(
          `ALTER TABLE ${qualify(b, to)} MODIFY (${quoteId(b, id.name)} GENERATED BY DEFAULT AS IDENTITY (START WITH LIMIT VALUE))`,
          quiet
        )
      return { rows: earlier + (writer?.written ?? 0), table }
    } catch (e) {
      if (tx) await dst.conn.rollback!().catch(() => {})
      // The table was made for this copy; left behind, it would stop the next try.
      if (made) await dst.conn.run(`DROP TABLE ${qualify(b, to)}`, quiet).catch(() => {})
      throw e
    }
  }

  /** A connection for this job alone. */
  private async own(j: Job, s: DataSource, catalog?: string): Promise<Opened> {
    if (j.cancelled) throw new DbError('Cancelled')
    const line = new Line()
    j.opening.add(line)
    const o = await this.connect(s, catalog, undefined, line).finally(() => j.opening.delete(line))
    if (j.cancelled) {
      await shut(o)
      throw new DbError('Cancelled')
    }
    j.live.push(o)
    // A job does nothing but wait for its connections.
    void o.line.waiting(j.ended)
    return o
  }
  private job(
    run: (j: Job) => Promise<unknown>,
    cancel = async (j: Job) => {
      await Promise.all(j.live.map((o) => o.conn.cancel().catch(() => {})))
    }
  ): { id: string; state: JobState } {
    const id = randomUUID(),
      state: JobState = { id, done: false, statements: [], current: 0, total: 0 }
    const j: Job = { state, cancel: () => cancel(j), wake: [], cancelled: false, live: [], opening: new Set(), ended: Promise.resolve() }
    this.jobs.set(id, j)
    for (const [k, x] of this.jobs) if (x.finishedAt && Date.now() - x.finishedAt > 5 * 60_000) this.jobs.delete(k)
    j.ended = run(j)
      .then(
        (v) => {
          if (v !== undefined) state.value = v
        },
        (e) => {
          const stopped = j.cancelled && !e.unsure && e.code !== 'FORCED'
          state.error =
            (stopped ? 'Cancelled' : e.message) +
            (j.stays && (stopped || (j.cancelled && e.unsure && !e.message.includes(j.stays))) ? j.stays : '')
          const theirs = !stopped && theirsOf(e)
          if (theirs) state.theirs = theirs
          if (e.code) state.value = { code: e.code }
        }
      )
      .finally(() => {
        state.done = true
        j.finishedAt = Date.now()
        this.wake(j)
      })
    return { id, state }
  }
  private wake(j: Job): void {
    for (const f of j.wake.splice(0)) f()
  }
  private progress(j: Job, s: string): void {
    if (j.state.progress !== s) {
      j.state.progress = s
      this.wake(j)
    }
  }

  private historyTimer: NodeJS.Timeout | undefined
  private remember(h: HistoryItem): void {
    // Statements that set passwords stay out of the stored history.
    const from = this.sources.find((s) => s.id === h.ds)
    if (hasSecret(h.sql, from && spoken(from).kind))
      h = { ...h, sql: `${/^\s*[A-Za-z]+/.exec(h.sql)?.[0].trim() ?? ''} … (not kept: may contain a password)` }
    if (this.history[0]?.sql === h.sql && this.history[0].ds === h.ds && this.history[0].agent === h.agent) this.history.shift()
    this.history.unshift(h)
    // Agents ask a lot; what the person ran must not go for it.
    if (h.agent) {
      const theirs = this.history.filter((x) => x.agent)
      if (theirs.length > 100) this.history.splice(this.history.lastIndexOf(theirs.at(-1)!), 1)
    }
    this.history.length = Math.min(this.history.length, 300)
    this.historyTimer ??= setTimeout(() => {
      this.historyTimer = undefined
      void this.host.storage.set('history', this.history).catch(() => {})
    }, 1500)
  }

  private async readSide(
    j: Job,
    s: DataSource,
    c: Connection,
    t: TableInfo,
    side: { ref: ObjRef; where?: string },
    names: string[],
    put: (rows: Cell[][]) => void
  ): Promise<void> {
    let at: number[] = [],
      n = 0
    await c.run(exportSelect(s, t, side), {
      columns: (l) => {
        at = names.map((z) => l.findIndex((w) => w.name === z))
      },
      rows: (rows) => {
        if (j.cancelled) throw new DbError('Cancelled')
        put(rows.map((r) => at.map((i) => r[i] ?? null)))
        this.progress(j, `${side.ref.name}: ${(n += rows.length)}`)
        return true
      }
    })
  }
  /** Someone may have worked on the target while the differences were being read. */
  private async checkTarget(j: Job, d: DataDiff, only: DiffStatus[]): Promise<void> {
    if (this.source(d.ds).readOnly || !d.rows.some((r) => r.b && only.includes(r.status))) return
    const s = this.source(d.ds),
      o = await this.own(j, s, d.ref.catalog),
      now = stillSame(d, only)
    try {
      const t = (await o.driver.describe(o.conn, d.ref.schema ?? '', d.ref.name))[0]
      if (!t) throw new DbError(`${d.ref.name} was not found`)
      await this.readSide(
        j,
        s,
        o.conn,
        t,
        d,
        d.columns.map((c) => c.name),
        (r) => now.add(r)
      )
      now.end()
    } finally {
      await shut(o)
    }
  }
  /** Table structures of recent pages, so paging does not read the catalog every time. */
  private readonly shapes = new Map<string, { at: number; table: TableInfo | undefined }>()
  private async shape(s: DataSource, c: Connection, d: Driver, ref: ObjRef, fresh: boolean): Promise<TableInfo | undefined> {
    const id = JSON.stringify([s.id, ref.catalog ?? '', ref.schema ?? '', ref.name]),
      have = this.shapes.get(id)
    if (have && !fresh && Date.now() - have.at < 60_000) return have.table
    const table = (await d.describe(c, ref.schema ?? '', ref.name))[0]
    if (this.shapes.size > 200) this.shapes.clear()
    this.shapes.set(id, { at: Date.now(), table })
    return table
  }
  private forgetShapes(ds: string): void {
    for (const k of this.shapes.keys()) if (baseId((JSON.parse(k) as string[])[0]!) === baseId(ds)) this.shapes.delete(k)
  }

  /** Something that saves. What ends says itself what became of it. */
  private async stoppable<T>(run: string | undefined, stop: () => Promise<unknown>, work: Promise<T>): Promise<T> {
    if (run)
      this.stops.set(run, async () => {
        await within(stop(), 5000)
        return true
      })
    try {
      return await work
    } finally {
      if (run) this.stops.delete(run)
    }
  }
  /** `going` throws once the read was stopped, for work between two queries. */
  private async read<T>(
    p: { ds: string; ref: ObjRef; run?: string },
    f: (c: Connection, d: Driver, going: () => void) => Promise<T>
  ): Promise<T> {
    const s = this.sessions.get(p.ds, p.ref.catalog, 'data')
    let mine = false,
      stopped = false,
      ending: Promise<void> | undefined,
      out: (e: Error) => void = () => {}
    const halt = () => new DbError('Cancelled', { code: 'STOPPED' }),
      going = () => {
        if (stopped) throw halt()
      },
      early = new Promise<never>((_, fail) => (out = fail))
    const stop = async (force?: boolean) => {
      // Tables can share the session of the consoles, where an error may end the transaction.
      if (mine && !force && s.inTx) return false
      stopped = true
      if (mine) await (ending = s.cancel())
      else out(halt())
      return true
    }
    if (p.run) this.stops.set(p.run, stop)
    const work = s.use(
      async (c, d) => {
        try {
          going()
          const v = await aside(s, c, this.source(p.ds).kind, () => f(c, d, going))
          going()
          return v
        } finally {
          // Sent late, it would hit the next query on this connection.
          await ending?.catch(() => {})
        }
      },
      undefined,
      () => {
        mine = true
      }
    )
    try {
      return await Promise.race([work, early])
    } catch (e: any) {
      // That its connection had to be closed is worth telling.
      throw stopped && e.code !== 'CLOSED' && !e.stuck ? halt() : e
    } finally {
      if (p.run) this.stops.delete(p.run)
    }
  }
  private async page(s: DataSource, c: Connection, d: Driver, p: PageRequest, going = () => {}): Promise<PageResult> {
    const t0 = performance.now(),
      limit = Math.min(Math.max(1, p.limit), 5000),
      ms = () => Math.round(performance.now() - t0)
    if (d.browse) {
      const r = await d.browse(c, p.ref, {
          offset: p.offset,
          limit,
          ...(p.where ? { where: p.where } : {}),
          ...(p.orderBy ? { orderBy: p.orderBy } : {})
        }),
        t = trimPage(r.rows)
      return {
        columns: r.columns,
        rows: t.rows,
        cut: t.cut,
        hasMore: r.hasMore || !t.full,
        key: s.readOnly ? [] : r.key,
        sql: r.statement,
        ms: ms(),
        ...(s.readOnly ? { readOnlyReason: 'read-only' } : r.readOnlyReason ? { readOnlyReason: r.readOnlyReason } : {})
      }
    }
    for (const part of [p.where, p.orderBy]) if (part) checkFragment(s, part)
    const table = await this.shape(s, c, d, p.ref, !!p.fresh)
    going()
    let key = keyOf(table),
      rowId: string | undefined,
      reason: string | undefined
    if (table && table.kind !== 'table') {
      key = []
      reason = 'view'
    } else if (s.readOnly) {
      key = []
      reason = 'read-only'
    } else if (s.kind === 'clickhouse') {
      key = []
      reason = 'clickhouse'
    } else if (!key.length) {
      if (s.kind === 'sqlite' && hasRowId(table)) {
        rowId = 'rowid'
        key = ['rowid']
      } else reason = 'no-key'
    }
    const sql = selectPage(s.kind, table, p.ref, {
      offset: p.offset,
      limit: limit + 1,
      ...(p.where ? { where: p.where } : {}),
      ...(p.orderBy ? { orderBy: p.orderBy } : {}),
      ...(rowId ? { rowId } : {})
    })
    // These have no OFFSET, so earlier rows are read and passed over.
    const skip = isCql(s.kind) || isJdbc(s.kind) ? p.offset : 0
    let columns: Column[] = [],
      seen = 0
    const rows: Cell[][] = []
    await c.run(
      sql,
      {
        columns: (x) => {
          columns = x
        },
        rows: (r) => {
          for (const x of r) if (seen++ >= skip && rows.length <= limit) rows.push(x)
          return rows.length <= limit
        }
      },
      { maxRows: skip + limit + 1 }
    )
    if (table)
      columns = columns.map((x) => {
        const i = table.columns.find((y) => y.name === x.name)
        return i
          ? {
              name: x.name,
              type: i.type,
              kind:
                x.kind === 'number' && kindOfType(baseType(i)) === 'bool' && s.kind !== 'sqlite'
                  ? 'bool'
                  : kindOfType(baseType(i)) === 'number'
                    ? 'number'
                    : x.kind
            }
          : x
      })
    const more = rows.length > limit,
      t = trimPage(rows.slice(0, limit))
    return {
      columns,
      rows: t.rows,
      cut: t.cut,
      hasMore: more || !t.full,
      key,
      sql: selectPage(s.kind, undefined, p.ref, {
        offset: p.offset,
        limit,
        ...(p.where ? { where: p.where } : {}),
        ...(p.orderBy ? { orderBy: p.orderBy } : {})
      }),
      ms: ms(),
      ...(table ? { table } : {}),
      ...(reason ? { readOnlyReason: reason } : {})
    }
  }

  private async changes(
    p: { ds: string; ref: ObjRef; changes: RowChange[]; types?: Record<string, string>; dryRun?: boolean; session?: string; run?: string },
    onRow?: (n: number) => void
  ): Promise<string[]> {
    const s = this.source(p.ds)
    if (s.readOnly && !p.dryRun) throw new DbError('This data source is read-only', { code: 'READ_ONLY' })
    const session = this.sessions.get(p.ds, p.ref.catalog, p.session ? `c:${p.session}` : 'data')
    const turn = new Turn()
    const work = session.use(async (c, d) => {
      turn.come()
      if (d.applyChanges)
        return d.applyChanges(c, p.ref, p.changes, !!p.dryRun).catch((x) => {
          if (x.saved === undefined) throw x
          const e = doubtful(x, c) ? unsure(x) : x
          throw around(e, e.message + kept(x.saved, e.unsure))
        })
      const ms = written(s.kind) === 'sqlserver',
        tx = !p.dryRun && hasTx(s) && !!c.begin,
        // A console that shares the session has a transaction open: these go into it, and only they can be taken back here.
        join = async () => {
          await c.run(ms ? 'SAVE TRANSACTION odbt_edit' : 'SAVEPOINT odbt_edit', quiet)
          joined = true
        },
        leave = () => wentBack(c, ms ? 'ROLLBACK TRANSACTION odbt_edit' : 'ROLLBACK TO SAVEPOINT odbt_edit')
      let joined = false
      // In PostgreSQL also what is only read ends the transaction where it is stopped.
      if (tx && session.inTx) await turn.hold(join)
      const ready = async () => {
        turn.come()
        const info = (await d.describe(c, p.ref.schema ?? '', p.ref.name))[0]
        turn.come()
        const types = Object.fromEntries((info?.columns ?? []).map((x) => [x.name, baseType(x)]))
        // Without a fixed structure, what `describe` knows comes from a few rows, and not from the ones that were edited.
        if (d.browse) for (const [n, type] of Object.entries(p.types ?? {})) if (type !== 'null') types[n] = type
        const identity = written(s.kind) === 'postgres' ? (info?.columns ?? []).filter((x) => x.auto).map((x) => x.name) : []
        const preview = p.changes.map((ch) => changeSql(s.kind, p.ref, ch, types, 'inline', identity).sql)
        if (p.dryRun) return { info, types, identity, preview }
        const key = keyOf(info),
          own = s.kind === 'sqlite' && !key.length && hasRowId(info) ? ['rowid'] : key
        // An edit may only ever name one row, whatever the caller says its key is.
        for (const ch of p.changes)
          if (ch.type !== 'insert' && (!own.length || own.some((k) => !(k in (ch.key ?? {})))))
            throw new DbError(
              info?.unknown?.includes('primary key')
                ? 'The key of this table could not be read'
                : 'This table has no key that names a single row'
            )
        if (ms) {
          const pages = new CodePages(c, p.ref)
          for (const x of info?.columns ?? [])
            await pages.check(
              x,
              p.changes.map((ch) => {
                const v = ch.values?.[x.name]
                return typeof v === 'string' ? v : undefined
              })
            )
        }
        return { info, types, identity, preview }
      }
      const { info, types, identity, preview } = await (p.dryRun ? aside(session, c, s.kind, ready) : ready()).catch(async (x) => {
        // Whatever it says then, it is for that.
        const e = c.open && turn.over && !x.stuck ? new DbError('Cancelled') : x
        throw !joined || (await leave()) || !c.open ? e : stuck(e)
      })
      if (p.dryRun) return preview
      if (tx && !joined)
        await turn.hold(async () => {
          await session.ensureTx(c)
          await (session.inTx ? join() : c.begin!())
        })
      let done = 0
      // SQL Server takes a value for an identity column only when told so, one table at a time.
      const ids = ms ? new Set(info?.columns.filter((x) => x.auto).map((x) => x.name)) : undefined,
        given = (ch: RowChange) =>
          ch.type === 'insert' && Object.entries(ch.values ?? {}).some(([n, v]) => !!ids?.has(n) && v !== null && typeof v !== 'object')
      let on = false
      const numbers = async (want: boolean) => {
        if (want !== on) {
          await c.run(`SET IDENTITY_INSERT ${qualify(s.kind, p.ref)} ${want ? 'ON' : 'OFF'}`, quiet)
          on = want
        }
      }
      const [before, after] =
        isMy(s.kind) && p.changes.some((ch) => ch.type === 'insert') ? [KEEP_ZERO, 'SET SESSION sql_mode = @odbt_mode'] : []
      try {
        if (before) await c.run(before, quiet)
        for (const [i, ch] of p.changes.entries()) {
          turn.come()
          if (ch.type === 'insert') await numbers(given(ch))
          const b = changeSql(s.kind, p.ref, ch, types, d.params, identity),
            r = await c.run(b.sql, quiet, { params: b.params })
          if (r.affected !== undefined && r.affected !== 1 && s.kind !== 'clickhouse' && !isCql(s.kind))
            throw new DbError(
              r.affected === 0
                ? `The row was changed or deleted by someone else: ${preview[i]}`
                : `This would change ${r.affected} rows: ${preview[i]}`,
              { code: 'NOT_ONE_ROW' }
            )
          done++
          if (onRow && done % 100 === 0) onRow(done)
        }
        await numbers(false)
        // Most rows bring no number of their own, and then there is nothing to look up.
        const numbered = (info?.columns ?? [])
          .filter(
            (x) =>
              (x.auto || /\bnextval\(/.test(x.default ?? '')) &&
              p.changes.some((ch) => {
                const v = ch.type === 'insert' ? ch.values?.[x.name] : undefined
                return v !== undefined && v !== null && typeof v !== 'object'
              })
          )
          .map((x) => x.name)
        if (numbered.length) await followRows(c, s.kind, p.ref, numbered)
        if (after) await c.run(after, quiet)
        if (tx && !joined) await commit(c)
      } catch (x: any) {
        const back = !joined || (await leave()),
          // In Oracle nothing else ends the transaction, so it may still be in it.
          e = (!tx && doubtful(x, c)) || (!back && c.open && written(s.kind) === 'oracle') ? unsure(x) : x
        if (tx && !joined) await c.rollback!().catch(() => {})
        if (after) await c.run(after, quiet).catch(() => {})
        await numbers(false).catch(() => {})
        throw around(e, e.message + kept(tx ? 0 : done, e.unsure) + (back || !c.open ? '' : STUCK))
      }
      return preview
    })
    return this.stoppable(
      p.run,
      () => turn.stop(() => session.cancel()),
      turn.or(work).catch((e) => {
        // Its connection was closed by somebody.
        throw turn.came && !p.dryRun && e.code === 'CLOSED' ? unsure(e) : e
      })
    )
  }

  private async endImport(id: string, save: boolean): Promise<number> {
    const i = this.imports.get(id)
    if (!i) return 0
    this.imports.delete(id)
    await i.tail
    const o = i.o!,
      { conn } = o,
      undo = async () => {
        if (i.tx) await conn.rollback!()
        if (i.made && (i.tx || !i.writer.written)) await conn.run(i.made, quiet).catch(() => {})
      }
    try {
      if (!save) await o.line.waiting(undo())
      else
        await i.step(async () => {
          await i.writer.finish()
          if (i.tx) await i.commit()
        })
    } catch (x: any) {
      if (!save) throw x
      const e = !i.tx && doubtful(x, conn) ? unsure(x) : x
      if (e.unsure && i.tx) throw e
      // Stopped before the commit was sent, or refused.
      await undo().catch(() => {})
      throw around(e, e.message + (i.tx ? '\nNothing was saved.' : `\n${i.writer.written} rows before this were saved.`))
    } finally {
      this.stops.delete(id)
      await shut(o)
    }
    return save || !i.tx ? i.writer.written : 0
  }

  private async search(p: { ds: string; catalog?: string; schema: string; text: string; tables?: string[] }): Promise<string> {
    const s = this.source(p.ds),
      k = s.kind
    if ((!DIALECTS[k].sql && k !== 'mongodb') || k === 'dynamodb' || isCql(k) || k === 'couchbase')
      throw new DbError(`${DIALECTS[k].label}: search is not available`)
    return this.job(async (j) => {
      const o = await this.own(j, s, p.catalog)
      const hits: { ref: ObjRef; columns: Column[]; rows: Cell[][]; where: string; more: boolean }[] = [],
        skipped: string[] = []
      try {
        const tables = (await o.driver.describe(o.conn, p.schema)).filter(
          (t) => t.kind !== 'view' && (!p.tables || p.tables.includes(t.name))
        )
        for (const [i, t] of tables.entries()) {
          if (j.cancelled) throw new DbError('Cancelled')
          this.progress(j, `${i + 1}/${tables.length} ${t.name}`)
          const cols = t.columns.filter((c) => kindOfType(baseType(c)) !== 'binary')
          if (!cols.length) continue
          const ref: ObjRef = {
            ...(p.catalog ? { catalog: p.catalog } : {}),
            schema: p.schema,
            name: t.name,
            kind: t.kind === 'collection' ? 'collection' : 'table'
          }
          const where =
            k === 'mongodb'
              ? JSON.stringify({
                  $or: cols
                    .filter((c) => /string/.test(c.type))
                    .map((c) => ({ [c.name]: { $regex: p.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }))
                })
              : cols
                  .flatMap(
                    (c) =>
                      likeSql(s.kind, { name: c.name, type: baseType(c), kind: kindOfType(baseType(c)) }, p.text, 'contains', true) ?? []
                  )
                  .join(' OR ')
          if (!where || where === '{"$or":[]}') continue
          try {
            const r = await this.page(s, o.conn, o.driver, { ref, offset: 0, limit: 20, where })
            if (r.rows.length)
              hits.push({
                ref,
                columns: r.columns,
                rows: r.rows.map((x) => x.map((c) => (typeof c === 'string' ? c.slice(0, 200) : c))),
                where,
                more: r.hasMore
              })
          } catch (e: any) {
            if (j.cancelled) throw e
            skipped.push(`${t.name}: ${e.message.split('\n')[0]}`)
          }
        }
      } finally {
        await shut(o)
      }
      return { hits, skipped }
    }).id
  }

  private stopped = false
  async stop(): Promise<void> {
    this.stopped = true
    // Startup SQL has no end of its own.
    for (const x of this.coming) x.cut()
    this.structures.stop()
    clearTimeout(this.again)
    await this.agents.stop()
    if (this.historyTimer) {
      clearTimeout(this.historyTimer)
      await this.host.storage.set('history', this.history).catch(() => {})
    }
    const running = [...this.jobs.values()].filter((j) => !j.state.done)
    for (const j of running) {
      j.cancelled = true
      j.cancel().catch(() => {})
    }
    await within(Promise.all(running.map((j) => j.ended)), 2000)
    await within(Promise.all([...this.imports.keys()].map((id) => this.endImport(id, false))), 2000)
    await this.sessions.closeAll()
    await within(leave(), 2000)
    await within(this.saving, 2000)
    this.folder?.unfollow()
    this.folder = undefined
    clearTimeout(this.retry)
    await this.files.dispose()
  }
}

/** Those where a wrong edit is taken back as a whole, and a name can be followed to its table. */
const editsResults = (kind: DbKind): boolean =>
  (isPg(kind) && kind !== 'redshift') || isMy(kind) || ['sqlserver', 'oracle', 'sqlite'].includes(kind)
/** The table a name stands for in this session. */
async function whereIs(
  c: Connection,
  kind: DbKind,
  q: { name: string; schema?: string }
): Promise<{ schema: string; name: string } | undefined> {
  const path = [...(q.schema ? [q.schema] : []), q.name].map((x) => quoteId(kind, x)).join('.'),
    one = async (sql: string, schema = q.schema) => {
      if (schema) return { schema, name: q.name }
      const r = (await query(c, sql))[0],
        at = r && Object.values(r)[0]
      return at ? { schema: String(at), name: q.name } : undefined
    }
  if (isPg(kind)) {
    const r = (
      await query(
        c,
        `SELECT n.nspname AS s, r.relname AS n FROM pg_class r JOIN pg_namespace n ON n.oid = r.relnamespace WHERE r.oid = to_regclass(${literal(kind, path)})`
      )
    )[0]
    return r && { schema: r['s'], name: r['n'] }
  }
  if (isMy(kind)) return one('SELECT DATABASE() AS s')
  if (kind === 'oracle') return one("SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS s FROM dual")
  if (kind === 'sqlserver') {
    const id = `OBJECT_ID(${literal(kind, path)})`,
      r = (await query(c, `SELECT OBJECT_SCHEMA_NAME(${id}) AS s, OBJECT_NAME(${id}) AS n`))[0]
    return r?.['s'] ? { schema: r['s'], name: r['n'] } : undefined
  }
  // A temporary table goes before one of the same name.
  if (!q.schema && (await query(c, `SELECT 1 AS x FROM sqlite_temp_master WHERE lower(name) = lower(${literal(kind, q.name)})`)).length)
    return undefined
  return { schema: q.schema ?? 'main', name: q.name }
}
/** How many different values of a column are listed. */
const VALUES = 200
const tableOf = (kind: DbKind, ref: ObjRef): string => `${qualify(kind, ref)}${kind === 'sqlserver' || kind === 'oracle' ? ' t' : ''}`
const sameMark = (a: { ds: string; ref: ObjRef }, b: { ds: string; ref: ObjRef }): boolean =>
  lookKey(a) + a.ref.kind + (a.ref.detail ?? '') === lookKey(b) + b.ref.kind + (b.ref.detail ?? '')
const lookKey = (p: { ds: string; ref: ObjRef }): string =>
  JSON.stringify([baseId(p.ds), p.ref.catalog ?? '', p.ref.schema ?? '', p.ref.name])
/** What a batch that failed has saved: nothing, its first changes, or nobody knows. */
const kept = (n: number, unsure?: boolean): string => (n ? `\nThe first ${n} change(s) were saved.` : unsure ? '' : '\nNothing was saved.')
/** Ends a connection, whether or not the server still answers. */
async function shut(o: Opened): Promise<void> {
  await within(o.conn.close(), 2000)
  o.cut()
  o.release()
}
/** Something that waits for its turn on a session others work on as well: stopping it may not hit what runs before it. */
class Turn {
  came = false
  private stopped = false
  private out: (e: Error) => void = () => {}
  private readonly early = new Promise<never>((_, fail) => {
    this.out = fail
  })
  /** To be called when the turn has come, and between the steps of what is done then. */
  readonly come = (): void => {
    if (this.stopped) throw new DbError('Cancelled')
    this.came = true
  }
  get over(): boolean {
    return this.stopped
  }
  private held = false
  /** For a step that must not be hit, as what was done before it would go with it. A stop counts once it is done. */
  async hold(step: () => Promise<unknown>): Promise<void> {
    this.come()
    this.held = true
    await step().finally(() => (this.held = false))
  }
  async stop(running: () => Promise<unknown>): Promise<void> {
    this.stopped = true
    if (this.held) return
    if (this.came) await running()
    // It does nothing any more when its turn comes.
    else this.out(new DbError('Cancelled'))
  }
  or<T>(work: Promise<T>): Promise<T> {
    this.early.catch(() => {})
    work.catch(() => {})
    return Promise.race([work, this.early])
  }
}
/** An import on its way, from before there is a connection until that is closed. The window sends it in pieces, and a stop between two of them counts, too. */
class Import {
  o: Opened | undefined
  readonly line = new Line()
  writer!: RowWriter
  tx = false
  /** Takes the table back that was made for it. */ made: string | undefined
  tail: Promise<void> = Promise.resolve()
  private stopped = 0
  private busy = false
  private committing = false
  private out: (e: Error) => void = () => {}
  private readonly early = new Promise<never>((_, fail) => {
    this.out = fail
  })
  constructor() {
    this.early.catch(() => {})
  }
  readonly stop = async (): Promise<boolean> => {
    const again = this.stopped && Date.now() - this.stopped > 3000
    this.stopped ||= Date.now()
    if (!this.o) {
      this.out(new DbError('Cancelled'))
      this.line.cut()
    }
    // The second time, some seconds later, and at once under a commit, as no database takes that back.
    else if (again || this.committing) this.o.cut()
    else if (this.busy) await within(this.o.conn.cancel(), 5000)
    return true
  }
  /** To be asked before everything that changes something: not every database can be stopped, and what it was at may go on. */
  readonly going = (): void => {
    if (this.stopped) throw new DbError('Cancelled')
  }
  /** The connection for it, which nobody wants any more when it was stopped meanwhile. */
  async connect(opening: Promise<Opened>): Promise<Opened> {
    try {
      const o = await Promise.race([opening, this.early])
      this.going()
      return (this.o = o)
    } catch (e) {
      void opening.then(shut, () => {})
      throw e
    }
  }
  async step<T>(f: () => Promise<T>): Promise<T> {
    this.going()
    this.busy = true
    try {
      return await this.o!.line.waiting(f())
    } finally {
      this.busy = false
    }
  }
  commit(): Promise<void> {
    this.going()
    this.committing = true
    return commit(this.o!.conn)
  }
}
const countOf = (r: Record<string, any>[]): number => Number(Object.values(r[0] ?? { n: 0 })[0])
/** Columns that name exactly one row: the primary key, else a unique index without NULLs. */
function keyOf(t: TableInfo | undefined): string[] {
  if (!t) return []
  if (t.primaryKey?.columns.length) return t.primaryKey.columns
  return (
    t.indexes.find(
      (i) =>
        i.unique &&
        !(i.def && (i.constraint || !/^CREATE UNIQUE INDEX /.test(i.def))) &&
        !/ WHERE /.test(i.def ?? i.body ?? '') &&
        !/\(\d+\)|^\(\(/.test(i.body ?? '') &&
        i.columns.length &&
        i.columns.every((c) => t.columns.some((x) => x.name === c && !x.nullable))
    )?.columns ?? []
  )
}
/** SQLite numbers the rows of a table without a key itself, unless told not to. */
const hasRowId = (t: TableInfo | undefined): boolean =>
  t?.kind === 'table' && t.suffix !== 'WITHOUT ROWID' && !t.columns.some((x) => x.name.toLowerCase() === 'rowid')
/** Statements that may hold a password in any of the places databases take one. Better a gap in the history than a password on disk. */
function hasSecret(sql: string, kind?: DataSource['kind']): boolean {
  if (kind === 'redis') return /^\s*(auth|acl|hello|migrate|eval\w*|fcall\w*)\b|\b(requirepass|masterauth|masteruser|\w*pass\w*)/i.test(sql)
  if (
    /(password|passwd|passphrase|pwd|secret|credentials?|identified|api_?key|access_?key|sas_?token|private_?key)\b|\bpass\s*[:=]|\bsp_(addlogin|password|addlinkedsrvlogin|addlinkedserver|addapprole|setapprole)\b|\b(openrowset|opendatasource|crypt|hashbytes|pgp_sym_\w+|encrypt\w*|decrypt\w*|aes_\w+|dblink\w*)\s*\(|\bdb\s*\.\s*auth\s*\(/i.test(
      sql
    )
  )
    return true
  // user:password@host, and ClickHouse functions that take a password by position.
  return (
    /:\/\/[^\s/@:'"]*:[^\s/@]+@/.test(sql) ||
    (kind === 'clickhouse' && /\b(s3|gcs|azureBlobStorage|mysql|postgresql|mongodb|redis|remote|jdbc|odbc)\w*\s*\(/i.test(sql))
  )
}
/** WHERE and ORDER BY text goes into a SELECT; it must not be able to end it. */
function checkFragment(s: DataSource, part: string): void {
  // An open quote would swallow the SQL after it, and let a second fragment close it. The mark shows if one does.
  const code = codeOnly(`${part}\n\u0001`, s.kind)
  if (!code.endsWith('\u0001')) throw new DbError('Unclosed quote or comment in the filter')
  if (code.includes(';')) throw new DbError('A filter cannot contain ;')
  let depth = 0
  for (const c of code) {
    if (c === '(') depth++
    else if (c === ')' && --depth < 0) throw new DbError('Unbalanced ) in the filter')
  }
  if (hasComment(part, s.kind)) throw new DbError('A filter cannot contain comments')
  guard({ ...s, readOnly: true }, `SELECT 1 WHERE ${part}`)
}

/** Whether statements that ran left foreign key checks off, or the mode and time zone of a dump, which puts them back further down. */
function unsettled(ran: string[]): boolean {
  let keys = false,
    mode = false,
    dump = false,
    dates = false
  for (const s of ran) {
    // A long INSERT, or a value that reads like a setting, is none.
    if (!/^\s*(set|pragma|declare @language|\/\*!)/i.test(s)) continue
    if (/^\s*set\s+dateformat\b/i.test(s)) dates = true
    else if (/\bset\s+language\b/i.test(s)) dates = false
    if (/\bforeign_key(_check)?s\s*=/i.test(s)) keys = /\bforeign_key(_check)?s\s*=\s*(0|off)\b/i.test(s)
    if (/@odbt_sql_mode\s*=/i.test(s)) dump = true
    if (dump && /\bsql_mode\s*=/i.test(s)) mode = !/\bsql_mode\s*=\s*@odbt_sql_mode\b/i.test(s)
  }
  return keys || mode || dates
}
function exportSelect(s: DataSource, table: TableInfo | undefined, f: { ref: ObjRef; where?: string; orderBy?: string }): string {
  for (const part of [f.where, f.orderBy]) if (part) checkFragment(s, part)
  const one = selectPage(s.kind, table, f.ref, {
    offset: 0,
    limit: 1,
    ...(f.where ? { where: f.where } : {}),
    ...(f.orderBy ? { orderBy: f.orderBy } : {})
  })
  return one
    .replace(
      s.kind === 'sqlserver' || s.kind === 'oracle' ? / OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY$/ : / LIMIT 1( ALLOW FILTERING)?$/,
      '$1'
    )
    .replace(/ ORDER BY \(SELECT NULL\)(\$1)?$/, '')
    .replace(/\$1$/, '')
}
/** Whether nothing of the tables themselves stays behind. */
const complete = (parts: Part[], a: DbKind, b: DbKind) =>
  copyParts(a, b).every((p) => p === 'views' || p === 'routines' || parts.includes(p))
/** Whether tables have triggers that need a function, which is no part of them. */
const calls = (kind: DbKind, objects: ObjInfo[], tables: string[]) =>
  isPg(kind) && objects.some((x) => x.kind === 'trigger' && tables.includes(x.detail ?? ''))
const beside = (a: string, from: ObjRef, b: string, to: ObjRef) =>
  a === b && (from.catalog ?? '') === (to.catalog ?? '') && (from.schema ?? '') === (to.schema ?? '')
/** The name of the workbench made for a workspace on another machine. */
const benchOf = (workspace: string) => createHash('sha256').update(workspace).digest('hex').slice(0, 16)
const untitled = async (root: string) => (await readdir(root).catch(() => [])).some((x) => /^untitled.*\.orcadb$/.test(x))
/** Orca puts what + makes at the root of the workspace. Git's own list on this computer keeps it out of the changes. */
async function ignoreUntitled(root: string): Promise<void> {
  const file = join(await gitDir(root), 'info/exclude'),
    line = '/untitled*.orcadb',
    text = existsSync(file) ? await readFile(file, 'utf8') : ''
  if (text.split(/\r?\n/).includes(line)) return
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`)
}
/** What a connection is made with. */
const wire = ({
  name: _,
  color: __,
  folder: ___,
  folderColor: ____,
  projects: _____,
  databases: ______,
  careful: _______,
  ...s
}: DataSource) => s
/** The place of a workbench by the workspace its file is in. */
const placeOfHome = (id: string, l: Awaited<ReturnType<Host['workspaces']>>): string | undefined => {
  const listed = l.find((x) => x.id === id)
  if (listed) return listed.place
  const project = /^([^:]+)::/.exec(id)?.[1]
  return /^identity:\w+:local:/.test(id)
    ? ''
    : id.startsWith('folder:')
      ? id
      : project && (l.find((x) => x.project?.key === project)?.place ?? project)
}
/** Keeps only known fields, so nothing secret typed elsewhere ends up in plain storage. */
function clean(given: DataSource): DataSource {
  const s = stored(given)
  if (!DIALECTS[s.kind]) throw new DbError(`Unknown database kind ${s.kind}`)
  const {
    id,
    name,
    kind,
    host,
    port,
    database,
    user,
    file,
    ssl,
    ssh,
    aws,
    options,
    jdbc,
    session,
    color,
    folder,
    folderColor,
    direct,
    projects,
    databases,
    readOnly,
    careful
  } = s
  if (!name?.trim()) throw new DbError('Enter a name')
  if (
    jdbc?.url &&
    (/(pass|passwd|password|passphrase|passcode|credentials?|pwd|token|secret|(secret|private|access|api)[-_]?key)\s*=\s*(?!(true|false)([;&\s]|$))[^;&\s]+/i.test(
      jdbc.url
    ) ||
      /\/\/[^/@?;]*:[^/@?;]+@|:[^/@:?;]+\/[^/@?;]+@/.test(jdbc.url))
  )
    throw new DbError('Put the password in the password field, not in the URL')
  return JSON.parse(
    JSON.stringify({
      id: id || randomUUID(),
      name: name.trim(),
      kind,
      host,
      port,
      database,
      user,
      file,
      ssl,
      ssh,
      aws: aws && (kind === 'keyspaces' || kind === 'dynamodb') ? { auth: aws.auth, profile: aws.profile } : undefined,
      options,
      jdbc,
      session: session && Object.values(session).some((x) => x !== undefined && x !== '' && x !== false) ? session : undefined,
      color,
      folder: folder?.trim() || undefined,
      folderColor: (folder?.trim() && folderColor) || undefined,
      direct: direct || undefined,
      projects: projects?.length ? projects.map(({ key, name, git }) => ({ key, name, git })) : undefined,
      databases: databases?.length ? databases : undefined,
      readOnly,
      careful: careful || undefined
    })
  ) as DataSource
}
/** The servers that get to see a secret of a source. The passphrase of a key goes to none. */
const seenBy = (s: DataSource, f: keyof Secrets): string => (f === 'sshPassphrase' ? '' : goesTo(s)[f === 'sshPassword' ? 'ssh' : 'db'])
/** Moves options that are secrets by their name out of the source, which is stored as plain text. */
function hideOptions(source: DataSource, given: Secrets | undefined, old: Secrets): { source: DataSource; secrets: Secrets } {
  const before = old.options ? (JSON.parse(old.options) as Record<string, string>) : {},
    kept: Record<string, string> = {},
    options = { ...source.options }
  for (const [k, v] of Object.entries(options)) {
    if (!isSecret(k, v)) continue
    if (v !== MASK) kept[k] = v
    else if (before[k] !== undefined) kept[k] = before[k]
    options[k] = MASK
  }
  const text = Object.keys(kept).length ? JSON.stringify(kept) : ''
  return {
    source: { ...source, ...(source.options ? { options } : {}) },
    secrets: { ...given, ...(text !== (old.options ?? '') ? { options: text } : {}) }
  }
}
export type Methods = Service['methods']
