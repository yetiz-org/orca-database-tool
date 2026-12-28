import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { Double, Long, MongoClient, ObjectId } from 'mongodb'
import { alterTable } from '../../src/shared/sqlgen.ts'
import type { DataSource, ExportFormat, ObjRef } from '../../src/shared/types.ts'
import { PW, at, connect, ok } from './env.ts'

test('a file with a transaction of its own ends like it does in psql', async () => {
  const h = await connect({ kind: 'postgres', ...at('postgres', 5432), user: 'postgres' }),
    file = async (text: string) => {
      ok(await h.run('truncate odbt_tx.a, odbt_tx.b; insert into odbt_tx.a values (1, $$old$$); insert into odbt_tx.b values (1, $$old$$)'))
      const s = await h.wait(
        await h.m['script.start']({
          ds: h.ds,
          schema: 'odbt_tx',
          file: await h.m['file.put']({ data: Buffer.from(text).toString('base64') })
        })
      )
      return [s.error?.split('\n')[0], await h.rows('select * from odbt_tx.a'), await h.rows('select * from odbt_tx.b')]
    },
    old = [[1, 'old']],
    row = 'copy a from stdin;\n10\tnew\n\\.\n'
  try {
    ok(
      await h.run(
        'drop schema if exists odbt_tx cascade; create schema odbt_tx; create table odbt_tx.a(i int, s text); create table odbt_tx.b(i int, s text)'
      )
    )
    assert.deepEqual(await file(`begin;\ndelete from a;\n${row}rollback;\n`), [undefined, old, old])
    assert.deepEqual(await file(`begin;\ndelete from a;\n${row}commit;\n`), [undefined, [[10, 'new']], old])
    const [error, a, b] = await file(`begin;\ndelete from a;\ndelete from b;\n${row}copy b from stdin;\nbad\tnew\n\\.\ncommit;\n`)
    assert.match(error as string, /^Line \d+: invalid input syntax/)
    assert.deepEqual([a, b], [old, old])
    assert.deepEqual(
      await file(
        'begin;\ncreate temp table x(i int, s text) on commit drop;\ncopy x from stdin;\n10\tnew\n\\.\ninsert into a select * from x;\ncommit;\n'
      ),
      [
        undefined,
        [
          [1, 'old'],
          [10, 'new']
        ],
        old
      ]
    )
    assert.deepEqual(await file(`begin;\ndelete from a;\n${row}`), [
      'The file ends in the middle of a transaction, so nothing after its BEGIN was kept',
      old,
      old
    ])
    // Without one of its own, the rows of a COPY are kept, all or none.
    assert.deepEqual(await file(row), [undefined, [...old, [10, 'new']], old])
    // What the server says also holds for a commit that fails, and for a transaction begun by hand.
    const tx = async () => (await h.m['session.state']({ ds: h.ds, session: 's' })).inTx
    ok(await h.run('create table odbt_tx.k(i int primary key, p int references odbt_tx.k(i) deferrable initially deferred)'))
    ok(await h.run('begin; insert into odbt_tx.k values (1, 2)'))
    assert.equal(await tx(), true)
    assert.match((await h.run('commit')).statements[0]!.error!, /foreign key/)
    assert.equal(await tx(), false)
  } finally {
    await h.run('drop schema if exists odbt_tx cascade')
    await h.service.stop()
  }
})

test('documents go to another MongoDB database as they are', async () => {
  const h = await connect({ kind: 'mongodb', ...at('mongo', 27017), user: 'root', database: 'odbt_xa' }),
    c = new MongoClient(`mongodb://root:${PW}@${at('mongo', 27017).host}:${at('mongo', 27017).port}/?directConnection=true`),
    raw = async (db: string, name: string) =>
      (await c.db(db).collection(name).find({}, { raw: true }).sort({ _id: 1 }).toArray()).map((d) =>
        (d as unknown as Buffer).toString('hex')
      )
  try {
    await c.connect()
    for (const d of ['odbt_xa', 'odbt_xb']) await c.db(d).dropDatabase()
    const doc = () => ({
      _id: new ObjectId(),
      at: new Date(1704067200123),
      n: { a: [1, { b: null }], l: Long.fromString('9007199254740993') },
      tags: ['x', '{"a":1}'],
      d: new Double(2),
      l: Long.fromNumber(5),
      re: /a.b/i,
      bin: Buffer.from('00ff27', 'hex'),
      s: '0x31',
      none: null
    })
    await c
      .db('odbt_xa')
      .collection('c')
      .insertMany(Array.from({ length: 2500 }, doc))
    const ref = (schema: string, name: string): ObjRef => ({ schema, name, kind: 'collection' })
    let s = await h.wait(
      await h.m['copy.schema']({ from: { ds: h.ds, schema: 'odbt_xa' }, to: { ds: h.ds, schema: 'odbt_xb' }, make: false, data: true })
    )
    assert.equal(s.error, undefined)
    s = await h.wait(
      await h.m['copy.start']({
        from: { ds: h.ds, ref: ref('odbt_xa', 'c'), where: '{s: "0x31"}' },
        to: { ds: h.ds, ref: ref('odbt_xb', 'one') },
        create: true
      })
    )
    assert.deepEqual([s.error, (s.value as any).rows], [undefined, 2500])
    const was = await raw('odbt_xa', 'c')
    assert.deepEqual(await raw('odbt_xb', 'c'), was)
    assert.deepEqual(await raw('odbt_xb', 'one'), was)
  } finally {
    for (const d of ['odbt_xa', 'odbt_xb']) await c.db(d).dropDatabase()
    await c.close()
    await h.service.stop()
  }
})

