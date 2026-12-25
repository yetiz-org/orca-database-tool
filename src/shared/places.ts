import type { DataSource } from './types.ts'

/** A connection goes out from the machine its workspace is on. So what uses one names both, as `id@place`; without a place it is the computer Orca runs on. */
export const baseId = (id: string): string => id.split('@', 1)[0]!
export const placeIn = (id: string): string => id.slice(baseId(id).length + 1)
export const idAt = (id: string, place: string): string => (place ? `${baseId(id)}@${place}` : baseId(id))
/** The place while Orca does not tell which workspace is shown. */
export const NOWHERE = '?'

/** Whether its address means another server on every machine. With SSH hosts of its own, it is the last of those that says what it means. */
export function onLoopback(s: DataSource): boolean {
  if (s.ssh?.enabled) return false
  const host =
    s.kind === 'jdbc'
      ? (/(?:\/\/|@|:)(?:[^/@:;?]*@)?(\[[0-9a-f:.]+\]|[\w.-]+):\d{2,5}(?=[/;?:,&]|$)/i.exec(s.jdbc?.url ?? '')?.[1] ?? '')
      : s.host
  return (host || 'localhost').split(',').some(isLoopback)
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
