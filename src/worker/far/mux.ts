import { Duplex } from 'node:stream'
import type { Bench } from './workbench.ts'

/** What a stream leads to on the other machine: a server there, or SQLite, which is spoken to in lines of JSON. With `bench` it leads nowhere: the file is there once it is open. */
export type Target = { host: string; port: number } | { lite: true } | { bench: Bench }
const OPEN = 0,
  READY = 1,
  DATA = 2,
  END = 3,
  CLOSE = 4,
  PAUSE = 5,
  RESUME = 6,
  PING = 7
const HEAD = 9,
  /** Small enough for others to get their turn. */ PART = 32768

class Stream extends Duplex {
  private held: (() => void) | undefined
  private paused = false
  private told = false
  /** All that was sent has come. */ over = false
  constructor(
    private readonly send: (type: number, body?: Buffer, done?: () => void) => void,
    private readonly gone: () => void
  ) {
    super({ allowHalfOpen: true })
  }
  hear(type: number, body: Buffer): void {
    if (type === DATA) {
      if (!this.push(body) && !this.told) {
        this.told = true
        this.send(PAUSE)
      }
    } else if (type === END) {
      this.over = true
      this.push(null)
    } else if (type === PAUSE) this.paused = true
    else if (type === RESUME) {
      this.paused = false
      const f = this.held
      this.held = undefined
      f?.()
    }
  }
  override _read(): void {
    if (!this.told) return
    this.told = false
    this.send(RESUME)
  }
  override _write(b: Buffer, _: BufferEncoding, done: () => void): void {
    const go = () => {
      for (let i = 0; i < b.length; i += PART) this.send(DATA, b.subarray(i, i + PART), i + PART >= b.length ? done : undefined)
    }
    if (this.paused) this.held = go
    else go()
  }
  override _final(done: () => void): void {
    this.send(END, undefined, done)
  }
  override _destroy(e: Error | null, done: (e: Error | null) => void): void {
    this.gone()
    done(e)
  }
}
/** Carries many streams over one line. Both ends have one. */
export class Mux {
  private readonly streams = new Map<number, Stream>()
  private readonly asked = new Map<number, { ok: (s: Duplex) => void; fail: (e: Error) => void }>()
  private last = 0
  private rest: Buffer = Buffer.alloc(0)
  private why: Error | undefined
  private readonly watchers: (() => void)[] = []
  /** `accept` answers what the other end opens. `heard` is told whenever something came. */
  constructor(
    private readonly line: Duplex,
    private readonly accept?: (to: Target) => Promise<Duplex>,
    private readonly heard: () => void = () => {}
  ) {
    line.on('data', (b: Buffer) => this.take(b))
    line.on('error', (e: Error) => this.end(e))
    line.on('close', () => this.end())
    line.on('end', () => this.end())
    line.resume()
  }
  get open(): boolean {
    return !this.why
  }
  onClose(f: () => void): void {
    if (this.why) f()
    else this.watchers.push(f)
  }
  connect(to: Target): Promise<Duplex> {
    if (this.why) return Promise.reject(this.why)
    const id = ++this.last
    return new Promise((ok, fail) => {
      this.asked.set(id, { ok, fail })
      this.send(OPEN, id, Buffer.from(JSON.stringify(to)))
    })
  }
  ping(): void {
    this.send(PING, 0)
  }
  close(): void {
    this.end()
    this.line.destroy()
  }
  private end(e: Error = new Error('The connection to the other machine was lost')): void {
    if (this.why) return
    this.why = e
    for (const a of this.asked.values()) a.fail(e)
    this.asked.clear()
    for (const s of [...this.streams.values()]) s.destroy(e)
    for (const f of this.watchers) f()
  }
  private send(type: number, id: number, body: Buffer = Buffer.alloc(0), done?: () => void): void {
    if (this.why) return done?.()
    const head = Buffer.alloc(HEAD)
    head.writeUInt32BE(body.length)
    head[4] = type
    head.writeUInt32BE(id, 5)
    this.line.write(Buffer.concat([head, body]), () => done?.())
  }
  private stream(id: number): Stream {
    const s = new Stream(
      (type, body, done) => this.send(type, id, body, done),
      () => {
        if (this.streams.delete(id)) this.send(CLOSE, id)
      }
    )
    // Whoever uses it hears of an error by its end.
    s.on('error', () => {})
    this.streams.set(id, s)
    return s
  }
  private take(b: Buffer): void {
    this.heard()
    this.rest = this.rest.length ? Buffer.concat([this.rest, b]) : b
    for (;;) {
      if (this.rest.length < HEAD) return
      const end = HEAD + this.rest.readUInt32BE()
      if (this.rest.length < end) return
      const type = this.rest[4]!,
        id = this.rest.readUInt32BE(5),
        body = this.rest.subarray(HEAD, end)
      this.rest = this.rest.subarray(end)
      this.on(type, id, body)
    }
  }
  private on(type: number, id: number, body: Buffer): void {
    if (type === OPEN) {
      this.accept?.(JSON.parse(String(body))).then(
        (there) => {
          const s = this.stream(id)
          this.send(READY, id)
          there.pipe(s).pipe(there)
          there.on('close', () => s.end())
          there.on('error', () => s.destroy())
          s.on('close', () => there.destroy())
        },
        (e: Error) => this.send(CLOSE, id, Buffer.from(e.message))
      )
      return
    }
    const a = this.asked.get(id)
    if (a) {
      this.asked.delete(id)
      if (type === READY) a.ok(this.stream(id))
      else a.fail(new Error(String(body) || 'The other machine closed the connection'))
      return
    }
    const s = this.streams.get(id)
    if (!s) return
    if (type === CLOSE) {
      this.streams.delete(id)
      // What has come may still have to be read.
      if (s.over) s.end()
      else s.destroy()
    } else s.hear(type, body)
  }
}
