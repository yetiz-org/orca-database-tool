import assert from 'node:assert/strict'
import net from 'node:net'
import { test } from 'node:test'
import { sweep, way } from '../db/way.ts'

/** A server that keeps each line it is sent and answers so many of them. */
async function server(answers = Infinity) {
  const kept: string[] = [],
    s = net.createServer((c) => {
      let rest = ''
      c.on('error', () => {})
      c.on('data', (d) => {
        const l = (rest + d).split('\n')
        rest = l.pop()!
        for (const x of l) {
          kept.push(x)
          if (kept.length <= answers) c.write('ok\n')
        }
      })
    })
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok))
  return { kept, port: (s.address() as net.AddressInfo).port, close: () => s.close() }
}
/** Sends in these pieces over one connection and waits for `n` answers. */
const send = (port: number, pieces: string[], n: number) =>
  new Promise<void>((ok, fail) => {
    const c = net.connect(port, '127.0.0.1', async () => {
      for (const x of pieces) {
        c.write(x)
        await new Promise((next) => setTimeout(next, 30))
      }
    })
    let got = ''
    c.setNoDelay()
    c.on('data', (d) => {
      got += d
      if (got.split('\n').length > n) ok(void c.destroy())
    })
    c.on('error', () => {})
    c.on('close', () => fail(new Error('Check the data before doing it again')))
  })

test('what is sent again is counted, however it is cut into pieces', async () => {
  const s = await server(),
    line = await way('127.0.0.1', s.port)
  line.cut(Infinity)
  await send(line.port, ['add 71', '23\n'], 1)
  assert.equal(line.sent('7123'), 1)
  await send(line.port, ['add 7456\nadd 7456\n'], 2)
  assert.equal(line.sent('7456'), 2)
  for (let i = 0; i < 2; i++) await send(line.port, ['add 7789\n'], 1)
  assert.equal(line.sent('7789'), 2)
  line.close()
  s.close()
})
test('a sweep fails on a second try', async () => {
  const s = await server(),
    line = await way('127.0.0.1', s.port),
    has = async (v: number) => s.kept.includes(`add ${v}`)
  let v = 7000
  const add = (v: number) => send(line.port, [`add ${v}\n`], 1)
  assert.equal(await sweep(line, 'once', () => ++v, add, has), 1)
  await assert.rejects(
    sweep(
      line,
      'twice',
      () => ++v,
      (v) => add(v).catch(() => add(v)),
      has
    ),
    /sent 2 times instead of 1/
  )
  line.close()
  s.close()
})
// From the very first, and only when it is about a silent line, where a loop waits for that.
for (const [answers, stops] of [
  [0, false],
  [9, true]
] as const)
  test(`a sweep ends when no answer comes after ${answers}, and leaves no line`, async () => {
    const s = await server(answers),
      line = await way('127.0.0.1', s.port)
    let v = 7000,
      stopped = 0
    try {
      await assert.rejects(
        sweep(
          line,
          'mute',
          () => ++v,
          (v) => send(line.port, [`add ${v}\n`], 1),
          async (v) => s.kept.includes(`add ${v}`),
          { ms: 300, ...(stops ? { stop: async () => stopped++ } : {}) }
        ),
        /no end/
      )
      assert.equal(s.kept.length, answers + 1)
      for (let n = 0; n < 20 && line.open; n++) await new Promise((ok) => setTimeout(ok, 25))
      assert.equal(line.open, 0)
      // Had the loop gone on, it would have begun to stop it by now.
      await new Promise((ok) => setTimeout(ok, 200))
      assert.equal(stopped, 0)
    } finally {
      line.mend(true)
      line.close()
      s.close()
    }
  })
