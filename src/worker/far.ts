import type { Duplex } from 'node:stream'
import { DbError } from './drivers/base.ts'
import { Lines } from './far/lines.ts'
import { Mux } from './far/mux.ts'
import { keys } from './far/seal.ts'
import { START, program } from './far/start.ts'
import { orca } from './orca.ts'

/** Where Orca can open a terminal on another machine. */
export interface Seat {
  /** The machine. */ id: string
  name: string
  /** What the orca command has to be told to get there. */ on: string[]
  workspace: string
}
const PING = 45_000,
  START_TIMEOUT = 15_000
const later = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms))
const noRuntime = (name: string) =>
  new DbError(`${name} has no Node.js that could open databases there; install Node.js 22.13 or newer on it`, { code: 'NO_RUNTIME' })

/** Starts the helper on a machine there is an SSH connection to. The stream is that of a shell command. */
export async function overSsh(name: string, exec: (command: string) => Promise<Duplex>): Promise<Mux> {
  const s = await exec(START)
  ;(s as unknown as { stderr: Duplex }).stderr.resume()
  /** Leaves what comes after it in the stream. */
  const until = (mark: string) =>
    new Promise<void>((ok, fail) => {
      let seen = Buffer.alloc(0)
      const timer = setTimeout(() => done(new DbError(`${name}: no answer`)), START_TIMEOUT),
        done = (e?: Error) => {
          clearTimeout(timer)
          s.off('data', take)
          s.off('close', gone)
          s.pause()
          if (e) fail(e)
          else ok()
        },
        gone = () => done(noRuntime(name)),
        take = (b: Buffer) => {
          seen = Buffer.concat([seen, b])
          if (seen.includes('~none.')) return gone()
          const i = seen.indexOf(mark)
          if (i < 0) return
          done()
          const rest = seen.subarray(i + mark.length)
          if (rest.length) s.unshift(rest)
        }
      s.on('data', take)
      s.on('close', gone)
      s.resume()
    })
  try {
    await until('~up.\n')
    s.write(await program({}))
    await until('~go.\n')
  } catch (e) {
    s.destroy()
    throw e
  }
  const m = new Mux(s),
    t = setInterval(() => m.ping(), PING).unref()
  m.onClose(() => clearInterval(t))
  return m
}