test('SQLite keeps the type of every value, whatever its column says', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'odbt-x-')),
    file = (n: string) => join(dir, n)
  for (const n of ['a', 'b', 'c', 'd']) writeFileSync(file(n), '')
  const h = await connect({ kind: 'sqlite', file: file('a') }),
    ids: Record<string, string> = {}
  try {
    for (const n of ['b', 'c', 'd']) {
      ids[n] = randomUUID()
      await h.m['ds.save']({ source: { id: ids[n], name: n, kind: 'sqlite', file: file(n) } as DataSource })
    }
    const types = ['', 'ANY', 'TEXT', 'NUMERIC', 'INTEGER', 'REAL', 'BLOB', 'VARCHAR(10)', 'JSON', 'BOOLEAN', 'DATE'],
      values =
        "x'31', x'00ff27', x'', '', '1', 1, 1.0, 1.5, -0.0, 9e999, -9e999, 1e300, '0x31', x'e4b8ad', 9007199254740993, '9007199254740993', 'it''s', 'a' || char(13) || char(10) || 'b', null"
    ok(
      await h.run(
        `create table t(id integer primary key, ${types.map((x, i) => `c${i} ${x}`).join(', ')}); insert into t ${values
          .split(', ')
          .map((v) => `select null, ${types.map(() => v).join(', ')}`)
          .join(' union all ')}`
      )
    )
    const see = async (ds: string) => {
      const out: unknown[] = []
      for (const i of types.keys()) {
        const s = await h.wait(
          await h.m['exec.start']({
            ds,
            session: 'z',
            maxRows: 500,
            statements: [{ text: `select typeof(c${i}), quote(c${i}) from t order by id` }]
          })
        )
        out.push((await h.m['result.page']({ id: ok(s).statements[0]!.result!.id, offset: 0, limit: 500 })).rows)
      }
      return out
    }
    const was = await see(h.ds),
      ref: ObjRef = { schema: 'main', name: 't', kind: 'table' }
    let s = await h.wait(
      await h.m['copy.schema']({ from: { ds: h.ds, schema: 'main' }, to: { ds: ids['b']!, schema: 'main' }, make: false, data: true })
    )
    assert.equal(s.error, undefined)
    assert.deepEqual(await see(ids['b']!), was)
    s = await h.wait(await h.m['copy.start']({ from: { ds: h.ds, ref }, to: { ds: ids['c']!, ref }, create: true }))
    assert.equal(s.error, undefined)
    assert.deepEqual(await see(ids['c']!), was)
    // Both kinds of SQL file: the second one puts right what the first left empty.
    const files = async (format: ExportFormat) => {
      const x = await h.wait(
        await h.m['export.start']({ ds: h.ds, name: 'x', from: { type: 'table', ref }, options: { format, key: ['id'], ref } })
      )
      assert.equal(x.error, undefined)
      return (x.value as { file: string }).file
    }
    const play = async (f: string) => {
      const { data } = await h.m['file.read']({ id: f, offset: 0, length: 600_000 }),
        x = await h.wait(await h.m['script.start']({ ds: ids['d']!, file: await h.m['file.put']({ data }) }))
      assert.equal(x.error, undefined)
    }
    const make = `create table t(id integer primary key, ${types.map((x, i) => `c${i} ${x}`).join(', ')})`
    await h.wait(await h.m['exec.start']({ ds: ids['d']!, session: 'z', maxRows: 1, statements: [{ text: make }] }))
    await play(await files('sql-insert'))
    assert.deepEqual(await see(ids['d']!), was)
    await h.wait(
      await h.m['exec.start']({
        ds: ids['d']!,
        session: 'z',
        maxRows: 1,
        statements: [{ text: `update t set ${types.map((_, i) => `c${i} = 'q'`).join(', ')}` }]
      })
    )
    await play(await files('sql-update'))
    assert.deepEqual(await see(ids['d']!), was)
  } finally {
    await h.service.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CockroachDB does not replace a view or a function that is there', async () => {
  const h = await connect({ kind: 'cockroachdb', ...at('cockroach', 26257), user: 'root', database: 'defaultdb' }, ''),
    there = async (sql: string) => ok(await h.run(sql, { catalog: 'odbt_xo', session: 'o' }))
  try {
    ok(
      await h.run(
        "drop database if exists odbt_xo cascade; drop schema if exists odbt_x cascade; create database odbt_xo; create schema odbt_x; create table odbt_x.p(id int primary key, n text); create view odbt_x.v as select id, n from odbt_x.p; create function odbt_x.f(a int) returns int language sql as 'select a + 1'"
      )
    )
    for (const [make, look] of [
      ["create view odbt_x.v as select 7::int as id, 'mine'::text as n", 'select * from odbt_x.v'],
      ["create function odbt_x.f(a int) returns int language sql as 'select 99'", 'select odbt_x.f(1)']
    ]) {
      await there(`drop schema if exists odbt_x cascade; create schema odbt_x; ${make}`)
      const s = await h.wait(
        await h.m['copy.schema']({
          from: { ds: h.ds, schema: 'odbt_x' },
          to: { ds: h.ds, catalog: 'odbt_xo', schema: 'odbt_x' },
          make: false,
          data: true
        })
      )
      assert.match(s.error ?? '', /already exists[\s\S]*What was copied before this stays/)
      const r = (await there(look!)).statements[0]!.result!
      assert.match(JSON.stringify((await h.m['result.page']({ id: r.id, offset: 0, limit: 5 })).rows), /7|99/)
    }
  } finally {
    await h.run('drop database if exists odbt_xo cascade; drop schema if exists odbt_x cascade')
    await h.service.stop()
  }
})

