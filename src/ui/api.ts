import type { Methods } from '../worker/service.ts'
import type { JobState } from '../shared/types.ts'
import { said } from './i18n.ts'
import { type RpcReply, type RpcRequest, splitParts } from '../shared/rpc.ts'

interface FrameOrca {
  locale: string
  plugin: {
    request(name: string, input?: unknown, o?: { timeoutMs?: number }): Promise<any>
    on(event: string, h: (p: any) => void): { dispose(): void }
  }
  on?(event: 'workspace.changed', h: (p: { context: { workspaceId?: string } | null }) => void): unknown
  storage: { get(k: string): Promise<any>; set(k: string, v: any): Promise<void> }
  files?: { saveAs(o: { suggestedName?: string; mimeType?: string; data: string | ArrayBuffer }): Promise<{ status: string }> }
  document?: {
    get(): Promise<{ readOnly: boolean; content: { text: string } }>
    session<T>(o: {
      decode: (c: { text: string }) => T
      encode: (v: T) => { kind: 'text'; text: string }
      merge?: (base: T, outside: T, mine: T) => T
    }): Promise<{ value: T; readOnly: boolean; change(v: T): void; flush(): Promise<void>; onReplace(h: (v: T) => void): void }>
  }
}
declare const orca: FrameOrca
export const host: FrameOrca = (globalThis as any).orca

/** `crypto.randomUUID` is missing where the page is not a secure context, as in a browser client over http. */
export function uuid(): string {
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6]! & 15) | 64
  b[8] = (b[8]! & 63) | 128
  return [...b].map((x, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + x.toString(16).padStart(2, '0')).join('')
}
/** Its message is in the language of the interface already. */
export class ApiError extends Error {
  code?: string
  pos?: number
}
type Params<K extends keyof Methods> = Parameters<Methods[K]>
type Result<K extends keyof Methods> = Awaited<ReturnType<Methods[K]>>

async function send(r: RpcRequest): Promise<RpcReply> {
  for (let n = 0; ; n++) {
    try {
      return (await orca.plugin.request('rpc', r, { timeoutMs: 120000 })) as RpcReply
    } catch (e: any) {
      // Orca refused before the worker saw it, so asking again cannot do anything twice.
      if (e?.code !== 'rate_limited' || n >= 20) throw e
      await new Promise((ok) => setTimeout(ok, e.retryAfterMs ?? 250))
    }
  }
}
export async function call<K extends keyof Methods>(m: K, ...args: Params<K>): Promise<Result<K>> {
  const parts = splitParts(JSON.stringify(args[0] ?? {}))
  let r: RpcReply
  if (parts.length === 1) r = await send({ m, p: parts[0]! })
  else {
    const id = uuid()
    for (const [i, s] of parts.entries()) await send({ put: { id, i, s } })
    r = await send({ m, pc: id })
  }
  while (r.wait) r = await send({ wait: r.wait })
  if (r.error) {
    const e = new ApiError(said(r.error.message, r.error.theirs))
    if (r.error.code) e.code = r.error.code
    if (r.error.pos) e.pos = r.error.pos
    throw e
  }
  let s = r.s ?? 'null'
  if (r.more) for (let i = 1; i < r.more.n; i++) s += (await send({ get: { id: r.more.id, i } })).s ?? ''
  return JSON.parse(s) as Result<K>
}
/** Follows a job to its end. */
export async function follow(id: string, onState: (s: JobState) => void = () => {}): Promise<JobState> {
  for (;;) {
    const s = await call('job.wait', { id })
    for (const x of s.statements) if (x.error) x.error = said(x.error, x.theirs)
    if (s.error) s.error = said(s.error, s.theirs)
    onState(s)
    if (s.done) return s
  }
}
export async function runJob<T>(id: string, onState?: (s: JobState) => void): Promise<T> {
  const s = await follow(id, onState)
  if (s.error) {
    const e = new ApiError(s.error)
    const c = (s.value as { code?: string } | undefined)?.code
    if (c) e.code = c
    throw e
  }
  return s.value as T
}
/** `navigator.clipboard` is refused in plugin frames; copying a selection inside a click is not. */
export function copyText(text: string): boolean {
  const a = document.createElement('textarea'),
    focus = document.activeElement as HTMLElement | null
  a.value = text
  a.style.cssText = 'position:fixed;left:-9999px;top:0'
  document.body.append(a)
  a.select()
  const done = document.execCommand('copy')
  a.remove()
  focus?.focus?.()
  return done
}
