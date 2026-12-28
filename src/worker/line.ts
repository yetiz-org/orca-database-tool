import { AsyncLocalStorage } from 'node:async_hooks'
import net from 'node:net'

/** Something that asks another computer and waits for what it says. */
export interface Asker {
  readonly remoteAddress?: string | undefined
  readonly remotePort?: number | undefined
  /** How much has been asked, and how much was answered. */
  readonly bytesWritten: number
  readonly bytesRead: number
  /** Its line is not ours and may take another way: that this one leads nowhere counts only once it has led there. */ readonly aside?: boolean
  destroy(why: Error): unknown
}
interface Seen {
  a: Asker
  wrote: number
  read: number
  /** Since when nothing came or went. */ since: number
  next: number
  failed: number
  reached: boolean
  /** Grows with whatever makes an answer to an earlier question worthless. */ round: number
}
const current = new AsyncLocalStorage<Line | null>(),
  dial = net.Socket.prototype.connect as (...a: any[]) => net.Socket
net.Socket.prototype.connect = function (this: net.Socket, ...a: any[]) {
  const line = current.getStore()
  if (line) {
    line.add(this)
    if (line.ended) return this
    this.once('connect', () => {
      if (!this.remoteAddress || /^(127\.|::1$|::ffff:127\.)/.test(this.remoteAddress)) return
      // Else an answer that nobody can send any more would be waited for without an end.
      this.setKeepAlive(true, 15_000)
      this.once('close', line.watch(this))
    })
  }
  return dial.apply(this, a)
} as typeof net.Socket.prototype.connect

/** What was sent into a net that is gone is sent again by the system for up to a quarter of an hour. After so long without an answer it is asked whether the other computer can still be reached; again later and later, as each time costs it a connection. */
const FIRST = 20_000,
  AGAIN = 8_000,
  FAILS = 3
/** All that one connection to a database opened, whichever driver it is of. */
export class Line {
  private readonly sockets = new Set<net.Socket>()
  private others: (() => void)[] = []
  /** Nothing opens on it any more. */ ended = false
  private readonly end = Promise.withResolvers<Error>()
  /** Why it was cut, once it is. */ readonly whenCut = this.end.promise
  private readonly seen = new Set<Seen>()
  private waits = 0
  private last = 0
  private timer: NodeJS.Timeout | undefined
  /** The one that what runs now belongs to. */
  static get here(): Line | undefined {
    return current.getStore() ?? undefined
  }
  /** What `f` connects to belongs to it. */
  open<T>(f: () => T): T {
    return current.run(this, f)
  }
  add(s: net.Socket): void {
    // Whoever opens it listens to it only after this.
    if (this.ended) process.nextTick(() => s.destroy(new Error('The connection is closed')))
    this.sockets.add(s)
    s.once('close', () => this.sockets.delete(s))
  }
  /** What else has to end with it, such as a process of its own. */
  also(end: () => void): void {
    if (this.ended) queueMicrotask(end)
    else this.others.push(end)
  }
  /** Drivers wait for a server to say goodbye. This one does not, and whoever waits for an answer learns that none will come. */
  cut(why = new Error('The connection is closed')): void {
    this.ended = true
    this.end.resolve(why)
    this.clear()
  }
  /** The same, but it goes on with what is opened next. */
  clear(): void {
    // What a library does about it, such as to try again, belongs to this line as well.
    this.open(() => {
      for (const s of this.sockets) s.destroy()
      for (const end of this.others.splice(0)) end()
    })
  }
  /** Looks after `a` until what this returns is called. */
  watch(a: Asker): () => void {
    const x = { a, wrote: a.bytesWritten, read: a.bytesRead, since: this.last, next: FIRST, failed: 0, reached: !a.aside, round: 0 }
    this.seen.add(x)
    return () => this.seen.delete(x)
  }
  /** Looks only while somebody waits for something on this line. */
  async waiting<T>(f: Promise<T>): Promise<T> {
    if (!this.waits++) {
      this.last = 0
      // What was asked for an earlier wait says nothing about this one.
      for (const x of this.seen) again(x, Date.now())
      this.timer = setInterval(() => this.look(), 2000)
      this.timer.unref?.()
    }
    try {
      return await f
    } finally {
      if (!--this.waits) clearInterval(this.timer)
    }
  }
  /** The parameters are for tests, which do not have the time. */
  look(now = Date.now(), ask = reachable): void {
    // Nobody looked for a while, or the computer slept: its network may need a moment, too.
    if (now - this.last > 10_000) for (const x of this.seen) again(x, now)
    this.last = now
    for (const x of this.seen) {
      const { a } = x
      if (a.bytesWritten !== x.wrote || a.bytesRead !== x.read) {
        again(x, now)
        continue
      }
      if (now - x.since < x.next) continue
      // Not again before this one is answered.
      x.next = Infinity
      const { round } = x
      void ask(a.remoteAddress!, a.remotePort!).then((there) => {
        // Meanwhile the server may have said something, and nobody waits any more.
        if (x.round !== round || !this.waits || a.bytesWritten !== x.wrote || a.bytesRead !== x.read || !this.seen.has(x)) return
        const past = now - x.since
        if (there || !x.reached) {
          x.reached ||= there
          x.failed = 0
          x.next = past * 2
        } else if (++x.failed < FAILS) x.next = past + AGAIN / 2
        else this.open(() => a.destroy(Object.assign(new Error('The other computer cannot be reached any more'), { code: 'ETIMEDOUT' })))
      })
    }
  }
}
const again = (x: Seen, now: number): void => {
  Object.assign(x, { wrote: x.a.bytesWritten, read: x.a.bytesRead, since: now, next: FIRST, failed: 0, round: x.round + 1 })
}
/** What `f` connects to looks after itself. */
export const unwatched = <T>(f: () => T): T => current.run(null, f)

/** Whether anything answers there; one that refuses does. */
const reachable = (host: string, port: number): Promise<boolean> =>
  new Promise((ok) => {
    const s = new net.Socket(),
      done = (there: boolean) => {
        clearTimeout(t)
        s.destroy()
        ok(there)
      },
      t = setTimeout(() => done(false), AGAIN)
    s.once('connect', () => done(true))
    s.once('error', (e: NodeJS.ErrnoException) => done(/^ECONN(REFUSED|RESET)$/.test(e.code ?? '')))
    dial.call(s, { host, port })
  })
