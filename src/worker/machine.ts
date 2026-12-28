import { networkInterfaces } from 'node:os'
import { isLoopback } from '../shared/places.ts'
import type { Seat } from './far.ts'
import { orca } from './orca.ts'
import { type SshHost, sshHosts } from './ssh-config.ts'
import { hostsOf, wayOver } from './tunnel.ts'

/** The machine a workspace is on, as Orca knows it. */
export interface Machine {
  id: string
  name: string
  /** The SSH host Orca itself goes over. */ ssh?: string
  /** Where Orca reaches it otherwise. */ address?: string
  /** What it calls itself. */ self?: string
  platform?: string
  /** It is this computer. */ here?: boolean
}

const sshName = async (id: string): Promise<string | undefined> =>
  (await orca('host', 'list')).hosts.find((h: any) => h.kind === 'ssh' && h.id === id)?.name

/** `place` as the workspace names it: an SSH host of Orca, or a project or folder that one of the paired servers has. `known`: the server that had it before. */
export async function machineOf(place: string, known?: string): Promise<Machine | undefined> {
  if (place.startsWith('ssh:')) {
    const ssh = await sshName(place.slice(4))
    return ssh ? { id: place, name: ssh, ssh } : undefined
  }
  const servers: any[] = (await orca('environment', 'list')).environments,
    id = /^runtime:(.+)/.exec(place)?.[1] ?? known
  let s = servers.find((x) => x.id === id)
  if (!s) {
    const ask = place.startsWith('folder:') ? ['worktree', 'show', '--worktree', place] : ['repo', 'show', '--repo', `id:${place}`],
      has = await Promise.all(
        servers.map((x) =>
          orca(...ask, '--environment', x.id).then(
            () => true,
            () => false
          )
        )
      ),
      those = servers.filter((_, i) => has[i])
    if (those.length !== 1) return undefined
    s = those[0]
  }
  const link = s.sshAccess ?? s.orcadDeployment,
    end = s.endpoints.find((x: any) => x.id === s.preferredEndpointId)?.endpoint,
    address = s.connectionDependency ? undefined : /^wss?:\/\/(?:\[([^\]]+)\]|([^/:]+))/.exec(end)?.slice(1).find(Boolean),
    [ssh, there, own] = await Promise.all([
      link?.sshTargetId ? sshName(link.sshTargetId).catch(() => undefined) : undefined,
      orca('host', 'name', '--environment', s.id).catch(() => undefined),
      orca('host', 'name', '--environment', 'local').catch(() => undefined)
    ]),
    mine =
      !!address &&
      (isLoopback(address) ||
        Object.values(networkInterfaces())
          .flat()
          .some((x) => x?.address === address))
  return {
    id: s.id,
    name: s.name,
    ...(ssh ? { ssh } : {}),
    ...(address && !mine ? { address } : {}),
    ...(there?.machineName ? { self: there.machineName } : {}),
    ...((there?.platform ?? s.hostPlatform) ? { platform: there?.platform ?? s.hostPlatform } : {}),
    // WSL answers on the address of Windows, under the same name.
    ...(mine && there?.machineName && there.machineName === own?.machineName && there.platform === own.platform ? { here: true } : {})
  }
}
/** Whether a terminal of Orca can stand in where no SSH host leads there. */
export const hasTerminal = (m: Machine): boolean => m.platform !== 'win32' && (!!m.self || m.id.startsWith('ssh:'))
/** A workspace on the machine that Orca can open a terminal in, that of the place if there is one. */
export async function seatOf(m: Machine, place: string): Promise<Seat> {
  const ssh = m.id.startsWith('ssh:'),
    seat = (workspace: string): Seat => ({ id: m.id, name: m.name, on, workspace }),
    on = ssh ? [] : ['--environment', m.id]
  if (place.startsWith('folder:')) return seat(place)
  const own = /^(ssh|runtime):/.test(place) ? [] : ['--repo', `id:${place}`],
    list = async (...a: string[]): Promise<any[]> => (await orca('worktree', 'list', ...on, ...a)).worktrees,
    [w] = (await list(...own)).filter((x) => !ssh || x.hostId === m.id),
    any = w ?? (own.length ? (await list())[0] : undefined)
  if (!any) throw new Error(`${m.name} has no workspace that Orca could open a terminal in`)
  return seat(`id:${any.id}`)
}
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
/** What an SSH host leads to now, and that it was found to be the machine. */
export const proofOf = async (m: Machine, alias: string): Promise<string> =>
  `${m.id} ${await hostsOf(alias).then(wayOver, (e: Error) => `${alias}: ${e.message}`)}`
/** What may lead there: hosts of the config with its name or address, and the address itself. None of them is proof: names are given twice, and machines can share an address, each on a port of its own. */
export async function waysTo(m: Machine): Promise<string[]> {
  const hosts = (await sshHosts()).filter((h) => !h.proxyCommand),
    by = (f: (h: SshHost) => boolean) => hosts.filter(f).map((h) => h.alias),
    { address } = m
  return [
    ...new Set([
      ...[m.ssh, m.name].flatMap((name) => (name ? by((h) => same(h.alias, name)) : [])),
      ...(address ? [...by((h) => same(h.host, address)), address] : [])
    ])
  ]
}
/** Prints what a machine is called; a Mac has two names. */
export const whoCommand = (m: Machine): string => (m.platform === 'darwin' ? 'hostname; scutil --get ComputerName' : 'hostname')
/** Whether one of these is its name, with or without a domain. Any machine may be called localhost. The number of its Orca is no proof: machines that share a home folder have the same. */
export const isNamed = (self: string, said: string[]): boolean =>
  !isLoopback(self) &&
  said.some((n) => same(n, self) || same(n.slice(0, self.length + 1), `${self}.`) || same(self.slice(0, n.length + 1), `${n}.`))
