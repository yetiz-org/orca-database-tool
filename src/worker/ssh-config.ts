import { createHash, createHmac } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { homedir, hostname, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'

/** One host of `~/.ssh/config`, with everything that applies to it. */
export interface SshHost {
  alias: string
  host: string
  port: number
  user: string
  keys: string[]
  /** `IdentityFile none`: not even the usual ones. */ noKeys?: boolean
  /** `StrictHostKeyChecking no`. */ ignoreHostKey?: boolean
  keysOnly: boolean
  /** Name its key is filed under in known_hosts, where that is not the host. */ keyAlias?: string
  agent?: string
  jump: string[]
  proxyCommand?: string
}
interface Line {
  key: string
  args: string[]
}

const configPath = (): string => join(homedir(), '.ssh', 'config')
export const expandHome = (p: string): string => p.replace(/^~(?=[/\\]|$)/, homedir())

function words(s: string): string[] {
  const out: string[] = []
  for (const m of s.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)) {
    if (m[2]?.startsWith('#')) break
    out.push(m[1] !== undefined ? m[1].replace(/\\(["\\])/g, '$1') : m[2]!)
  }
  return out
}
const pattern = (p: string, exact = false) =>
  new RegExp(
    `^${p
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replaceAll('*', '.*')
      .replaceAll('?', '.')}$`,
    exact ? '' : 'i'
  )
/** Matches a list of patterns: one that starts with ! takes a match back. */
function matches(patterns: string[], name: string, exact = false): boolean {
  let hit = false
  for (const p of patterns) {
    if (p.startsWith('!')) {
      if (pattern(p.slice(1), exact).test(name)) return false
    } else if (pattern(p, exact).test(name)) hit = true
  }
  return hit
}

/** Lines of a config file, with Include files in their place. */
async function lines(path: string, depth = 0): Promise<Line[]> {
  const text = await readFile(path, 'utf8').catch((e) => {
      if (depth || e.code === 'ENOENT') return ''
      throw e
    }),
    out: Line[] = []
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z][\w-]*)(?:\s*=\s*|\s+)(.*?)\s*$/.exec(raw)
    if (!m) continue
    const key = m[1]!.toLowerCase(),
      args = key === 'proxycommand' ? [m[2]!] : words(m[2]!)
    if (key !== 'include') {
      out.push({ key, args })
      continue
    }
    // A Host line in the included file ends with that file, and counts only where the Include itself does.
    if (depth < 16)
      for (const a of args)
        for (const f of await glob(resolveInclude(a)))
          out.push({ key: '{', args: [] }, ...(await lines(f, depth + 1)), { key: '}', args: [] })
  }
  return out
}
/** Relative names are looked up in ~/.ssh, whichever file includes them. */
const resolveInclude = (a: string) => {
  const p = expandHome(a)
  return isAbsolute(p) ? p : join(homedir(), '.ssh', p)
}
async function glob(p: string): Promise<string[]> {
  if (!/[*?]/.test(basename(p))) return [p]
  return (await readdir(dirname(p)).catch(() => []))
    .filter((n) => (!n.startsWith('.') || basename(p).startsWith('.')) && pattern(basename(p)).test(n))
    .sort()
    .map((n) => join(dirname(p), n))
}

/** Reads the settings of a host the way ssh does: the first value found counts, keys add up. */
function resolve(all: Line[], alias: string): SshHost & { named: boolean } {
  const one = new Map<string, string>(),
    keys: string[] = []
  let named = false
  let on = true
  const outer: boolean[] = []
  for (const { key, args } of all) {
    if (key === '{') {
      outer.push(on)
      continue
    }
    if (key === '}') {
      on = outer.pop()!
      continue
    }
    if (key === 'host') {
      on = outer.at(-1) !== false && matches(args, alias, true)
      if (on && args.includes(alias)) named = true
      continue
    }
    if (key === 'match') {
      on = outer.at(-1) !== false && matchBlock(args, alias, one.get('hostname') ?? alias, one.get('user'))
      continue
    }
    if (!on || !args.length) continue
    if (key === 'identityfile') keys.push(args[0]!)
    else if (!one.has(key)) one.set(key, args[0]!)
  }
  const me = userInfo().username,
    host = (one.get('hostname') ?? alias).replaceAll('%h', alias).replaceAll('%%', '%'),
    user = one.get('user') ?? me,
    port = Number(one.get('port')) || 22
  const fill = (s: string) =>
    expandHome(s)
      .replace(
        /%([%hprnudiL])/g,
        (_, c: string) =>
          ({
            '%': '%',
            h: host,
            p: String(port),
            r: user,
            n: alias,
            u: me,
            d: homedir(),
            i: String(process.getuid?.() ?? ''),
            L: hostname().split('.')[0]!
          })[c]!
      )
      .replace(/\$\{(\w+)\}/g, (_, n: string) => process.env[n] ?? '')
  const none = (k: string) => {
    const v = one.get(k)
    return v && v.toLowerCase() !== 'none' ? v : undefined
  }
  const agent = one.get('identityagent'),
    proxy = none('proxycommand')
  // ProxyJump and ProxyCommand exclude each other; the first in the file wins, and Map keeps that order.
  const jump = none('proxyjump'),
    first = [...one.keys()].find((k) => k === 'proxyjump' || k === 'proxycommand')
  return {
    named,
    alias,
    host,
    port,
    user,
    keys: keys.filter((k) => k.toLowerCase() !== 'none').map(fill),
    ...(keys.length && keys.every((k) => k.toLowerCase() === 'none') ? { noKeys: true } : {}),
    ...(/^(no|off)$/i.test(one.get('stricthostkeychecking') ?? '') ? { ignoreHostKey: true } : {}),
    keysOnly: one.get('identitiesonly')?.toLowerCase() === 'yes',
    ...(agent && agent !== 'SSH_AUTH_SOCK'
      ? {
          agent:
            agent.toLowerCase() === 'none' ? '' : fill(agent.startsWith('$') && !agent.startsWith('${') ? `\${${agent.slice(1)}}` : agent)
        }
      : {}),
    ...(one.has('hostkeyalias') ? { keyAlias: fill(one.get('hostkeyalias')!) } : {}),
    jump:
      jump && first === 'proxyjump'
        ? jump
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
    ...(proxy && first === 'proxycommand' ? { proxyCommand: proxy } : {})
  }
}
/** `Match all`, `host`, `originalhost` and `user`. Any other test, such as `exec`, is taken as not met. */
function matchBlock(args: string[], alias: string, host: string, user = userInfo().username): boolean {
  for (let i = 0; i < args.length; i++) {
    const not = args[i]!.startsWith('!'),
      k = args[i]!.replace(/^!/, '').toLowerCase()
    if (k === 'all') continue
    const value = { host, originalhost: alias, user }[k],
      list = args[++i]
    if (value === undefined || list === undefined || matches(list.split(','), value) === not) return false
  }
  return true
}

export async function sshHost(alias: string, path = configPath()): Promise<SshHost> {
  return resolve(await lines(path), alias)
}
/** Every host the config names outright; patterns such as `*.corp` cannot be picked from a list. */
export async function sshHosts(path = configPath()): Promise<SshHost[]> {
  const all = await lines(path),
    names = new Set(
      all
        .filter((l) => l.key === 'host')
        .flatMap((l) => l.args)
        .filter((a) => !/[*?!]/.test(a))
    )
  return [...names]
    .map((n) => resolve(all, n))
    .filter((h) => h.named)
    .map(({ named: _, ...h }) => h)
}

/** The keys `~/.ssh/known_hosts` holds for a host. An alias from HostKeyAlias is looked up as it is, without a port (0). */
export async function knownKeys(
  host: string,
  port: number,
  path = join(homedir(), '.ssh', 'known_hosts')
): Promise<{ type: string; blob: string; revoked: boolean }[]> {
  const name = port === 22 || !port ? host : `[${host}]:${port}`,
    out: { type: string; blob: string; revoked: boolean }[] = []
  for (const line of (await readFile(path, 'utf8').catch(() => '')).split('\n')) {
    const f = line.trim().split(/\s+/)
    if (f.length < 3 || f[0]!.startsWith('#')) continue
    const revoked = f[0] === '@revoked',
      [names, type, blob] = f[0]!.startsWith('@') ? f.slice(1) : f
    if (f[0] === '@cert-authority' || !names || !type || !blob) continue
    const hash = /^\|1\|([^|]+)\|(.+)$/.exec(names)
    if (
      hash
        ? createHmac('sha1', Buffer.from(hash[1]!, 'base64')).update(name.toLowerCase()).digest('base64') === hash[2]
        : matches(names.split(','), name)
    )
      out.push({ type, blob, revoked })
  }
  return out
}
/** `ok` for a key on file, `changed` for any other of a host that has some. The server is asked for the kinds on file first, so another kind means it has none of those. */
export function judgeKey(key: Buffer, known: { blob: string; revoked: boolean }[]): 'ok' | 'changed' | undefined {
  const same = known.filter((k) => k.blob === key.toString('base64'))
  return same.some((k) => k.revoked) ? 'changed' : same.length ? 'ok' : known.some((k) => !k.revoked) ? 'changed' : undefined
}
const HOST_KEYS = [
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'rsa-sha2-512',
  'rsa-sha2-256',
  'ssh-rsa'
]
/** Kinds of host key to ask for, those on file first. */
export function hostKeyOrder(known: { type: string; revoked: boolean }[]): string[] {
  const have = new Set(known.filter((k) => !k.revoked).map((k) => k.type)),
    first = (a: string) => have.has(a.startsWith('rsa-') ? 'ssh-rsa' : a)
  return [...HOST_KEYS.filter(first), ...HOST_KEYS.filter((a) => !first(a))]
}
export const fingerprint = (key: Buffer): string => 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
