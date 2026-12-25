// Runs on another machine, in whatever Node.js is there (see start.ts): opens connections and SQLite files from it, and makes the file of a workbench. It keeps nothing else there and ends with the line it was started over.
import { spawn } from 'node:child_process'
import net from 'node:net'
import { Duplex, PassThrough } from 'node:stream'
import { Lines } from './lines.ts'
import { Mux, type Target } from './mux.ts'
import { keys } from './seal.ts'
import type { Given } from './start.ts'
import { makeBench } from './workbench.ts'

const given = (globalThis as unknown as { odbt: Given }).odbt
/** Milliseconds without a word from the other end. */
const SILENCE = 150_000,
  /** Whoever looks at the terminal sees this below what goes by, which is written unseen. */
  NOTE = '資料庫連線使用這個分頁，關閉就會中斷。 Database connections use this tab; closing it ends them.'

function dial({ host, port }: { host: string; port: number }): Promise<Duplex> {
  return new Promise((ok, fail) => {
    const s = net.connect({ host, port, noDelay: true, allowHalfOpen: true })
    s.once('error', fail)
    s.once('connect', () => {
      s.off('error', fail)
      ok(s)
    })
  })
}
/** SQLite holds up the process it runs in, so every file has one of its own, which can be ended. */
function lite(): Promise<Duplex> {
  return new Promise((ok, fail) => {
    const p = spawn(process.execPath, ['-e', given.boot], {
      stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    })
    let rest = ''
    const s = new Duplex({
      read() {},
      write(b: Buffer, _, done) {
        rest += b.toString('latin1')
        const l = rest.split('\n')
        rest = l.pop()!
        for (const x of l) if (p.connected) p.send(JSON.parse(Buffer.from(x, 'latin1').toString()), () => {})
        done()
      },
      destroy(e, done) {
        p.kill('SIGKILL')
        done(e)
      }
    })
    p.on('error', fail)
    p.on('exit', () => {
      fail(new Error('SQLite could not be started there'))
      s.push(null)
      s.destroy()
    })
    p.stdin!.on('error', () => {})
    p.stdin!.end(`${Buffer.from(JSON.stringify({ role: 'lite' })).toString('base64')}.${given.code}\n`)
    p.on('message', (m: { ready?: true }) => {
      if (m.ready) ok(s)
      else s.push(`${JSON.stringify(m)}\n`)
    })
  })
}
export function serve(): void {
  const end = () => process.exit(0)
  let line: Duplex,
    heard = Date.now()
  if (given.key) {
    const own = keys(),
      l = new Lines(own.with(given.key, false), (text) => process.stdout.write(`\r\x1b[2K\x1b[8m${text}\x1b[0m${NOTE}`), true)
    let rest = ''
    process.stdin.on('data', (b) => {
      heard = Date.now()
      const x = (rest + b.toString('latin1')).split(/[\r\n]/)
      rest = x.pop()!
      for (const text of x) l.hear(text)
    })
    line = l
    process.stdin.resume()
    console.log(`~key:${own.mine}.`)
  } else {
    line = Duplex.from({ readable: process.stdin, writable: process.stdout } as object as Iterable<Buffer>)
    process.stdout.write('~go.\n')
  }
  setInterval(() => {
    if (Date.now() - heard > SILENCE) end()
  }, 5000)
  process.stdin.on('end', end)
  process.stdin.on('close', end)
  process.stdout.on('error', end)
  process.on('SIGHUP', end)
  const mux = new Mux(
    line,
    (to: Target) => ('lite' in to ? lite() : 'bench' in to ? makeBench(to.bench).then(() => new PassThrough().end()) : dial(to)),
    () => {
      heard = Date.now()
    }
  )
  mux.onClose(end)
}
if (given.role === 'lite') void import('../drivers/sqlite-process.ts')
else serve()
