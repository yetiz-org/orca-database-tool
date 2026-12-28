/**
 * Panels and the worker talk in JSON strings, split when long. Orca caps an answer at 1 MiB and 10,000 objects;
 * a string is one value, so neither row counts nor deep schemas run into the second limit.
 */
export interface RpcRequest {
  m?: string
  p?: string
  /** Parameters sent ahead in parts. */ pc?: string
  put?: { id: string; i: number; s: string }
  get?: { id: string; i: number }
  /** Goes on waiting for an answer that was not there in time. */ wait?: string
}
export interface RpcReply {
  s?: string
  more?: { id: string; n: number }
  /** It takes longer: to be asked for again by this name. */ wait?: string
  error?: { message: string; code?: string; pos?: number; /** What the database said in it. */ theirs?: string }
}

const MAX_PART = 900_000
/** Size of the string once JSON-encoded inside the envelope. */
const encoded = (s: string) => {
  let n = 2
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    n += c < 32 ? 6 : c === 34 || c === 92 ? 2 : c < 128 ? 1 : c < 2048 ? 2 : c >= 0xd800 && c < 0xe000 ? 6 : 3
  }
  return n
}
export function splitParts(s: string, max = MAX_PART): string[] {
  if (s.length * 6 + 2 <= max || encoded(s) <= max) return [s]
  const out: string[] = []
  let from = 0,
    n = 2
  for (let i = 0; i < s.length; i++) {
    const w = encoded(s[i]!) - 2
    if (n + w > max) {
      out.push(s.slice(from, i))
      from = i
      n = 2
    }
    n += w
  }
  out.push(s.slice(from))
  return out
}