const ro = join(mkdtempSync(join(tmpdir(), 'odbt-ro-')), 'a.db')
writeFileSync(ro, '')
after(() => rmSync(dirname(ro), { recursive: true }))
const no = /^Startup SQL: .*read-only/
const readOnlyFirst = (h: Awaited<ReturnType<typeof connect>>, source: DataSource) => (startup: string) =>
  h.m['ds.test']({ source: { ...source, id: 'ro', readOnly: true, session: { startup } }, secrets: { password: PW } }).then(
    () => '',
    (e) => e.message as string
  )
for (const [src, good, bad] of [
  [
    { kind: 'sqlserver', ...at('mssql', 1433), user: 'sa', ssl: { mode: 'require' } },
    ['set nocount on', 'use tempdb', 'set transaction isolation level read uncommitted', 'set deadlock_priority low'],
    [
      'set nocount on\ndelete from tempdb..odbt_ro',
      'SET NOCOUNT ON DELETE FROM tempdb..odbt_ro',
      'use tempdb delete from odbt_ro',
      "set nocount on exec('delete from tempdb..odbt_ro')",
      'set nocount on --\ndrop table tempdb..odbt_ro',
      'set nocount on /* */ delete from tempdb..odbt_ro',
      'set transaction isolation level read committed delete from tempdb..odbt_ro'
    ]
  ],
  [
    { kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } },
    ['set sql_safe_updates = 1', 'set names utf8mb4', "set session time_zone = '+00:00'"],
    [
      'set session transaction read write',
      'set session transaction read  write',
      'set session transaction read/**/write',
      'set transaction_read_only = 0',
      'set global max_connections = 151',
      'set @@global.max_connections = 151',
      "set password = 'x'",
      'set role none'
    ]
  ],
  [
    { kind: 'postgres', ...at('postgres', 5432), user: 'postgres' },
    ['set search_path to a, "b c"'],
    [
      'set default_transaction_read_only = off',
      'set session characteristics as transaction read  write',
      'set U&"default_transaction_read\\005Fonly" = off',
      'set role postgres',
      'set session authorization postgres'
    ]
  ],
  [
    { kind: 'sqlite', file: ro },
    ['pragma cache_size = -4000'],
    [
      'pragma writable_schema = on',
      'pragma trusted_schema = on',
      'pragma journal_mode = wal',
      'pragma user_version = 5',
      'pragma query_only = 0'
    ]
  ]
] as [Parameters<typeof connect>[0], string[], string[]][])
  test(`${src.kind}: what a read-only source runs first only sets things of its session`, async () => {
    const h = await connect(src),
      first = readOnlyFirst(h, { ...src, name: 'ro' } as DataSource)
    try {
      if (src.kind === 'sqlserver')
        ok(
          await h.run(
            "if object_id('tempdb..odbt_ro') is not null drop table tempdb..odbt_ro; create table tempdb..odbt_ro(i int); insert into tempdb..odbt_ro values (1)"
          )
        )
      for (const sql of good) assert.equal(await first(sql), '', sql)
      for (const sql of bad) assert.match(await first(sql), no, sql)
      if (src.kind === 'sqlserver') {
        assert.deepEqual(await h.rows('select i from tempdb..odbt_ro'), [[1]])
        ok(await h.run('drop table tempdb..odbt_ro'))
      }
    } finally {
      await h.service.stop()
    }
  })
