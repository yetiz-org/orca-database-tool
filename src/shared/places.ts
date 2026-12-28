import { DIALECTS } from './dialects.ts'
import type { DataSource } from './types.ts'
import { isSecret } from './url.ts'

/** A connection goes out from the machine its workspace is on. So what uses one names both, as `id@place`; without a place it is the computer Orca runs on. */
/** Whether its address is in a JDBC URL. */
const viaJdbc = (s: DataSource): boolean => s.kind === 'jdbc' || s.over === 'jdbc'
export const baseId = (id: string): string => id.split('@', 1)[0]!
export const placeIn = (id: string): string => id.slice(baseId(id).length + 1)
export const idAt = (id: string, place: string): string => (place ? `${baseId(id)}@${place}` : baseId(id))
/** The place while Orca does not tell which workspace is shown. */
export const NOWHERE = '?'
/** Stands for the SSH host where a terminal of Orca carries the connections. No host can be called that. */
export const ORCA = 'orca:'

/** Whether its address means another server on every machine. With SSH hosts of its own, it is the last of those that says what it means. */
export function onLoopback(s: DataSource): boolean {
  if (s.ssh?.enabled) return false
  const host = viaJdbc(s)
    ? (/(?:\/\/|@|:)(?:[^/@:;?]*@)?(\[[0-9a-f:.]+\]|[\w.-]+):\d{2,5}(?=[/;?:,&]|$)/i.exec(s.jdbc?.url ?? '')?.[1] ?? '')
    : s.host
  return (host || 'localhost').split(',').some(isLoopback)
}
/** The servers that get to see its secrets: the database, and the SSH host in front of it. Other ones must not get what was entered for these. */
export function goesTo(s: DataSource): { db: string; ssh: string } {
  const { ssh } = s,
    name = (h: string | undefined) => (h ?? '').trim().toLowerCase(),
    hop = ssh?.enabled ? (ssh.alias ? `ssh ${ssh.alias}` : `ssh ${name(ssh.host)}:${ssh.port || 22}`) : '',
    // Options that name a server, or something that is asked in its place.
    led = Object.entries(s.options ?? {})
      .filter(
        ([k, v]) => v && !isSecret(k, v) && /host|server|address|endpoint|proxy|url|uri|connectstring|partner|failover|^srv$/i.test(k)
      )
      .map(([k, v]) => `${k}=${v}`)
      .sort(),
    at = viaJdbc(s) ? (s.jdbc?.url ?? '') : `${name(s.host) || 'localhost'}:${s.port || DIALECTS[s.kind].port || ''}`
  return { db: [at, ...led, hop].filter(Boolean).join(' '), ssh: hop }
}
export function isLoopback(host: string): boolean {
  const x = host
    .trim()
    .replace(/^\[(.*)\](:\d+)?$|^([^:]*):\d+$/, '$1$3')
    .replace(/%.*$|\.$/, '')
    .toLowerCase()
  if (/^((.+\.)?localhost|localhost\d?(\.localdomain\d?)?|ip6-(localhost|loopback))$/.test(x)) return true
  try {
    // Knows every way to write an address: 2130706433, 0x7f.1 and 0177.0.0.1 are 127.0.0.1, too.
    const { hostname } = new URL(`http://${x.includes(':') ? `[${x}]` : x}`)
    return /^(127\.|0\.0\.0\.0$|\[::1?\]|\[::(ffff:)?(7f[\da-f]{2}:[\da-f]+|0:0)\])/.test(hostname)
  } catch {
    return false
  }
}