/** Characters for one command: Windows takes 32767 for all of it, Linux 131071 for one part. */
const PIECE = process.platform === 'win32' ? 24_000 : 96_000
/** A terminal that Orca has on another machine. Orca tells of nothing by itself, so it is asked, less and less often while nothing comes. */
class Terminal {
  private cursor = 0
  private queue: string[] = []
  private wake = () => {}
  private open = true
  private constructor(
    private readonly seat: Seat,
    private readonly handle: string,
    private readonly hear: (line: string) => void,
    private readonly gone: (e: Error) => void
  ) {}
  static async open(seat: Seat, hear: (line: string) => void, gone: (e: Error) => void): Promise<Terminal> {
    const r = await orca('terminal', 'create', ...seat.on, '--worktree', seat.workspace, '--title', 'Database', '--command', START)
    const t = new Terminal(seat, r.terminal.handle, hear, gone)
    void t.run()
    return t
  }
  write(text: string): void {
    this.queue.push(text)
    this.wake()
  }
  close(): void {
    if (!this.open) return
    this.open = false
    this.wake()
    const done: Promise<unknown> = this.ask('close')
      .catch(() => {})
      .then(() => closing.delete(done))
    closing.add(done)
  }
  private ask(what: string, ...a: string[]): Promise<any> {
    return orca('terminal', what, ...this.seat.on, '--terminal', this.handle, ...a)
  }
  /** Asked again it gives or does the same: lines have numbers. */
  private async surely(what: string, ...a: string[]): Promise<any> {
    for (let n = 1; ; n++)
      try {
        return await this.ask(what, ...a)
      } catch (e) {
        if (n === 3 || !this.open) throw e
        await later(n * 500)
      }
  }
  private async run(): Promise<void> {
    let since = Date.now(),
      sent = since
    try {
      while (this.open) {
        if (this.queue.length) {
          let text = ''
          while (this.queue.length && text.length + this.queue[0]!.length < PIECE) text += this.queue.shift()
          await this.surely('send', '--text', text || this.queue.shift()!)
          since = sent = Date.now()
        } else if (Date.now() - sent >= PING) {
          await this.surely('send', '--text', '\n')
          sent = Date.now()
        }
        const { terminal: t } = await this.surely('read', '--cursor', String(this.cursor), '--limit', '1000')
        if (!this.open) return
        if (t.status !== 'running') throw new Error('The terminal on the other machine was closed')
        this.cursor = t.nextCursor ?? this.cursor
        if (t.tail.length) {
          since = Date.now()
          for (const l of t.tail) this.hear(l)
          continue
        }
        if (this.queue.length) continue
        const quiet = Date.now() - since
        await this.rest(quiet < 2000 ? 30 : quiet < 10_000 ? 400 : quiet < 120_000 ? 2000 : quiet < 600_000 ? 5000 : PING)
      }
    } catch (e) {
      if (this.open) this.gone(e as Error)
      this.close()
    }
  }
  private rest(ms: number): Promise<void> {
    return new Promise((ok) => {
      const t = setTimeout(ok, ms)
      this.wake = () => {
        clearTimeout(t)
        ok()
      }
    })
  }
}
interface Running {
  mux: Promise<Mux>
  users: number
  end?: NodeJS.Timeout
}
/** Terminals about to be closed. */
const closing = new Set<Promise<unknown>>()
const running = new Map<string, Running>()
/** Milliseconds a terminal nobody uses stays, for the next connection. */
const LINGER = 60_000
/** The helper on a machine, over a terminal of Orca. There is one for all connections: the terminal can be seen there. */
export async function overOrca(seat: Seat): Promise<{ mux: Mux; release: () => void }> {
  let r = running.get(seat.id)
  if (!r) {
    const made: Running = (r = { mux: startOverOrca(seat), users: 0 }),
      forget = () => {
        if (running.get(seat.id) === made) running.delete(seat.id)
      }
    running.set(seat.id, made)
    made.mux.then((m) => m.onClose(forget), forget)
  }
  const own = r
  clearTimeout(own.end)
  own.users++
  let released = false
  const release = () => {
    if (released) return
    released = true
    if (!--own.users) own.end = setTimeout(() => own.mux.then((m) => m.close()).catch(() => {}), LINGER).unref()
  }
  try {
    return { mux: await own.mux, release }
  } catch (e) {
    release()
    throw e
  }
}
/** Closes every terminal. */
export async function leave(): Promise<void> {
  const all = [...running.values()]
  running.clear()
  await Promise.all(all.map(({ mux }) => mux.then((m) => m.close()).catch(() => {})))
  await Promise.all(closing)
}
async function startOverOrca(seat: Seat): Promise<Mux> {
  const own = keys()
  let line: Lines | undefined,
    t: Terminal | undefined,
    timer: NodeJS.Timeout | undefined,
    late = false
  try {
    return await new Promise<Mux>((ok, fail) => {
      timer = setTimeout(() => fail(new DbError(`${seat.name}: no answer`)), START_TIMEOUT)
      let given = false
      const hear = (text: string) => {
        if (line) return line.hear(text)
        if (/^~none\.\s*$/.test(text)) return fail(noRuntime(seat.name))
        if (!given && /^~up\.\s*$/.test(text)) {
          given = true
          program({ key: own.mine }).then((p) => t!.write(p), fail)
          return
        }
        const theirs = /^~key:([A-Za-z0-9+/=]+)\.\s*$/.exec(text)?.[1]
        if (!theirs) return
        line = new Lines(own.with(theirs, true), (x) => t!.write(x), false)
        const mux = new Mux(line)
        mux.onClose(() => t!.close())
        ok(mux)
      }
      Terminal.open(seat, hear, (e) => {
        fail(new DbError(`${seat.name}: ${e.message}`))
        line?.destroy(e)
      }).then((x) => {
        t = x
        if (late) x.close()
      }, fail)
    })
  } catch (e) {
    late = true
    t?.close()
    throw e
  } finally {
    clearTimeout(timer)
  }
}
