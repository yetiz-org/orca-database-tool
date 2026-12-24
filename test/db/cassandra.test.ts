import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { cassandraSuite } from './cql.ts'
import { at, connect, ok } from './env.ts'
cassandraSuite('Cassandra 4.1, all of it', 'cassandra', 4, false)
describe('Cassandra 4.1', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof connect>>
  const ref = { schema: 'odbt', name: 'OddT', kind: 'table' as const }
  before(async () => {
    h = await connect({ kind: 'cassandra', ...at('cassandra', 9042) }, '')
    ok(
      await h.run(`DROP KEYSPACE IF EXISTS odbt; CREATE KEYSPACE odbt WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1};
      CREATE TABLE odbt."OddT" (a int, b text, c int, name text, big bigint, d decimal, u uuid, ts timestamp, l list<text>, m map<text, int>, bin blob, ok boolean, PRIMARY KEY ((a, b), c)) WITH CLUSTERING ORDER BY (c DESC); CREATE INDEX ix_name ON odbt."OddT" (name);`)
    )
  })
  after(async () => {
    await h.run('DROP KEYSPACE IF EXISTS odbt')
    await h.service.stop()
  })
  test('structure, edits, values', async () => {
    const t = (await h.m['tree.table']({ ds: h.ds, ref }))!
    assert.deepEqual([t.primaryKey!.columns, t.partition, t.indexes[0]!.columns], [['a', 'b', 'c'], 2, ['name']])
    const key = { a: 1, b: "it's", c: 5 }
    await h.m['data.changes']({
      ds: h.ds,
      ref,
      changes: [
        {
          type: 'insert',
          values: {
            ...key,
            name: 'Zoë',
            big: '9007199254740993',
            d: '1.10',
            u: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
            ts: '2024-02-29 12:34:56.123',
            l: "['x', 'it''s']",
            m: "{'k': 1}",
            bin: '0x00ff',
            ok: true
          }
        },
        { type: 'insert', values: { a: 2, b: 'z', c: 1 } }
      ]
    })
    const p = await h.m['data.page']({ ds: h.ds, ref, offset: 0, limit: 10, where: "a = 1 AND b = 'it''s'" }),
      row = Object.fromEntries(p.columns.map((c, i) => [c.name, p.rows[0]![i]]))
    assert.deepEqual(p.key, ['a', 'b', 'c'])
    assert.deepEqual(row, {
      ...key,
      name: 'Zoë',
      big: '9007199254740993',
      d: '1.10',
      u: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
      ts: '2024-02-29 12:34:56.123',
      l: "['x', 'it''s']",
      m: "{'k': 1}",
      bin: '0x00ff',
      ok: true
    })
    await h.m['data.changes']({
      ds: h.ds,
      ref,
      changes: [
        { type: 'update', key, values: { l: "['y']", name: null } },
        { type: 'delete', key: { a: 2, b: 'z', c: 1 } }
      ]
    })
    const q = await h.m['data.page']({ ds: h.ds, ref, offset: 0, limit: 10 })
    assert.equal(q.rows.length, 1)
    assert.equal(q.rows[0]![q.columns.findIndex((c) => c.name === 'l')], "['y']")
    assert.equal(await h.m['data.count']({ ds: h.ds, ref }), 1)
    assert.match(await h.m.ddl({ ds: h.ds, ref }), /PRIMARY KEY \(\(a, b\), c\)/)
  })
  test('paging, import, errors', async () => {
    const o = await h.m['import.open']({ ds: h.ds, ref, columns: ['a', 'b', 'c'] })
    await h.m['import.rows']({ id: o.id, rows: Array.from({ length: 60 }, (_, i) => ['7', 'p', String(i)]) })
    await h.m['import.close']({ id: o.id, commit: true })
    const p = await h.m['data.page']({ ds: h.ds, ref, offset: 50, limit: 5, where: "a = 7 AND b = 'p'" })
    assert.deepEqual([p.rows.map((r) => r[2]), p.hasMore], [[9, 8, 7, 6, 5], true])
    const s = await h.run('SELECT * FROM odbt.nope')
    assert.match(s.statements[0]!.error!, /nope/)
  })
})
