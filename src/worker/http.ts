import http from 'node:http'
import https from 'node:https'
import type { ConnectConfig } from './drivers/base.ts'
import { Line } from './line.ts'

interface HttpReply {
  status: number
  headers: http.IncomingHttpHeaders
  stream: http.IncomingMessage
}
/** An error after the request went out: the server may have done what it asked for. */
const lost = (e: any) => {
  e.lost = true
}

/** One request over the data source's own TLS settings, which global fetch cannot take. */
export function httpRequest(
  cfg: ConnectConfig,
  path: string,
  o: { method?: string; headers?: Record<string, string>; body?: string | Buffer; signal?: AbortSignal }
): Promise<HttpReply> {
  const line = cfg.line ?? new Line()
  return new Promise((ok, fail) =>
    line.open(() => {
      const req = (cfg.tls ? https : http).request(
        {
          host: cfg.host,
          port: cfg.port,
          path,
          method: o.method ?? 'POST',
          headers: { ...o.headers, ...(o.body !== undefined ? { 'content-length': String(Buffer.byteLength(o.body)) } : {}) },
          ...(cfg.tls ?? {}),
          ...(o.signal ? { signal: o.signal } : {}),
          agent: false
        },
        (res) => {
          clearTimeout(timer)
          res.on('error', lost)
          ok({ status: res.statusCode ?? 0, headers: res.headers, stream: res })
        }
      )
      // Only connecting has a limit; a query may take as long as it takes.
      const timer = setTimeout(() => req.destroy(new Error(`Connection to ${cfg.host}:${cfg.port} timed out`)), cfg.timeoutMs)
      req.on('socket', (s) => {
        // Always a new one, as there is no agent.
        s.once(cfg.tls ? 'secureConnect' : 'connect', () => {
          clearTimeout(timer)
          req.prependListener('error', lost)
        })
      })
      req.on('error', (e) => {
        clearTimeout(timer)
        fail(e)
      })
      req.end(o.body)
    })
  )
}
export async function readAll(stream: http.IncomingMessage): Promise<string> {
  const parts: Buffer[] = []
  for await (const p of stream) parts.push(p as Buffer)
  return Buffer.concat(parts).toString('utf8')
}
export async function* readLines(stream: http.IncomingMessage): AsyncGenerator<string> {
  stream.setEncoding('utf8')
  let rest = ''
  let broken: { why: unknown } | undefined
  try {
    for await (const p of stream) {
      const parts = (rest + p).split('\n')
      rest = parts.pop()!
      yield* parts
    }
  } catch (why) {
    broken = { why }
  }
  // What came before the connection broke may say why it did.
  if (rest) yield rest
  if (broken) throw broken.why
}
