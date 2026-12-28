import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import type { RpcReply } from '../../src/shared/rpc.ts'
import { type Asker, Line } from '../../src/worker/line.ts'
import type { ConnectConfig } from '../../src/worker/drivers/base.ts'
import { httpRequest } from '../../src/worker/http.ts'
import { createRpc } from '../../src/worker/main.ts'
import type { Service } from '../../src/worker/service.ts'

test('a line without an answer is ended only when the other computer is gone', async () => {
  let there = true,
    asked = 0,
    ended: Error | undefined,
    now = Date.now()
  const a = {
      remoteAddress: '192.0.2.1',
      remotePort: 5432,
      bytesWritten: 0,
      bytesRead: 0,
      destroy: (e: Error) => {
        ended = e
      }
    } satisfies Asker,
    line = new Line(),
    off = line.watch(a),
    over = Promise.withResolvers<void>(),
    waits = line.waiting(over.promise),
    /** Looks every two seconds, as it does while somebody waits. */
    pass = async (seconds: number) => {
      for (let i = 0; i < seconds; i += 2) {
        line.look((now += 2000), async () => {
          asked++
          return there
        })
        await new Promise((ok) => setImmediate(ok))
      }
    }
  await pass(2)
  a.bytesWritten = 100
  await pass(18)
  assert.equal(asked, 0)
  // It thinks for an hour. It is asked now and then, but later and later, as each time costs it a connection.
  await pass(3600)
  assert.ok(asked > 3 && asked < 10, String(asked))
  assert.equal(ended, undefined)
  // An answer, the next question, and the cable is pulled.
  a.bytesRead = 50
  a.bytesWritten = 200
  there = false
  await pass(20)
  assert.equal(ended, undefined)
  await pass(30)
  assert.equal((ended as any)?.code, 'ETIMEDOUT')
  // After a sleep it does not count how long that took.
  ended = undefined
  a.bytesWritten = 300
  await pass(4)
  now += 3600_000
  await pass(18)
  assert.equal(ended, undefined)
  off()
  // Java has a way of its own, perhaps through a proxy: its long query is not ended because this one leads nowhere.
  const java = { ...a, aside: true },
    end = line.watch(java)
  java.bytesWritten++
  await pass(300)
  assert.equal(ended, undefined)
  there = true
  await pass(700)
  there = false
  await pass(2000)
  assert.equal((ended as any)?.code, 'ETIMEDOUT')
  end()
  // The third time, the answer comes first: what says that nobody is there is of the past.
  ended = undefined
  there = true
  const late: ((there: boolean) => void)[] = [],
    b = { ...a, bytesRead: 0, bytesWritten: 0 },
    done = line.watch(b),
    slow = async (seconds: number) => {
      for (let i = 0; i < seconds; i += 2) {
        line.look((now += 2000), () => new Promise((ok) => late.push(ok)))
        await new Promise((ok) => setImmediate(ok))
      }
    }
  await slow(2)
  b.bytesWritten = 9
  for (let i = 0; i < 2; i++) {
    await slow(30)
    late.pop()!(false)
    await new Promise((ok) => setImmediate(ok))
  }
  await slow(30)
  assert.equal(late.length, 1)
  b.bytesRead = 9
  late.pop()!(false)
  await new Promise((ok) => setImmediate(ok))
  assert.equal(ended, undefined)
  // Nor does one count that is still under way when nobody waits any more; and the next wait starts anew.
  b.bytesWritten = 18
  for (let i = 0; i < 2; i++) {
    await slow(30)
    late.pop()!(false)
    await new Promise((ok) => setImmediate(ok))
  }
  await slow(30)
  over.resolve()
  await waits
  // Not even when the next one has begun by then.
  void line.waiting(new Promise(() => {}))
  late.pop()!(false)
  await new Promise((ok) => setImmediate(ok))
  assert.equal(ended, undefined)
  await slow(30)
  assert.equal(late.length, 1)
  done()
  const before = asked
  await pass(100)
  assert.equal(asked, before)
})

test('a line is looked after only while somebody waits for something on it, and cut without the others', async () => {
  const silent = http.createServer(() => {})
  await new Promise<void>((ok) => silent.listen(0, '127.0.0.1', ok))
  const cfg = (line: Line) =>
      ({ host: '127.0.0.1', port: (silent.address() as AddressInfo).port, timeoutMs: 1000, line }) as unknown as ConnectConfig,
    [one, other] = [new Line(), new Line()],
    ask = (l: Line) =>
      httpRequest(cfg(l), '/', {}).then(
        () => 'answered',
        (e) => (e.lost ? 'lost' : e.message)
      ),
    [a, b] = [ask(one), ask(other)]
  let ended = ''
  b.then((x) => (ended = x))
  await new Promise((ok) => setTimeout(ok, 100))
  one.cut()
  assert.equal(await a, 'lost')
  await new Promise((ok) => setTimeout(ok, 100))
  assert.equal(ended, '')
  other.cut()
  assert.equal(await b, 'lost')
  silent.close()
})

test('a request that takes long is waited for in parts, and done once', async () => {
  let ran = 0,
    end: (v: unknown) => void = () => {}
  const methods = {
      slow: () => {
        ran++
        return new Promise((ok) => (end = ok))
      },
      wrong: async () => {
        await new Promise((ok) => setTimeout(ok, 40))
        throw new Error('Not this')
      }
    },
    rpc = createRpc({ methods } as unknown as Service, Promise.resolve(), () => {}, 20)
  let r: RpcReply = await rpc({ m: 'slow', p: '{}' })
  for (let i = 0; i < 3; i++) {
    assert.ok(r.wait)
    r = await rpc({ wait: r.wait })
  }
  end({ rows: 7 })
  r = await rpc({ wait: r.wait! })
  assert.deepEqual([JSON.parse(r.s!), ran], [{ rows: 7 }, 1])
  r = await rpc({ m: 'wrong', p: '{}' })
  while (r.wait) r = await rpc({ wait: r.wait })
  assert.equal(r.error?.message, 'Not this')
  assert.match((await rpc({ wait: 'x' })).error!.message, /expired/)
})
