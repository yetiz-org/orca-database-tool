// Reading a table can be stopped, whatever the database, and only the read it is about.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DataSource, DbKind, ObjRef } from '../../src/shared/types.ts'
import { at, connect, ok } from './env.ts'

const nap = (n: number) => new Promise((r) => setTimeout(r, n))
const heavy = (t: string, n: string) =>
  `(select sum(a.${n} * b.${n} + c.${n} * d.${n}) from ${['a', 'b', 'c', 'd'].map((x) => `${t} ${x}`).join(', ')}) = 0.5`
const CASES: [string, Partial<DataSource> & { kind: DbKind }, ObjRef, string, setup?: string, password?: string][] = [
  ['PostgreSQL', { kind: 'postgres', ...at('postgres', 5432), user: 'postgres' }, { schema: 'pg_catalog', name: 'pg_class', kind: 'table' }, 'pg_sleep(20) is null'],
  ['MySQL', { kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } }, { schema: 'mysql', name: 'user', kind: 'table' }, 'sleep(20) = 7'],
  ['MariaDB', { kind: 'mariadb', ...at('mariadb', 3306), user: 'root', ssl: { mode: 'prefer' } }, { schema: 'mysql', name: 'help_topic', kind: 'table' }, 'sleep(20) = 7'],
  ['SQL Server', { kind: 'sqlserver', ...at('mssql', 1433), user: 'sa', ssl: { mode: 'require' }, database: 'master' }, { catalog: 'master', schema: 'dbo', name: 'spt_values', kind: 'table' }, heavy('sys.all_columns', 'column_id')],
  ['Oracle', { kind: 'oracle', ...at('oracle', 1521), user: 'system', database: 'FREEPDB1' }, { schema: 'SYSTEM', name: 'HELP', kind: 'table' }, heavy('all_objects', 'object_id')],
  ['MongoDB', { kind: 'mongodb', ...at('mongo', 27017), user: 'root' }, { schema: 'uc_stop', name: 't', kind: 'collection' }, '{ $expr: { $function: { body: "function() { sleep(20000); return true }", args: [], lang: "js" } } }', 'use uc_stop;\ndb.t.drop();\ndb.t.insertOne({ a: 1 })']
]
for (const [name, src, ref, slow, setup] of CASES)
  test(`${name}: a read is stopped, and the others on the same connection go on`, async () => {
    const h = await connect(src)
    try {
      if (setup) ok(await h.run(setup))
      const page = (run: string, where?: string) => h.m['data.page']({ ds: h.ds, ref, offset: 0, limit: 5, run, ...(where ? { where } : {}) }),
        /** The error, or the rows. */
        end = (p: Promise<any>) => p.then((x) => x, (e) => e)
      assert.ok((await page('0')).columns.length)
      const t0 = Date.now(),
        a = end(page('a', slow)),
        b = end(page('b', slow)),
        c = end(page('c'))
      await nap(800)
      // One that waits for its turn never gets to run.
      await h.m['data.stop']({ run: 'b' })
      assert.equal((await b).code, 'STOPPED')
      await h.m['data.stop']({ run: 'a' })
      assert.equal((await a).code, 'STOPPED', String((await a).message))
      assert.ok((await c).columns?.length, String((await c).message))
      assert.ok(Date.now() - t0 < 9000, `took ${Date.now() - t0} ms`)
      const n = end(h.m['data.count']({ ds: h.ds, ref, where: slow, run: 'n' }))
      await nap(500)
      await h.m['data.stop']({ run: 'n' })
      assert.equal((await n).code, 'STOPPED', String((await n).message))
      // Of one that is over, nothing happens.
      await h.m['data.stop']({ run: 'a' })
      assert.ok((await page('d')).columns.length)
      if (setup) ok(await h.run('use uc_stop;\ndb.dropDatabase()'))
    } finally {
      await h.service.stop()
    }
  })
test('MongoDB: a stopped read ends in the database, too, also one of a console', async () => {
  const [, src, ref, , setup] = CASES[5]!,
    h = await connect(src),
    eye = await connect(src)
  try {
    ok(await h.run(setup!.replaceAll('uc_stop', 'uc_stop2')))
    const slow = '{ $where: "/* stopme */ sleep(20000) || true" }',
      find = `db.t.find(${slow})`
    const inside = async () =>
      JSON.stringify(await eye.rows('db.adminCommand({ currentOp: 1, ns: "uc_stop2.t" })', 'admin')).includes('stopme')
    const a = h.m['data.page']({ ds: h.ds, ref: { ...ref, schema: 'uc_stop2' }, offset: 0, limit: 5, where: slow, run: 'a' }).catch((e) => e)
    await nap(700)
    assert.equal(await inside(), true)
    await h.m['data.stop']({ run: 'a' })
    assert.equal((await a).code, 'STOPPED')
    await nap(1500)
    assert.equal(await inside(), false)
    const id = await h.m['exec.start']({ ds: h.ds, session: 's', schema: 'uc_stop2', maxRows: 10, statements: [{ text: find }] }),
      t0 = Date.now()
    await nap(700)
    await h.m['job.cancel']({ id })
    assert.equal((await h.wait(id)).statements[0]!.error, 'Cancelled')
    assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0} ms`)
    ok(await h.run('use uc_stop2;\ndb.dropDatabase()'))
  } finally {
    await h.service.stop()
    await eye.service.stop()
  }
})
test('MySQL: a stopped read ends in the database, too', async () => {
  const src = CASES[1]![1],
    h = await connect(src),
    eye = await connect(src)
  try {
    const live = async () =>
      (await eye.rows("select id from information_schema.processlist where info like '%sleep(19)%' and id <> connection_id()")).length
    const a = h.m['data.page']({ ds: h.ds, ref: CASES[1]![2], offset: 0, limit: 5, where: 'sleep(19) = 7', run: 'a' }).catch((e) => e)
    await nap(700)
    assert.equal(await live(), 1)
    await h.m['data.stop']({ run: 'a' })
    assert.equal((await a).code, 'STOPPED')
    assert.equal(await live(), 0)
  } finally {
    await h.service.stop()
    await eye.service.stop()
  }
})
test('PostgreSQL: a read given up by itself does not cost the open transaction of a shared session', async () => {
  const h = await connect({ ...CASES[0]![1], session: { shared: true } })
  try {
    ok(await h.run('drop table if exists public.uc_stop; create table public.uc_stop(id int)'))
    ok(await h.run('begin; insert into public.uc_stop values (1)'))
    const page = (run: string, where: string) =>
      h.m['data.page']({ ds: h.ds, ref: { schema: 'public', name: 'uc_stop', kind: 'table' }, offset: 0, limit: 5, run, where }).catch((e) => e)
    const a = page('a', 'pg_sleep(1.5) is not null'),
      b = page('b', 'true')
    await nap(500)
    assert.equal(await h.m['data.stop']({ run: 'a' }), false)
    assert.equal(await h.m['data.stop']({ run: 'b' }), true)
    assert.equal((await b).code, 'STOPPED')
    assert.equal((await a).rows?.length, 1)
    ok(await h.run('commit'))
    assert.deepEqual(await h.rows('select id from public.uc_stop'), [[1]])
    // Unless it is wanted all the same.
    ok(await h.run('begin; insert into public.uc_stop values (2)'))
    const c = page('c', 'pg_sleep(9) is not null')
    await nap(500)
    assert.equal(await h.m['data.stop']({ run: 'c', force: true }), true)
    assert.equal((await c).code, 'STOPPED')
    ok(await h.run('rollback'))
    ok(await h.run('drop table public.uc_stop'))
  } finally {
    await h.service.stop()
  }
})
