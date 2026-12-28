// How agents get here: each starts `mcp.cjs`, which joins its standard input and output to a socket only this account can open. No port, and no password leaves the plugin.
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'

const FOLDER = '.orca-database-tools'
/** Tests have a home of their own. */
const folder = () => join(process.env['ODBT_HOME'] || homedir(), FOLDER)
export const socketPath = (): string =>
  process.platform === 'win32' ? `\\\\.\\pipe\\orca-database-tools-${userInfo().username}` : join(folder(), 'mcp.sock')
export const bridgePath = (): string => join(folder(), 'mcp.cjs')

/** Longest message taken from an agent. */
const LONGEST = 4 * 1048576
/**
 * Plain Node without anything beside it. The plugin may start again while an agent goes on, so it connects anew; what was
 * asked meanwhile gets an error instead of no answer.
 */
const BRIDGE = `// Written by Database Tools for Orca. Joins an agent (MCP over stdio) to the plugin.
const net = require('node:net'), os = require('node:os'), path = require('node:path')
const at = process.platform === 'win32' ? '\\\\\\\\.\\\\pipe\\\\orca-database-tools-' + os.userInfo().username : path.join(process.env.ODBT_HOME || os.homedir(), '${FOLDER}', 'mcp.sock')
const open = new Set(), waiting = []
let socket, tries = 0, rest = '', back = '', over = false
const say = (id) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Database Tools for Orca is not running. Open Orca and check that the plugin is on.' } }) + '\\n')
const fail = () => { for (const id of open) say(id); open.clear() }
const long = (id) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32600, message: 'This request is too long; the most is 4 MB' } }) + '\\n')
const send = (line) => (socket ? socket.write(line + '\\n') : waiting.push(line))
function connect() {
  const s = net.connect(at)
  s.setEncoding('utf8')
  s.on('connect', () => {
    tries = 0
    back = ''
    s.write(JSON.stringify({ cwd: process.cwd() }) + '\\n')
    socket = s
    for (const l of waiting.splice(0)) send(l)
  })
  s.on('data', (d) => {
    back += d
    const l = back.split('\\n')
    back = l.pop()
    for (const x of l) {
      try { const m = JSON.parse(x); if (m.id !== undefined && !m.method) open.delete(m.id) } catch {}
      process.stdout.write(x + '\\n')
    }
  })
  s.on('error', () => {})
  s.on('close', () => {
    if (socket === s) fail()
    socket = undefined
    if (over) return process.exit()
    if (++tries > 20) { waiting.length = 0; fail() }
    setTimeout(connect, tries > 20 ? 5000 : 250)
  })
}
connect()
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => {
  rest += d
  const l = rest.split('\\n')
  rest = l.pop()
  for (const x of l) {
    if (!x.trim()) continue
    let m
    try { m = JSON.parse(x) } catch {}
    if (x.length > ${LONGEST}) { if (m && m.id !== undefined) long(m.id); continue }
    if (m && m.id !== undefined && m.method) {
      if (!socket && tries > 20) { say(m.id); continue }
      open.add(m.id)
    }
    send(x)
  }
})
process.stdin.on('end', () => { over = true; if (socket) socket.end(); else process.exit() })
`

export interface Line {
  /** The folder the agent works in, by its own word. */ cwd: string
  send(message: unknown): void
}

export class Link {
  private server: net.Server | undefined
  private again: NodeJS.Timeout | undefined
  private readonly live = new Set<net.Socket>()
  private over = false
  constructor(
    private readonly take: (line: Line, message: unknown) => void,
    private readonly gone: (line: Line) => void,
    private readonly log: (m: string) => void
  ) {}
  async start(): Promise<void> {
    try {
      await mkdir(folder(), { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') await chmod(folder(), 0o700)
      const next = `${bridgePath()}.${process.pid}`
      await writeFile(next, BRIDGE, { mode: 0o600 })
      await rename(next, bridgePath())
    } catch (e) {
      this.log(`Agents cannot be served: ${(e as Error).message}`)
      return
    }
    await this.listen()
  }
  /** Whether agents can get here. */
  get ready(): boolean {
    return !!this.server?.listening
  }
  private async listen(): Promise<void> {
    if (this.over) return
    const at = socketPath()
    // Another Orca, or the worker before this one, may still have it. What nobody answers at is left over.
    if (await answers(at)) return this.later()
    if (process.platform !== 'win32') await rm(at, { force: true }).catch(() => {})
    const s = net.createServer((c) => this.serve(c))
    s.on('error', () => {
      if (this.server === s) this.server = undefined
      this.later()
    })
    // The folder is closed to others already; this is for one that was made wider.
    s.listen(at, () => void (process.platform !== 'win32' && chmod(at, 0o600).catch(() => {})))
    this.server = s
  }
  private later(): void {
    clearTimeout(this.again)
    this.again = setTimeout(() => void this.listen(), 3000)
    this.again.unref()
  }
  private serve(c: net.Socket): void {
    this.live.add(c)
    c.setEncoding('utf8')
    let rest = '',
      line: Line | undefined
    c.on('data', (d: string) => {
      rest += d
      const l = rest.split('\n')
      rest = l.pop()!
      // The bridge hands on none like that.
      if (rest.length > LONGEST) return void c.destroy()
      for (const x of l) {
        if (!x.trim()) continue
        let m: any
        try {
          m = JSON.parse(x)
        } catch {
          c.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`)
          continue
        }
        if (!line)
          line = { cwd: typeof m?.cwd === 'string' ? m.cwd : '', send: (v) => void (c.writable && c.write(`${JSON.stringify(v)}\n`)) }
        else this.take(line, m)
      }
    })
    c.on('error', () => {})
    c.on('close', () => {
      this.live.delete(c)
      if (line) this.gone(line)
    })
  }
  async stop(): Promise<void> {
    this.over = true
    clearTimeout(this.again)
    for (const c of this.live) c.destroy()
    const s = this.server
    // Closing it removes the socket.
    if (s?.listening) await new Promise((ok) => s.close(ok))
  }
}
const answers = (at: string): Promise<boolean> =>
  new Promise((ok) => {
    const c = net.connect(at)
    c.on('connect', () => {
      c.destroy()
      ok(true)
    })
    c.on('error', () => ok(false))
  })
