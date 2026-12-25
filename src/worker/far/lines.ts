import { Duplex } from 'node:stream'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { type Keys } from './seal.ts'

/** Orca gives back no more than 4000 characters of a line. */
const PART = 2800,
  /** Bytes that may be on the way to where Orca keeps them; what is beyond that, it drops. */ WINDOW = 90_000
const DATA = 0,
  SEEN = 1
/** A stream of bytes as numbered lines of packed and sealed text, among whatever else a terminal shows. */
export class Lines extends Duplex {
  private out = 0
  private next = 0
  private sent = 0
  private seen = 0
  private got = 0
  private told = 0
  /** Of a block that has not come as a whole. */ private rest: Buffer = Buffer.alloc(0)
  private waiting: { b: Buffer; done: () => void } | undefined
  /** `put` writes text that ends in a line break; `limited`: this end writes to where only a part is kept until it is read. */
  constructor(
    private readonly box: ReturnType<Keys['with']>,
    private readonly put: (text: string) => void,
    private readonly limited: boolean
  ) {
    super()
  }
  private line(type: number, b: Buffer): string {
    const n = this.out++
    return `~${n.toString(36)}:${this.box.seal(n, Buffer.concat([Buffer.of(type), b])).toString('base64')}.\n`
  }
  /** Takes a line of text; anything but the next line of the other end is left out. */
  hear(text: string): void {
    const m = /~([0-9a-z]+):([A-Za-z0-9+/=]+)\.\s*$/.exec(text)
    if (!m || this.destroyed) return
    const n = parseInt(m[1]!, 36)
    // One that was sent again because nobody knew whether it had come.
    if (n < this.next) return
    let b: Buffer
    try {
      if (n > this.next) throw new Error()
      b = this.box.unseal(n, Buffer.from(m[2]!, 'base64'))
    } catch {
      this.destroy(new Error('A part of what the other machine sent was lost'))
      return
    }
    this.next++
    if (b[0] === SEEN) {
      this.seen = b.readUIntBE(1, 6)
      this.go()
      return
    }
    this.got += b.length - 1
    this.rest = Buffer.concat([this.rest, b.subarray(1)])
    for (let end; this.rest.length >= 4 && this.rest.length >= (end = 4 + this.rest.readUInt32BE()); this.rest = this.rest.subarray(end))
      this.push(inflateRawSync(this.rest.subarray(4, end)))
    if (!this.limited && this.got - this.told > WINDOW / 3) {
      this.told = this.got
      const x = Buffer.alloc(6)
      x.writeUIntBE(this.got, 0, 6)
      this.put(this.line(SEEN, x))
    }
  }
  override _read(): void {}
  override _write(b: Buffer, _: BufferEncoding, done: () => void): void {
    const packed = deflateRawSync(b),
      size = Buffer.alloc(4)
    size.writeUInt32BE(packed.length)
    this.waiting = { b: Buffer.concat([size, packed]), done }
    this.go()
  }
  override _writev(l: { chunk: Buffer }[], done: () => void): void {
    this._write(Buffer.concat(l.map((x) => x.chunk)), 'buffer' as BufferEncoding, done)
  }
  private go(): void {
    const w = this.waiting
    if (!w) return
    while (w.b.length && (!this.limited || this.sent - this.seen < WINDOW)) {
      const part = w.b.subarray(0, PART)
      w.b = w.b.subarray(PART)
      this.sent += part.length
      this.put(this.line(DATA, part))
    }
    if (w.b.length) return
    this.waiting = undefined
    w.done()
  }
}
