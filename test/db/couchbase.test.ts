import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, test } from 'node:test'
import { bucket } from './couch.ts'
import { PW, at, connect, ok } from './env.ts'
describe('Couchbase 7.6', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof bucket>>
  const ref = { schema: 'odbt._default', name: '_default', kind: 'collection' as const },
    page = { offset: 0, limit: 10 }
  before(async () => {
    h = await bucket('odbt')
  })
  after(async () => {
    await h.service.stop()
  })
  test('N1QL, explorer, grid and edits', async () => {
    await h.m['data.changes']({
      ds: h.ds,
      ref,
      changes: [
        { type: 'insert', values: { _id: "a'1", name: 'Zoë', n: 1, tags: '["x"]' } },
        { type: 'insert', values: { _id: 'b', n: 2 } }
      ]
    })
    assert.ok((await h.m['tree.schemas']({ ds: h.ds })).some((s) => s.name === 'odbt._default'))
    assert.deepEqual(
      (await h.m['tree.objects']({ ds: h.ds, schema: 'odbt._default' })).map((o) => o.name),
      ['_default']
    )
    let p = await h.m['data.page']({ ds: h.ds, ref, ...page, orderBy: 'd.n' })
    assert.deepEqual([p.rows.length, p.key, p.rows[0]![0]], [2, ['_id'], "a'1"])
    await h.m['data.changes']({
      ds: h.ds,
      ref,
      changes: [
        { type: 'update', key: { _id: "a'1" }, values: { name: 'New' } },
        { type: 'delete', key: { _id: 'b' } }
      ]
    })
    p = await h.m['data.page']({ ds: h.ds, ref, ...page })
    assert.deepEqual([p.rows.length, p.rows[0]![p.columns.findIndex((c) => c.name === 'name')]], [1, 'New'])
    assert.equal(await h.m['data.count']({ ds: h.ds, ref }), 1)
    assert.deepEqual(await h.rows('SELECT RAW COUNT(*) FROM odbt'), [[1]])
    assert.ok((await h.m['tree.table']({ ds: h.ds, ref }))!.columns.length)
    assert.ok((await h.m.plan({ ds: h.ds, session: 's', sql: 'SELECT * FROM odbt', analyze: false })).length)
    assert.ok((await h.run('SELECT FROM')).statements[0]!.error)
  })
  test('what something in between answers is no answer of the database', async () => {
    const q = at('couchbase', 8093)
    let says: string | undefined,
      status = 502
    // Hands every request on, and may say something else than what comes back.
    const between = http.createServer(async (r, w) => {
      const body: Buffer[] = []
      for await (const b of r) body.push(b as Buffer)
      const a = await fetch(`http://${q.host}:${q.port}${r.url}`, {
        method: 'POST',
        body: Buffer.concat(body),
        headers: { 'content-type': 'application/json', authorization: r.headers.authorization ?? '' }
      })
      const text = await a.text()
      w.writeHead(says ? status : a.status, { 'content-type': 'application/json' }).end(says ?? text)
    })
    await new Promise<void>((done) => between.listen(0, '127.0.0.1', done))
    const g = await connect({ kind: 'couchbase', host: '127.0.0.1', port: (between.address() as AddressInfo).port, user: 'admin' }, PW),
      add = (id: string) => g.m['data.changes']({ ds: g.ds, ref, changes: [{ type: 'insert', values: { _id: id, n: 1 } }] }),
      there = async (id: string) => (await h.rows(`SELECT RAW COUNT(*) FROM odbt USE KEYS "${id}"`))[0]![0]
    try {
      await add('g0')
      ok(await g.run('SELECT 1'))
      for (const [i, [code, x]] of (
        [
          [502, '{"message":"Bad gateway"}'],
          [502, '{"status":"error"}'],
          [502, '<h1>Bad gateway</h1>'],
          [408, '{"status":"timeout"}']
        ] as const
      ).entries()) {
        status = code
        says = x
        await assert.rejects(add(`g${i + 1}`), /HTTP (502|408)[^]*It is not known whether this was saved/)
        const s = (await g.run(`INSERT INTO odbt (KEY, VALUE) VALUES ("s${i}", {"n": 1})`)).statements[0]!
        assert.match(s.error ?? '', /HTTP (502|408)[^]*It is not known whether this was saved/)
        says = undefined
        assert.deepEqual([await there(`g${i + 1}`), await there(`s${i}`)], [1, 1])
      }
      // What the database says itself is sure.
      await assert.rejects(add('g0'), /Nothing was saved\./)
      await assert.rejects(
        g.m['data.changes']({ ds: g.ds, ref, changes: [{ type: 'delete', key: { _id: 'nobody' } }] }),
        /matched no document[^]*Nothing was saved\./
      )
    } finally {
      await g.service.stop()
      between.close()
    }
  })
})
