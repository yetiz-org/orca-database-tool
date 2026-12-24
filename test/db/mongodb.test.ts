import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import type { RowChange } from '../../src/shared/types.ts'
import { at, connect, ok } from './env.ts'
describe('MongoDB 7', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof connect>>
  const ref = { schema: 'odbt', name: 'odd-name.x', kind: 'collection' as const },
    page = { offset: 0, limit: 10 }
  before(async () => {
    h = await connect({ kind: 'mongodb', ...at('mongo', 27017), user: 'root', database: 'odbt' })
    ok(await h.run('db.dropDatabase()', { schema: 'odbt' }))
  })
  after(async () => {
    await h.run('db.dropDatabase()', { schema: 'odbt' })
    await h.service.stop()
  })
  test('shell statements', async () => {
    const s = ok(
      await h.run(
        `db.getCollection('odd-name.x').insertMany([
      { _id: ObjectId("64b000000000000000000001"), n: 1, big: NumberLong("9007199254740993"), dec: NumberDecimal("1.10"), at: ISODate("2024-02-29T12:00:00Z"), tags: ['a', "b"], sub: { x: 1 }, name: 'Zoë' },
      { _id: 2, n: 2, name: "it's", },
      { _id: 'three', n: 3 } ]);
    db.getCollection('odd-name.x').find({ n: { $gte: 2 }, name: /^it/i }).sort({ n: -1 }).limit(5)
    db.getCollection("odd-name.x").aggregate([{ $group: { _id: null, total: { $sum: "$n" } } }])
    db['odd-name.x'].countDocuments({}); db.getCollection('odd-name.x').distinct('n'); show collections`,
        { schema: 'odbt' }
      )
    )
    assert.equal(s.statements.length, 6)
    assert.equal(s.statements[0]!.affected, 3)
    const at = async (i: number) => (await h.m['result.page']({ id: s.statements[i]!.result!.id, offset: 0, limit: 10 })).rows
    assert.deepEqual(await at(1), [[2, 2, "it's"]])
    assert.deepEqual(await at(2), [[null, 6]])
    assert.deepEqual(await at(3), [[3]])
    assert.equal((await at(4)).length, 3)
    assert.deepEqual((await at(5))[0]![0], 'odd-name.x')
  })
  test('shell text is parsed, never run', async () => {
    for (const bad of [
      'db.a.find({ x: process.exit() })',
      'db.a.find(); process.exit()',
      'db.a.find({$where: (function(){})})',
      'process.exit()',
      'db.a.find({a: 1}).forEach(print)',
      'db.a.find({'
    ]) {
      const s = await h.run(bad, { schema: 'odbt' }).catch((e) => ({ statements: [{ error: e.message }] }))
      assert.ok(
        s.statements.some((x) => x.error),
        bad
      )
    }
  })
  test('explorer and grid', async () => {
    assert.ok((await h.m['tree.schemas']({ ds: h.ds })).some((s) => s.name === 'odbt'))
    assert.deepEqual(
      (await h.m['tree.objects']({ ds: h.ds, schema: 'odbt' })).map((o) => [o.name, o.kind]),
      [['odd-name.x', 'collection']]
    )
    const p = await h.m['data.page']({ ds: h.ds, ref, ...page, orderBy: '{ n: 1 }' })
    assert.deepEqual(p.key, ['_id'])
    assert.equal(p.rows[0]![p.columns.findIndex((c) => c.name === 'big')], '9007199254740993')
    assert.equal((await h.m['data.page']({ ds: h.ds, ref, ...page, where: '{ n: 1 }' })).rows.length, 1)
    assert.equal(await h.m['data.count']({ ds: h.ds, ref }), 3)
  })
  test('edits keep types', async () => {
    const id = '64b000000000000000000001',
      changes: RowChange[] = [
        {
          type: 'update' as const,
          key: { _id: id },
          values: { name: 'New', big: '9007199254740995', at: '2025-01-01T00:00:00.000Z', sub: '{ x: 2, y: [1] }' }
        },
        { type: 'delete' as const, key: { _id: 2 } },
        { type: 'insert' as const, values: { n: 9, name: 'nine' } }
      ]
    assert.equal((await h.m['data.changes']({ ds: h.ds, ref, changes, dryRun: true })).length, 3)
    await h.m['data.changes']({ ds: h.ds, ref, changes })
    const s = ok(
      await h.run(
        `db.getCollection('odd-name.x').aggregate([{ $match: { n: 1 } }, { $project: { _id: 0, a: { $type: "$big" }, b: { $type: "$at" }, c: "$sub.y", d: "$name" } }]); db.getCollection('odd-name.x').countDocuments({})`,
        { schema: 'odbt' }
      )
    )
    assert.deepEqual((await h.m['result.page']({ id: s.statements[0]!.result!.id, offset: 0, limit: 1 })).rows[0], [
      'long',
      'date',
      '[1]',
      'New'
    ])
    assert.deepEqual((await h.m['result.page']({ id: s.statements[1]!.result!.id, offset: 0, limit: 1 })).rows[0], [3])
    assert.equal(await h.m['data.cell']({ ds: h.ds, ref, key: { _id: id }, column: 'name' }), 'New')
  })
  test('import, export, search, plan, DDL', async () => {
    const o = await h.m['import.open']({ ds: h.ds, ref: { ...ref, name: 'imp' }, columns: ['_id', 'v'] })
    await h.m['import.rows']({ id: o.id, rows: Array.from({ length: 2500 }, (_, i) => [i, `v${i}`]) })
    assert.equal(await h.m['import.close']({ id: o.id, commit: true }), 2500)
    const s = await h.wait(
      await h.m['export.start']({
        ds: h.ds,
        name: 'x.json',
        from: { type: 'table', ref: { ...ref, name: 'imp' } },
        options: { format: 'json' }
      })
    )
    assert.equal(s.error, undefined)
    assert.equal(
      JSON.parse(Buffer.from((await h.m['file.read']({ id: (s.value as any).file, offset: 0, length: 640000 })).data, 'base64').toString())
        .length,
      2500
    )
    const f = await h.wait(await h.m['search.start']({ ds: h.ds, schema: 'odbt', text: 'v2499' }))
    assert.deepEqual(
      (f.value as any).hits.map((x: any) => x.ref.name),
      ['imp']
    )
    assert.ok(
      (await h.m.plan({ ds: h.ds, session: 's', schema: 'odbt', sql: 'db.imp.find({ v: "v1" })', analyze: false }))[0]!.children.length
    )
    assert.match(await h.m.ddl({ ds: h.ds, ref }), /createCollection/)
  })
  test('read-only', async () => {
    const ro = await connect({ kind: 'mongodb', ...at('mongo', 27017), user: 'root', database: 'odbt', readOnly: true })
    try {
      for (const w of [
        'db.imp.deleteMany({})',
        'db.imp.drop()',
        'db.imp.aggregate([{ $out: "z" }])',
        'db.imp.aggregate([{ "$out": "z" }])',
        'db.runCommand({ drop: "imp" })'
      ])
        await assert.rejects(ro.run(w), /read-only/, w)
      assert.deepEqual(await ro.rows('db.imp.countDocuments()'), [[2500]])
    } finally {
      await ro.service.stop()
    }
  })
})
