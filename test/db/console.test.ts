import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { at, connect } from './env.ts'

let db: Awaited<ReturnType<typeof connect>>
before(async () => {
  db = await connect({ kind: 'postgres', ...at('postgres', 5432), user: 'postgres' })
})
after(() => db.service.stop())

test('a text is found in all rows and all of a value', async () => {
  const s = await db.run("select i, case when i % 2 = 0 then repeat('x', 3000) || 'Needle' end from generate_series(1, 6) i", {
      maxRows: 100
    }),
    id = s.statements[0]!.result!.id
  assert.deepEqual(await db.m['result.find']({ id, text: 'nEEdle' }), { at: [3, 7, 11], more: false })
  assert.deepEqual(await db.m['result.find']({ id, text: 'none' }), { at: [], more: false })
  const many = (await db.run('select 1 from generate_series(1, 21000)', { maxRows: 50000 })).statements[0]!.result!.id,
    r = await db.m['result.find']({ id: many, text: '1' })
  assert.deepEqual([r.at.length, r.at.at(-1), r.more], [20000, 19999, true])
})
test('a long query tells of its end, unless somebody saw it, stopped it, or it was short', async () => {
  const tell = { ok: 'done', bad: 'failed' },
    start = (text: string) => db.m['exec.start']({ ds: db.ds, session: 's', maxRows: 10, statements: [{ text }], tell }),
    rest = () => new Promise((ok) => setTimeout(ok, 1700))
  db.service.longMs = 300
  const seen = await start('select pg_sleep(0.4)')
  await db.wait(seen)
  await db.m['job.seen']({ id: seen })
  await db.wait(await start('select 1'))
  const stopped = await start('select pg_sleep(20)')
  await new Promise((ok) => setTimeout(ok, 400))
  await db.m['job.cancel']({ id: stopped })
  await db.wait(stopped)
  await rest()
  assert.deepEqual(db.host.told, [])
  await db.wait(await start('select pg_sleep(0.4)'))
  await db.wait(await start('select 1 / (select 0 from pg_sleep(0.4))'))
  await rest()
  // Only the connection and the time: a notification may be read by others.
  assert.deepEqual(db.host.told, ['done | postgres · 0:00', 'failed | postgres · 0:00'])
})
test('where care is needed, a console begins with manual commits', async () => {
  const care = await connect({ kind: 'postgres', ...at('postgres', 5432), user: 'postgres', careful: true }),
    state = (session: string) => care.m['session.state']({ ds: care.ds, session })
  try {
    assert.equal((await state('s')).mode, 'manual')
    await care.run('drop table if exists odbt_care')
    await care.m['tx.finish']({ ds: care.ds, session: 's', how: 'commit' })
    await care.run('create table odbt_care (a int)')
    assert.deepEqual([(await state('s')).inTx, (await db.rows("select to_regclass('odbt_care')::text"))[0]], [true, [null]])
    await care.m['tx.finish']({ ds: care.ds, session: 's', how: 'rollback' })
    // Whoever chooses otherwise has it otherwise.
    await care.m['tx.mode']({ ds: care.ds, session: 's', mode: 'auto' })
    await care.run('create table odbt_care (a int)')
    assert.deepEqual((await db.rows("select to_regclass('odbt_care')::text"))[0], ['odbt_care'])
    await care.m['ds.save']({ source: { ...(await care.m['hello']()).sources[0]!, session: { shared: true } }, force: true })
    assert.equal((await state('s')).mode, 'auto')
  } finally {
    await db.run('drop table if exists odbt_care')
    await care.service.stop()
  }
})
test('pins, recent tables and queries are kept, and what is gone is not listed', async () => {
  const x = await connect({ kind: 'postgres', ...at('postgres', 5432), user: 'postgres' }),
    ref = (name: string) => ({ schema: 'a', name, kind: 'table' as const })
  try {
    await x.m['marks.pin']({ ds: x.ds, ref: ref('t'), on: true })
    await x.m['marks.pin']({ ds: x.ds, ref: ref('t'), on: true })
    for (const n of ['t', 'u', 't', 't']) await x.m['marks.opened']({ ds: x.ds, ref: ref(n) })
    const q = { id: 'q', name: 'one', sql: 'select 1', ds: x.ds, at: 1 }
    await x.m['marks.query']({ query: q })
    await x.m['marks.query']({ query: { ...q, name: 'two' } })
    const m = await x.m['marks.get']()
    assert.deepEqual([m.pins.length, m.recent.map((y) => y.ref.name), m.queries.map((y) => y.name)], [1, ['t', 'u'], ['two']])
    await x.m['ds.delete']({ id: x.ds })
    const after = await x.m['marks.get']()
    assert.deepEqual([after.pins, after.recent, after.queries.length], [[], [], 1])
    assert.deepEqual((await x.m['marks.query']({ query: q, gone: true })).queries, [])
  } finally {
    await x.service.stop()
  }
})