test('one session for everything, or one for each console', async () => {
  const pg = { kind: 'postgres', ...at('postgres', 5432), user: 'postgres' } as const,
    h = await connect(pg),
    ref: ObjRef = { schema: 'odbt_s', name: 't', kind: 'table' },
    pid = async (session: string) => {
      const s = ok(await h.run('select pg_backend_pid()', { session }))
      return (await h.m['result.page']({ id: s.statements[0]!.result!.id, offset: 0, limit: 1 })).rows[0]![0]
    },
    grid = async () => (await h.m['data.page']({ ds: h.ds, ref, offset: 0, limit: 10 })).rows,
    state = () => h.m['session.state']({ ds: h.ds, session: 'b' }),
    edit = (n: unknown) => h.m['data.changes']({ ds: h.ds, ref, changes: [{ type: 'update', key: { i: 1 }, values: { n: n as string } }] })
  try {
    ok(
      await h.run(
        'drop schema if exists odbt_s cascade; create schema odbt_s; create table odbt_s.t(i int primary key, n text not null); insert into odbt_s.t values (1, $$a$$)'
      )
    )
    assert.notEqual(await pid('a'), await pid('b'))
    const source = (await h.m.hello()).sources[0]!
    await h.m['ds.save']({
      source: { ...source, session: { shared: true, startup: "set application_name = 'mine'; set search_path to odbt_s" } }
    })
    assert.equal(await pid('a'), await pid('b'))
    assert.deepEqual(await h.rows('select n from t'), [['a']], 'what runs first has run')
    // Numbers of a serial column are given by the table too.
    ok(await h.run("create table odbt_s.n(i serial, t text); insert into odbt_s.n(t) values ('x')"))
    const e = await h.wait(
      await h.m['export.start']({
        ds: h.ds,
        name: 'n.sql',
        from: { type: 'table', ref: { schema: 'odbt_s', name: 'n', kind: 'table' } },
        options: { format: 'sql-rows', skipAuto: true, ref: { schema: 'odbt_s', name: 'n', kind: 'table' } }
      })
    )
    const { data } = await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 9999 })
    assert.match(Buffer.from(data, 'base64').toString(), /INSERT INTO "odbt_s"\."n" \("t"\) VALUES \('x'\)/)
    // An edit in the grid goes into the open transaction. One that fails takes only itself back.
    await h.m['tx.mode']({ ds: h.ds, session: 'a', mode: 'manual' })
    ok(await h.run("update odbt_s.t set n = 'b'", { session: 'a' }))
    assert.deepEqual(await grid(), [[1, 'b']])
    await edit('c')
    await assert.rejects(edit(null), /Nothing was saved/)
    assert.deepEqual(await grid(), [[1, 'c']])
    assert.deepEqual([(await state()).inTx, (await state()).mode], [true, 'manual'])
    // Only a change of the connection itself asks for the transaction.
    const now = (await h.m.hello()).sources[0]!
    await h.m['ds.save']({ source: { ...now, name: 'other name', folder: ' G ' } })
    assert.equal((await h.m.hello()).sources[0]!.folder, 'G')
    assert.equal((await state()).inTx, true)
    await assert.rejects(h.m['ds.save']({ source: { ...now, port: 1 } }), (e: any) => e.code === 'IN_TX')
    await h.m['tx.finish']({ ds: h.ds, session: 'b', how: 'rollback' })
    assert.deepEqual(await grid(), [[1, 'a']])
    const first = readOnlyFirst(h, now)
    assert.equal(await first("set statement_timeout = '5s'; set session work_mem to 4096; set time zone 'UTC'"), '')
    assert.match(await first('delete from odbt_s.t'), no)
  } finally {
    await h.run('rollback').catch(() => {})
    await h.m['ds.disconnect']({ id: h.ds, force: true })
    await h.run('drop schema if exists odbt_s cascade')
    await h.service.stop()
  }
})
for (const src of [
  { kind: 'postgres', user: 'postgres', ...at('postgres', 5432) },
  { kind: 'cockroachdb', user: 'root', database: 'defaultdb', ...at('cockroach', 26257) },
  { kind: 'mysql', user: 'root', database: 'mysql', ...at('mysql', 3306) },
  { kind: 'sqlserver', user: 'sa', database: 'tempdb', ssl: { mode: 'require' }, ...at('mssql', 1433) },
  { kind: 'oracle', user: 'system', database: 'FREEPDB1', ...at('oracle', 1521) }
] as const)
  test(`${src.kind}: a value that is too long for its column is refused, and not cut`, async () => {
    const h = await connect(src as Partial<DataSource> & { kind: DataSource['kind'] }),
      name = src.kind === 'oracle' ? 'ZZ_LONG' : 'zz_long',
      up = (s: string) => (src.kind === 'oracle' ? s.toUpperCase() : s),
      schema = { postgres: 'public', cockroachdb: 'public', mysql: 'mysql', sqlserver: 'dbo', oracle: 'SYSTEM' }[src.kind],
      ref: ObjRef = { schema, name, kind: 'table' },
      drop = () => h.run(`drop table ${name}`, { keepGoing: true }),
      bits: Record<string, string> = /^(postgres|cockroachdb)$/.test(src.kind) ? { b: 'bit(3)', o: 'bit(1)' } : {},
      types: Record<string, string> = { v: 'varchar(5)', c: 'char(3)', ...bits }
    try {
      await drop()
      ok(
        await h.run(
          `create table ${name}(id int primary key, ${Object.entries(types)
            .map(([n, t]) => `${n} ${t}`)
            .join(', ')})`
        )
      )
      const save = (change: object) => h.m['data.changes']({ ds: h.ds, ref, changes: [change as never] })
      await save({
        type: 'insert',
        values: { [up('id')]: 1, [up('v')]: '12345', [up('c')]: 'ab', ...(types['b'] ? { b: '101', o: '1' } : {}) }
      })
      for (const [n, v] of [
        ['v', '123456'],
        ['c', 'abcd'],
        ...(types['b']
          ? [
              ['b', '10111'],
              ['o', '10']
            ]
          : [])
      ] as [string, string][]) {
        await assert.rejects(save({ type: 'insert', values: { [up('id')]: 2, [up(n)]: v } }), /Nothing was saved/, `${n}, inserted`)
        await assert.rejects(save({ type: 'update', key: { [up('id')]: 1 }, values: { [up(n)]: v } }), /Nothing was saved/, `${n}, updated`)
      }
      const l = await h.rows(`select v, c from ${name}`)
      assert.deepEqual(
        l.map((r) => r.map((x) => String(x).trim())),
        [['12345', 'ab']]
      )
      // One bit is a digit, which nobody can choose as yes or no.
      if (types['o']) {
        const r = (await h.run(`select o from ${name}`)).statements[0]!.result!
        assert.deepEqual([r.columns[0]!.kind, (await h.m['result.page']({ id: r.id, offset: 0, limit: 5 })).rows], ['text', [['1']]])
        for (const o of ['0', null]) {
          await save({ type: 'update', key: { id: 1 }, values: { o } })
          assert.deepEqual(await h.rows(`select o from ${name}`), [[o]])
        }
      }
      // Nor when the column gets shorter than what is in it.
      if (src.kind === 'postgres') {
        const t = (await h.m['tree.table']({ ds: h.ds, ref }))!,
          to = (type: string) => ({ ...t, columns: t.columns.map((x) => ({ ...x, was: x.name, ...(x.name === 'v' ? { type } : {}) })) })
        for (const type of ['character varying(2)', 'varchar( 2 )', 'varchar (2)']) {
          const s = await h.run(alterTable('postgres', t, to(type)).join(';\n'))
          assert.match(s.statements[0]!.error!, /too long/, type)
        }
        assert.deepEqual(await h.rows(`select v from ${name}`), [['12345']])
      }
    } finally {
      await drop().catch(() => {})
      await h.service.stop()
    }
  })
