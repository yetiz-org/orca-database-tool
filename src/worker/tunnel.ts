import { AsyncLocalStorage } from 'node:async_hooks'
import dns from 'node:dns'
import { readFile } from 'node:fs/promises'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import ssh2 from 'ssh2'
import type { DataSource, Secrets } from '../shared/types.ts'
import { DbError } from './drivers/base.ts'
import { unwatched } from './line.ts'
import { type Seat, overOrca, overSsh } from './far.ts'
import type { Mux } from './far/mux.ts'
import type { Bench } from './far/workbench.ts'
import { type SshHost, expandHome, fingerprint, hostKeyOrder, judgeKey, knownKeys, sshHost } from './ssh-config.ts'

export interface Tunnel {
  port: number
  readonly open: boolean
  /** Why the last connection could not go on from the SSH host. */ readonly refused: string | undefined
  close(): void
}
export interface HostKeys {
  get(host: string): Promise<string | null>
  set(host: string, fingerprint: string): Promise<void>
}
export const expand = expandHome
type Ssh = NonNullable<DataSource['ssh']>
type Client = any
/** An SSH host to go through, or several when its config says so, and what signs in there; or a machine that Orca has a terminal on. */
export type Leg =
  { ssh: Ssh; secrets: Secrets; /** Those of the alias, where they were looked up before. */ hosts?: SshHost[] } | { orca: Seat }
/** One SSH server on the way, and the ways to sign in there. */
interface Hop {
  host: string
  port: number
  keyAlias?: string
  user: string
  auth: any[]
  notes: string[]
  anyKey?: boolean
  /** The host that localhost is seen from. */ seenFrom?: string
}

interface Carrier {
  /** The way in that is there already. */ port: number
  /** Opens one to another address, on a port of its own. */ to: (host: string, port: number) => Promise<number>
}
const carrier = new AsyncLocalStorage<Carrier>()
/** Runs `f` so that whatever it connects to is reached through SSH. A server may send a driver on to another one, and no driver lets its caller take that over. */
export const carried = <T>(c: Carrier, f: () => T): T => carrier.run(c, f)
/** Names it was asked for, which only the other end may know: each goes by an address that is nobody's until it is connected to. */
const names = new WeakMap<Carrier, string[]>()
function standIn(host: string): string | undefined {
  const c = carrier.getStore()
  if (!c || net.isIP(host)) return undefined
  const l = names.get(c) ?? [],
    i = l.includes(host) ? l.indexOf(host) : l.push(host) - 1
  names.set(c, l)
  return `240.0.${i >> 8}.${i & 255}`
}
const nameOf = (c: Carrier, host: string): string => {
  const m = /^240\.0\.(\d+)\.(\d+)$/.exec(host)
  return (m && names.get(c)?.[Number(m[1]) * 256 + Number(m[2])]) || host
}
const [ask, askLater] = [dns.lookup, dns.promises.lookup] as ((...a: any[]) => any)[]
dns.lookup = ((host: string, ...a: any[]) => {
  const address = standIn(host)
  if (!address) return ask!(host, ...a)
  process.nextTick(a.at(-1), null, ...(a[0]?.all ? [[{ address, family: 4 }]] : [address, 4]))
}) as typeof dns.lookup
dns.promises.lookup = (async (host: string, o?: { all?: boolean }) => {
  const address = standIn(host)
  if (!address) return askLater!(host, o)
  return o?.all ? [{ address, family: 4 }] : { address, family: 4 }
}) as typeof dns.promises.lookup
const dial = net.Socket.prototype.connect as (...a: any[]) => net.Socket
net.Socket.prototype.connect = function (this: net.Socket, ...a: any[]) {
  const c = carrier.getStore(),
    // As net.connect() passes them on, as an object, or one by one.
    [first, second] = Array.isArray(a[0]) ? a[0] : a,
    to = typeof first === 'object' ? first : { port: first, host: typeof second === 'string' ? second : undefined }
  if (!c || to.path !== undefined || (to.host === '127.0.0.1' && Number(to.port) === c.port)) return dial.apply(this, a)
  Object.assign(this, { connecting: true })
  const done = (Array.isArray(a[0]) ? a[0] : a).findLast((x: unknown) => typeof x === 'function')
  carrier
    .exit(() => c.to(nameOf(c, to.host || 'localhost'), Number(to.port)))
    .then(
      (port) => this.destroyed || dial.call(this, { ...to, host: '127.0.0.1', port }, done),
      (e) => this.destroy(e)
    )
  return this
} as typeof net.Socket.prototype.connect

