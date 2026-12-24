import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { PW, at, connect, ok } from './env.ts'
describe('Couchbase 7.6', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof connect>>
  const ref = { schema: 'odbt._default', name: '_default', kind: 'collection' as const },
    page = { offset: 0, limit: 10 }
  before(async () => {
    const a = at('couchbase', 8091),
      auth = `Basic ${Buffer.from(`admin:${PW}`).toString('base64')}`
    const post = (path: string, body: Record<string, string>) =>
      fetch(`http://${a.host}:${a.port}${path}`, { method: 'POST', body: new URLSearchParams(body), headers: { authorization: auth } })
    await post('/clusterInit', {
      username: 'admin',
      password: PW,
      port: 'SAME',
      services: 'kv,n1ql,index',
      memoryQuota: '512',
      indexMemoryQuota: '256',
      clusterName: 'odbt'
    })
    await post('/settings/indexes', { storageMode: 'forestdb' })
    await post('/pools/default/buckets', { name: 'odbt', ramQuota: '128', flushEnabled: '1' })
    const q = at('couchbase', 8093)
    for (let i = 0; ; i++) {
      try {
        h = await connect({ kind: 'couchbase', ...q, user: 'admin' })
        ok(await h.run('CREATE PRIMARY INDEX IF NOT EXISTS ON odbt; DELETE FROM odbt'))
        break
      } catch (e) {
        if (i > 90) throw e
        await h?.service.stop()
        await new Promise((r) => setTimeout(r, 1000))
      }
    }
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
})
