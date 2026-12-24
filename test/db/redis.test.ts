import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { at, connect, ok } from './env.ts'
describe('Redis 7', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof connect>>
  before(async () => {
    h = await connect({ kind: 'redis', ...at('redis', 6379), database: '3' })
    ok(await h.run('FLUSHDB\nSET "a key" "x \\"y\\" 漢"\nHSET h f1 v1 f2 v2\nRPUSH l a b c\nSADD s m\nZADD z 1.5 one 2 two\nXADD st * k v'))
  })
  after(async () => {
    await h.run('FLUSHDB')
    await h.service.stop()
  })
  test('keys and values', async () => {
    assert.ok((await h.m['tree.schemas']({ ds: h.ds })).some((s) => s.name === 'db3' && s.current))
    assert.deepEqual(
      (await h.m['tree.objects']({ ds: h.ds, schema: 'db3' })).map((o) => [o.name, o.detail]),
      [
        ['a key', 'string'],
        ['h', 'hash'],
        ['l', 'list'],
        ['s', 'set'],
        ['st', 'stream'],
        ['z', 'zset']
      ]
    )
    const v = async (name: string, offset = 0, limit = 10) =>
      h.m['data.page']({ ds: h.ds, ref: { schema: 'db3', name, kind: 'key' }, offset, limit })
    assert.deepEqual((await v('a key')).rows, [['x "y" 漢']])
    assert.deepEqual((await v('h')).rows, [
      ['f1', 'v1'],
      ['f2', 'v2']
    ])
    const l = await v('l', 1, 1)
    assert.deepEqual([l.rows, l.hasMore], [[[1, 'b']], true])
    assert.deepEqual((await v('z')).rows, [
      ['one', '1.5'],
      ['two', '2']
    ])
    assert.equal((await v('st')).rows[0]![1], '{"k":"v"}')
    assert.deepEqual(await h.rows('HGETALL h'), [
      ['f1', 'v1'],
      ['f2', 'v2']
    ])
    assert.deepEqual(await h.rows('GET missing'), [[null]])
    assert.match(await h.m.ddl({ ds: h.ds, ref: { schema: 'db3', name: 'h', kind: 'key' } }), /type: hash/)
    assert.ok((await h.run('GET')).statements[0]!.error)
  })
  test('read-only', async () => {
    const ro = await connect({ kind: 'redis', ...at('redis', 6379), database: '3', readOnly: true })
    try {
      await assert.rejects(ro.run('DEL h'), /read-only/)
      assert.deepEqual(await ro.rows('LLEN l'), [[3]])
    } finally {
      await ro.service.stop()
    }
  })
})