/** Offers only the keys the config names, as IdentitiesOnly asks. */
class SomeKeys extends ssh2.BaseAgent {
  constructor(
    private readonly from: any,
    private readonly only: Set<string>
  ) {
    super()
  }
  getIdentities(cb: (e: Error | undefined, keys?: any[]) => void): void {
    this.from.getIdentities((e: Error | undefined, keys: any[] = []) =>
      cb(
        e,
        keys.filter((k) => this.only.has(k.getPublicSSH().toString('base64')))
      )
    )
  }
  sign(...a: any[]): void {
    this.from.sign(...a)
  }
}
const systemAgent = () => process.env['SSH_AUTH_SOCK'] ?? (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined)

/** Many servers ask for the password as a question instead. */
const byPassword = (username: string, password: string) => [
  { type: 'password', username, password },
  {
    type: 'keyboard-interactive',
    username,
    prompt: (_name: string, _text: string, _lang: string, prompts: unknown[], finish: (answers: string[]) => void) =>
      finish(prompts.map(() => password))
  }
]
/** The hop a host of the config describes. The password is meant for the last server only, so no other gets to see it. */
async function hopOf(h: SshHost, secrets: Secrets, last: boolean): Promise<Hop> {
  const auth: any[] = [],
    notes: string[] = [],
    pub = new Set<string>(),
    username = h.user
  for (const file of h.keys.length || h.noKeys ? h.keys : ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((n) => expandHome(`~/.ssh/${n}`))) {
    const text = await readFile(file).catch(() => undefined),
      half = text ? undefined : await readFile(`${file}.pub`).catch(() => undefined)
    if (!text && !half) {
      if (h.keys.length) notes.push(`${file} was not found`)
      continue
    }
    const key: any = ssh2.utils.parseKey(text ?? half!, secrets.sshPassphrase)
    if (key instanceof Error) {
      notes.push(
        /passphrase|decrypt|integrity|encrypted/i.test(key.message)
          ? `${file} needs ${secrets.sshPassphrase ? 'another' : 'a'} passphrase`
          : `${file}: ${key.message}`
      )
      const p: any = ssh2.utils.parseKey(await readFile(`${file}.pub`).catch(() => Buffer.alloc(0)))
      if (!(p instanceof Error)) pub.add(p.getPublicSSH().toString('base64'))
      continue
    }
    pub.add(key.getPublicSSH().toString('base64'))
    if (key.isPrivateKey())
      auth.push({ type: 'publickey', username, key: text!, ...(secrets.sshPassphrase ? { passphrase: secrets.sshPassphrase } : {}) })
  }
  const agent = h.agent ?? systemAgent()
  if (agent) {
    const a = ssh2.createAgent(agent)
    auth.push({ type: 'agent', username, agent: h.keysOnly ? new SomeKeys(a, pub) : a })
  }
  if (last && secrets.sshPassword) auth.push(...byPassword(username, secrets.sshPassword))
  if (!auth.length)
    throw new DbError(`SSH ${h.alias}: no way to sign in. ${notes.join('; ') || 'No key was found and no SSH agent is running'}`)
  return { host: h.host, port: h.port, ...(h.keyAlias ? { keyAlias: h.keyAlias } : {}), user: h.user, auth, notes }
}
/** Servers from the first jump to the host itself, as ~/.ssh/config has them now. */
export async function hostsOf(alias: string, last = true, seen: string[] = []): Promise<SshHost[]> {
  const m = /^(?:ssh:\/\/)?(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(alias),
    name = last ? alias : (m?.[2] ?? alias).replace(/^\[|\]$/g, '')
  if (seen.includes(name) || seen.length > 8) throw new DbError(`SSH ${name}: ProxyJump goes in a circle`)
  const h = await sshHost(name)
  if (!last && m?.[1]) h.user = m[1]
  if (!last && m?.[3]) h.port = Number(m[3])
  if (h.proxyCommand) throw new DbError(`SSH ${name}: ProxyCommand is not supported; use ProxyJump`)
  const before: SshHost[] = []
  // Only the first jump follows its own ProxyJump; the rest are reached from the one before.
  for (const [i, j] of h.jump.entries()) {
    const via = await hostsOf(j, false, [...seen, name])
    before.push(...(i ? via.slice(-1) : via))
  }
  return [...before, h]
}
/** Every server on the way there. */
export const wayOver = (hosts: SshHost[]): string => hosts.map((h) => `${h.user}@${h.host}:${h.port}`).join(' ')
/** With the servers that names in ~/.ssh/config lead to now. This one look decides which tunnel it is, where that goes, and by what name the structure is kept. */
export const looked = (legs: Leg[]): Promise<Leg[]> =>
  Promise.all(
    legs.map((l) =>
      'orca' in l || !l.ssh.alias || l.hosts
        ? l
        : hostsOf(l.ssh.alias).then(
            (hosts) => ({ ...l, hosts }),
            () => l
          )
    )
  )
/** Tells one way from another: '' for none, and nothing where a name leads nowhere. A name may lead elsewhere tomorrow, and that of a machine may be the name of another one, too, so what is behind SSH is not taken for what Orca leads to. */
export function wayThrough(legs: Leg[]): string | undefined {
  const l = legs.map((x) =>
    'orca' in x
      ? `orca ${x.orca.id}`
      : x.ssh.alias
        ? x.hosts && `ssh ${wayOver(x.hosts)}`
        : `ssh ${x.ssh.user?.trim()}@${x.ssh.host?.trim()}:${x.ssh.port || 22}`
  )
  return l.includes(undefined) ? undefined : l.join(' > ')
}
/** What was typed into the data source itself. */
async function ownHop(ssh: Ssh, secrets: Secrets): Promise<Hop> {
  if (!ssh.host?.trim() || !ssh.user?.trim()) throw new DbError('Enter the SSH host and the SSH user')
  const h = { host: ssh.host.trim(), port: ssh.port || 22, user: ssh.user.trim(), notes: [] },
    username = h.user
  if (ssh.auth === 'password') return { ...h, auth: byPassword(username, secrets.sshPassword ?? '') }
  if (ssh.auth === 'agent') {
    const agent = systemAgent()
    if (!agent) throw new DbError('No SSH agent is running')
    return { ...h, auth: [{ type: 'agent', username, agent }] }
  }
  const key = await readFile(expandHome(ssh.keyPath || '~/.ssh/id_ed25519')).catch((e) => {
      throw new DbError(`SSH key file: ${e.message}`)
    }),
    parsed: any = ssh2.utils.parseKey(key, secrets.sshPassphrase)
  if (parsed instanceof Error) throw new DbError(`SSH: ${parsed.message}`)
  return { ...h, auth: [{ type: 'publickey', username, key, ...(secrets.sshPassphrase ? { passphrase: secrets.sshPassphrase } : {}) }] }
}

/** Signs in to one server. The key it shows must be the one known from before: from ~/.ssh/known_hosts, or from the first visit. With `anyKey` only a revoked one is turned away, and none is remembered. */
async function signIn(hop: Hop, from: { client: Client; name: string } | undefined, keys: HostKeys, timeoutMs: number): Promise<Client> {
  const { anyKey } = hop,
    where = `${hop.seenFrom ? `${hop.seenFrom}>` : ''}${hop.host}:${hop.port}`,
    sock =
      from &&
      (await new Promise<Duplex>((ok, fail) => {
        from.client.forwardOut('127.0.0.1', 0, hop.host, hop.port, (e: Error | undefined, s: Duplex) =>
          e ? fail(new DbError(`SSH ${from.name} cannot reach ${where}: ${e.message}`)) : ok(s)
        )
      })),
    mine = await keys.get(where),
    // What the file says of localhost is about this computer.
    known = hop.seenFrom && !hop.keyAlias ? [] : await knownKeys(hop.keyAlias ?? hop.host, hop.keyAlias ? 0 : hop.port),
    client: Client = new ssh2.Client()
  let refused: DbError | undefined, first: string | undefined
  await new Promise<void>((ok, fail) => {
    client.once('ready', () => {
      client.setNoDelay(true)
      ok()
    })
    client.on('error', (e: Error & { level?: string; code?: string }) => {
      // An agent that does not answer is one way less to sign in, not the end.
      if (e.level === 'agent') {
        hop.notes.push(`SSH agent: ${e.message}`)
        return
      }
      fail(
        refused ??
          new DbError(
            `SSH ${where}: ${e.message || e.code || 'no connection'}${/authentication/i.test(e.message) && hop.notes.length ? ` (${hop.notes.join('; ')})` : ''}`
          )
      )
    })
    client.once('close', () => fail(refused ?? new DbError(`SSH ${where}: the server closed the connection`)))
    // It asks by itself every 20 seconds.
    unwatched(() =>
      client.connect({
        host: hop.host,
        port: hop.port,
        username: hop.user,
        ...(sock ? { sock } : {}),
        readyTimeout: timeoutMs,
        keepaliveInterval: 20000,
        authHandler: hop.auth,
        algorithms: { serverHostKey: hostKeyOrder(anyKey ? [] : known) },
        hostVerifier: (key: Buffer, answer: (ok: boolean) => void) => {
          const seen = (client.shown = fingerprint(key)),
            said = judgeKey(key, known)
          if (anyKey) {
            if (known.some((k) => k.revoked && k.blob === key.toString('base64')))
              refused = new DbError(`The SSH host key of ${where} is revoked in ~/.ssh/known_hosts (${seen}).`)
          } else if (said === 'changed')
            refused = new DbError(
              `The SSH host key of ${where} does not match ~/.ssh/known_hosts (${seen}). If the change is expected, remove the old entry with ssh-keygen -R.`
            )
          else if (!said && mine && mine !== seen)
            refused = new DbError(
              `The SSH host key of ${where} changed (${seen}, was ${mine}). If the change is expected, forget the old key in this data source.`,
              { code: 'SSH_HOST_KEY' }
            )
          else if (!said && !mine) first = seen
          answer(!refused)
        }
      } as any)
    )
  }).catch((e) => {
    client.destroy()
    throw e
  })
  if (first) await keys.set(where, first)
  return client
}

/** What a machine reached over Orca does for those behind it, as an SSH server would. */
async function orcaClient(seat: Seat): Promise<Client> {
  const { mux, release } = await overOrca(seat)
  return {
    mux,
    forwardOut: (_: string, __: number, host: string, port: number, done: (e: Error | undefined, s?: Duplex) => void) =>
      void mux.connect({ host, port }).then((s) => done(undefined, s), done),
    on: (_: 'close', f: () => void) => mux.onClose(f),
    end: release
  }
}
/** The first leg could not be gone: the machine itself was not reached, and nobody else was asked anything. */
export class NoExit extends DbError {}
/** Signs in to every leg and each jump host on the way. */
async function reach(legs: Leg[], keys: HostKeys, timeoutMs: number): Promise<Client[]> {
  const chain: Client[] = [],
    [first] = legs,
    exit = first && ('orca' in first ? first.orca.name : first.ssh.alias)
  let name = ''
  try {
    for (const [i, leg] of legs.entries())
      try {
        if ('orca' in leg) {
          chain.push(await orcaClient(leg.orca))
          name = leg.orca.name
          continue
        }
        const { ssh, secrets } = leg
        const hosts = ssh.alias ? (leg.hosts ?? (await hostsOf(ssh.alias))) : [],
          hops = ssh.alias
            ? await Promise.all(hosts.map((h, i) => hopOf(h, secrets, i === hosts.length - 1)))
            : [await ownHop(ssh, secrets)]
        for (const hop of hops) {
          const from = chain.length ? { client: chain.at(-1), name } : undefined,
            seenFrom = i && /^(localhost|127\.|\[?::1)/i.test(hop.host) ? { seenFrom: exit! } : {}
          chain.push(await signIn({ ...hop, anyKey: !!ssh.ignoreHostKey, ...seenFrom }, from, keys, timeoutMs))
          name = hop.host
        }
      } catch (e: any) {
        throw i ? e : new NoExit(e.message, e.code ? { code: e.code } : {})
      }
  } catch (e) {
    for (const c of chain) c.end()
    throw e
  }
  return chain
}
/** Starts the helper on the machine the legs lead to. */
export async function openFar(legs: Leg[], keys: HostKeys, timeoutMs: number): Promise<Far> {
  const chain = await reach(legs, keys, timeoutMs),
    last = chain.at(-1)!,
    leg = legs.at(-1)!
  let mux: Mux
  try {
    mux =
      'orca' in leg
        ? last.mux
        : await overSsh(
            `SSH ${leg.ssh.alias}`,
            (command) => new Promise((ok, fail) => last.exec(command, (e: Error | undefined, s: Duplex) => (e ? fail(e) : ok(s))))
          )
  } catch (e) {
    for (const c of chain) c.end()
    throw e
  }
  for (const c of chain) c.on('close', () => 'orca' in leg || mux.close())
  return {
    lite: () => mux.connect({ lite: true }),
    bench: async (bench) => void (await mux.connect({ bench })).destroy(),
    get open() {
      return mux.open
    },
    close: () => {
      if (!('orca' in leg)) mux.close()
      for (const c of [...chain].reverse()) c.end()
    }
  }
}
/** Files of another machine. */
export interface Far {
  /** Opens SQLite there. */ lite(): Promise<Duplex>
  bench(b: Bench): Promise<void>
  readonly open: boolean
  close(): void
}
/** What a command prints on a machine, by lines, and the host key the machine showed. Not more than the few that are asked for. */
export async function runAt(
  leg: Extract<Leg, { ssh: Ssh }>,
  command: string,
  keys: HostKeys,
  timeoutMs: number
): Promise<{ said: string[]; key: string }> {
  const chain = await reach([leg], keys, timeoutMs)
  let timer: NodeJS.Timeout | undefined
  try {
    return await new Promise((ok, fail) => {
      timer = setTimeout(() => fail(new DbError(`SSH ${leg.ssh.alias}: no answer`)), timeoutMs)
      chain.at(-1)!.exec(command, (e: Error | undefined, s: Duplex) => {
        if (e) return fail(new DbError(`SSH ${leg.ssh.alias}: ${e.message}`))
        let out = ''
        const done = () =>
          ok({
            said: out
              .slice(0, 4096)
              .split(/\r?\n/)
              .map((x) => x.trim())
              .filter(Boolean),
            key: chain.at(-1)!.shown
          })
        s.on('error', fail)
        s.on('close', done)
        s.on('data', (d: Buffer) => {
          out += d
          if (out.length > 4096) done()
        })
      })
    })
  } finally {
    clearTimeout(timer)
    for (const c of chain.reverse()) c.destroy()
  }
}
/** Listens on a loopback port and carries each connection to `host:port` over SSH, through every leg and each jump host on the way. */
export async function openTunnel(legs: Leg[], target: { host: string; port: number }, keys: HostKeys, timeoutMs: number): Promise<Tunnel> {
  const chain = await reach(legs, keys, timeoutMs),
    client = chain.at(-1)!
  let open = true
  const sockets = new Set<net.Socket>()
  let refused: string | undefined
  const server = net.createServer((s) => {
    // Database protocols answer small packets one by one: waiting to fill a packet costs 40 ms each time.
    s.setNoDelay(true)
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
    s.on('error', () => s.destroy())
    client.forwardOut('127.0.0.1', s.remotePort ?? 0, target.host, target.port, (e: Error | undefined, stream: Duplex) => {
      if (e) {
        refused = e.message
        s.destroy()
        return
      }
      refused = undefined
      stream.on('error', () => s.destroy())
      s.pipe(stream).pipe(s)
    })
  })
  const close = () => {
    open = false
    server.close()
    for (const s of sockets) s.destroy()
    for (const c of [...chain].reverse()) c.end()
  }
  for (const c of chain) c.on('close', close)
  await new Promise<void>((ok, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', ok)
  })
  return {
    port: (server.address() as net.AddressInfo).port,
    get open() {
      return open
    },
    get refused() {
      return refused
    },
    close
  }
}
