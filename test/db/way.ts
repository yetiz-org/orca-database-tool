import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import net from 'node:net'
/** How a line breaks: with an end, with a reset, or without a word, so that it only seems to be there. */
export type How = 'end' | 'reset' | 'silence'
/** A way to a server that breaks instead of handing on its answer number `at`: what was asked for is done, and nobody hears of it. */
export async function way(host: string, port: number) {
  const lines = new Set<net.Socket>()
  let came = 0
  let left = Infinity,
    first = () => {},
    how: How = 'end',
    late = 0,
    silent = false
  /** What each connection sent, as a request may come in pieces, and two in one. */
  let sent = new Map<net.Socket, Buffer[]>()
  const server = net.createServer((a) => {
    came++
    const b = net.connect(port, host)
    a.on('data', (d: Buffer) => {
      if (!silent) b.write(d)
      sent.set(a, [...(sent.get(a) ?? []), d])
    })
    b.on('data', (d) => {
      if (silent) return
      if (--left > 0) return void (late ? setTimeout(() => a.destroyed || a.write(d), late) : a.write(d))
      first()
      left = Infinity
      if (how === 'silence') silent = true
      else for (const x of lines) how === 'reset' ? x.resetAndDestroy() : x.destroy()
    })
    for (const [x, y] of [
      [a, b],
      [b, a]
    ] as const) {
      lines.add(x)
      x.on('error', () => {})
      x.on('close', () => {
        lines.delete(x)
        // What one said just before it left is handed on, as the request of PostgreSQL to stop.
        y.destroySoon()
      })
    }
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  return {
    port: (server.address() as net.AddressInfo).port,
    /** `before`: what is done at that moment, just before it. */
    cut: (n: number, by: How = 'end', before = () => {}) => {
      left = n
      how = by
      sent = new Map()
      first = before
    },
    /** Answers take so much longer from now on. */
    slow: (ms: number) => {
      late = ms
    },
    /** How often `text` was sent since the last cut was set. */
    sent: (text: string) => [...sent.values()].reduce((n, l) => n + Buffer.concat(l).toString('latin1').split(text).length - 1, 0),
    /** How many connections were made in all. */
    get came() {
      return came
    },
    get open() {
      return lines.size
    },
    get silent() {
      return silent
    },
    /** What was silent is gone, or all of it, and new lines work again. */
    mend: (all = false) => {
      left = Infinity
      if (silent || all) for (const x of lines) x.destroy()
      silent = false
    },
    get waits() {
      return left !== Infinity
    },
    close: () => server.close()
  }
}
const nap = (ms: number) => new Promise((ok) => setTimeout(ok, ms))
/** None of these may take longer, whatever happens to the line. */
export const soon = <T>(p: Promise<T>, what: string, ms = 30_000): Promise<T> => {
  let t: NodeJS.Timeout
  return Promise.race([
    p,
    new Promise<never>((_, no) => {
      t = setTimeout(() => no(new Error(`${what}: no end`)), ms)
    })
  ]).finally(() => clearTimeout(t))
}
export type Save = (v: number, run: string) => Promise<unknown>
/**
 * Breaks at the first answer, the second and so on, until all of it gets through, and looks each time at what is said and what is there.
 * Then the last answer is only not handed on, and it is stopped: once, and again when that did not help.
 * Resolves to how often a value is seen on its way when all goes well: more than that would be a second try, which nobody asked for.
 */
export async function sweep(
  line: Awaited<ReturnType<typeof way>>,
  what: string,
  next: () => number,
  save: Save,
  has: (v: number) => Promise<boolean>,
  { stop, before, ms = 30_000 }: { stop?: (run: string) => Promise<unknown>; before?: () => void; ms?: number } = {}
): Promise<number> {
  let last = 0,
    usual = 0
  const one = async (n: number, how: How) => {
    const at = `${what}, ${how} at answer ${n}`
    // The connection is there, and all that is asked once.
    let v = next(),
      late = false
    const inTime = <T>(p: Promise<T>, what: string) =>
      soon(p, what, ms).catch((e) => {
        late = true
        line.mend(true)
        throw e
      })
    line.cut(Infinity)
    await inTime(save(v, randomUUID()), `${at}, before it`)
    usual = line.sent(String(v))
    assert.ok(await has(v), at)
    line.cut(n, how, before)
    v = next()
    const run = randomUUID(),
      t0 = Date.now()
    let done = false
    const ends = save(v, run)
      .then(
        () => undefined,
        (e: Error) => e.message
      )
      .finally(() => {
        done = true
      })
    const all = async () => {
      if (how === 'silence') {
        while (!line.silent && !done && !late) await nap(20)
        for (let i = 0; i < 2 && !done && !late; i++) {
          await stop!(run)
          for (let k = 0; k < 160 && !done; k++) await nap(20)
        }
      }
      return ends
    }
    const e = await inTime(all(), at),
      through = line.waits
    if (process.env['TRACE']) console.log(at, Date.now() - t0, e)
    line.mend()
    // What was not answered is not sent again: it may have been done.
    assert.ok(line.sent(String(v)) <= usual, `${at}: sent ${line.sent(String(v))} times instead of ${usual}`)
    const saved = await has(v),
      said = `${at}: ${saved ? 'saved' : 'not saved'}, but: ${e}`
    if (e === undefined) assert.ok(saved, said)
    else if (/Nothing was saved/.test(e)) assert.ok(!saved, said)
    else if (saved) assert.match(e, /[Cc]heck the data before doing it again/, said)
    return through
  }
  for (let n = 1; !(await one(n, 'end')); n++) {
    last = n
    assert.ok(n < 60, `${what}: does not end`)
  }
  // The end of it is where it is saved.
  for (let n = Math.max(1, last - 5); !(await one(n, 'reset')); n++) assert.ok(n < 60, `${what}: does not end`)
  if (stop) await one(last, 'silence')
  return usual
}
