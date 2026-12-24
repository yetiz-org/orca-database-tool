import { readFile } from 'node:fs/promises'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import ssh2 from 'ssh2'
import type { DataSource, Secrets } from '../shared/types.ts'
import { DbError } from './drivers/base.ts'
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
/** One SSH server on the way, and the ways to sign in there. */
interface Hop {
  host: string
  port: number
  keyAlias?: string
  user: string
  auth: any[]
  notes: string[]
}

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
/** Servers from the first jump to the host itself. */
async function hopsOf(alias: string, secrets: Secrets, last = true, seen: string[] = []): Promise<Hop[]> {
  const m = /^(?:ssh:\/\/)?(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(alias),
    name = last ? alias : (m?.[2] ?? alias).replace(/^\[|\]$/g, '')
  if (seen.includes(name) || seen.length > 8) throw new DbError(`SSH ${name}: ProxyJump goes in a circle`)
  const h = await sshHost(name)
  if (!last && m?.[1]) h.user = m[1]
  if (!last && m?.[3]) h.port = Number(m[3])
  if (h.proxyCommand) throw new DbError(`SSH ${name}: ProxyCommand is not supported; use ProxyJump`)
  const before: Hop[] = []
  // Only the first jump follows its own ProxyJump; the rest are reached from the one before.
  for (const [i, j] of h.jump.entries()) {
    const via = await hopsOf(j, secrets, false, [...seen, name])
    before.push(...(i ? via.slice(-1) : via))
  }
  return [...before, await hopOf(h, secrets, last)]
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
async function signIn(hop: Hop, sock: Duplex | undefined, keys: HostKeys, timeoutMs: number, anyKey: boolean): Promise<Client> {
  const where = `${hop.host}:${hop.port}`,
    mine = await keys.get(where),
    known = await knownKeys(hop.keyAlias ?? hop.host, hop.keyAlias ? 0 : hop.port),
    client = new ssh2.Client()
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
        const seen = fingerprint(key),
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
  }).catch((e) => {
    client.destroy()
    throw e
  })
  if (first) await keys.set(where, first)
  return client
}

/** Listens on a loopback port and carries each connection to `host:port` over SSH, through every jump host on the way. */
export async function openTunnel(
  ssh: Ssh,
  secrets: Secrets,
  target: { host: string; port: number },
  keys: HostKeys,
  timeoutMs: number
): Promise<Tunnel> {
  const hops = ssh.alias ? await hopsOf(ssh.alias, secrets) : [await ownHop(ssh, secrets)],
    chain: Client[] = []
  try {
    for (const [i, hop] of hops.entries()) {
      const from = chain.at(-1)
      const sock =
        from &&
        (await new Promise<Duplex>((ok, fail) => {
          from.forwardOut('127.0.0.1', 0, hop.host, hop.port, (e: Error | undefined, s: Duplex) =>
            e ? fail(new DbError(`SSH ${hops[i - 1]!.host} cannot reach ${hop.host}:${hop.port}: ${e.message}`)) : ok(s)
          )
        }))
      chain.push(await signIn(hop, sock, keys, timeoutMs, !!ssh.ignoreHostKey))
    }
  } catch (e) {
    for (const c of chain) c.end()
    throw e
  }
  const client = chain.at(-1)!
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
