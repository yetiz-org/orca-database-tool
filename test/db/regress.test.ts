// Cases an independent check found wrong once.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseDelimited, parseJsonRows } from '../../src/shared/formats.ts'
import { diffSchemas, diffScript } from '../../src/shared/diff.ts'
import { grant } from '../../src/shared/admin.ts'
import { alterTable, createTable } from '../../src/shared/sqlgen.ts'
import type { DataSource, DbKind, ObjRef } from '../../src/shared/types.ts'
import { start } from '../host.ts'
import { at, connect, ok } from './env.ts'

type Src = Partial<DataSource> & { kind: DbKind }
const pg: Src = { kind: 'postgres', ...at('postgres', 5432), user: 'postgres' },
  my: Src = { kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } },
  maria: Src = { ...my, kind: 'mariadb', ...at('mariadb', 3306) }
const ms: Src = { kind: 'sqlserver', ...at('mssql', 1433), user: 'sa', ssl: { mode: 'require' } },
  ora: Src = { kind: 'oracle', ...at('oracle', 1521), user: 'system', database: 'FREEPDB1' },
  mongo: Src = { kind: 'mongodb', ...at('mongo', 27017), user: 'root' },
  ch: Src = { kind: 'clickhouse', ...at('clickhouse', 8123), user: 'default' },
  crdb: Src = { kind: 'cockroachdb', ...at('cockroach', 26257), user: 'root' }
const soon = async <T>(p: Promise<T>, ms = 5000): Promise<T> => {
  let t: NodeJS.Timeout
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, no) => {
        t = setTimeout(() => no(new Error(`still waiting after ${ms} ms`)), ms)
      })
    ])
  } finally {
    clearTimeout(t!)
  }
}
type H = Awaited<ReturnType<typeof connect>>
const begin = (h: H, sql: string, session = 's') => h.m['exec.start']({ ds: h.ds, session, maxRows: 10, statements: [{ text: sql }] })
const nap = (n: number) => new Promise((r) => setTimeout(r, n))
async function text(h: H, ref: ObjRef, format: 'csv' | 'json' | 'ndjson'): Promise<string> {
  const s = await h.wait(await h.m['export.start']({ ds: h.ds, name: 'x', from: { type: 'table', ref }, options: { format } }))
  assert.equal(s.error, undefined)
  return Buffer.from((await h.m['file.read']({ id: (s.value as any).file, offset: 0, length: 600000 })).data, 'base64').toString()
}
async function load(h: H, ref: ObjRef, p: ReturnType<typeof parseJsonRows>, json: string[] = []): Promise<void> {
  const o = await h.m['import.open']({ ds: h.ds, ref, columns: p.header })
  await h.m['import.rows']({ id: o.id, rows: p.rows.map((r, i) => r.map((v, k) => (json.includes(p.header[k]!) ? p.raw![i]![k]! : v))) })
  await h.m['import.close']({ id: o.id, commit: true })
}

test('counting rows cannot write', async () => {
  const h = await connect(ms),
    ro = await connect({ ...ms, readOnly: true }),
    ref: ObjRef = { schema: 'dbo', name: 'rg_count', kind: 'table' }
  try {
    ok(await h.run('drop table if exists dbo.rg_count; create table dbo.rg_count(id int); insert into dbo.rg_count values (1),(2)'))
    for (const x of [h, ro])
      for (const where of ['1=1; delete from dbo.rg_count', '1=1 delete from dbo.rg_count', '1=1 -- x'])
        await assert.rejects(x.m['data.count']({ ds: x.ds, ref, where }))
    await assert.rejects(
      h.m['data.page']({ ds: h.ds, ref, offset: 0, limit: 5, where: "'a' = 'a", orderBy: "'; delete from dbo.rg_count --" }),
      /Unclosed/
    )
    assert.equal(await ro.m['data.count']({ ds: ro.ds, ref, where: 'id > 1' }), 1)
    assert.deepEqual(await h.rows('select count(*) from dbo.rg_count'), [[2]])
    ok(await h.run('drop table dbo.rg_count'))
  } finally {
    await h.service.stop()
    await ro.service.stop()
  }
})
for (const [name, src] of [
  ['PostgreSQL', pg],
  ['CockroachDB', crdb]
] as const)
  test(`${name}: an error at the commit is reported`, async () => {
    const h = await connect(src, name === 'CockroachDB' ? '' : undefined)
    try {
      const s = name === 'CockroachDB' ? 'defaultdb.public' : 'public'
      ok(
        await h.run(
          `drop table if exists ${s}.rg_c; drop table if exists ${s}.rg_p; create table ${s}.rg_p(id int primary key); create table ${s}.rg_c(id int primary key, p int${name === 'CockroachDB' ? '' : ` references ${s}.rg_p(id) deferrable initially deferred`})`
        )
      )
      if (name === 'CockroachDB') ok(await h.run(`insert into ${s}.rg_c values (1, 99)`))
      const r = await soon(
        h.run(
          name === 'CockroachDB'
            ? `alter table ${s}.rg_c add foreign key (p) references ${s}.rg_p(id)`
            : `insert into ${s}.rg_c values (1, 99)`
        ),
        20000
      )
      assert.match(r.statements[0]!.error ?? '', /foreign key/)
      ok(await soon(h.run('select 1')))
      ok(await h.run(`drop table ${s}.rg_c; drop table ${s}.rg_p`))
    } finally {
      await h.service.stop()
    }
  })
for (const [name, src, id, sleep, kill] of [
  ['PostgreSQL', pg, 'select pg_backend_pid()', 'select pg_sleep(20)', (n: unknown) => `select pg_terminate_backend(${n})`],
  ['MySQL', my, 'select connection_id()', 'select sleep(20)', (n: unknown) => `kill ${n}`],
  ['MariaDB', maria, 'select connection_id()', 'select sleep(20)', (n: unknown) => `kill ${n}`],
  ['SQL Server', ms, 'select @@spid', "waitfor delay '00:00:20'", (n: unknown) => `kill ${n}`]
] as const)
  test(`${name}: a query whose connection is lost ends, and the next one works`, async () => {
    const h = await connect(src)
    try {
      const pid = (await h.rows(id))[0]![0],
        job = await begin(h, sleep)
      await nap(400)
      await h.run(kill(pid), { session: 'k' })
      const s = await soon(h.wait(job))
      assert.ok(s.statements[0]!.error ?? s.error)
      ok(await soon(h.run('select 1')))
      const again = await begin(h, sleep)
      await nap(300)
      await h.m['ds.disconnect']({ id: h.ds })
      assert.ok((await soon(h.wait(again))).error)
      ok(await soon(h.run('select 1')))
    } finally {
      await h.service.stop()
    }
  })
test('stopping ends queries on the server, and a queued job does not stop the running one', async () => {
  const h = await connect(pg),
    eye = await connect(pg)
  try {
    const a = await begin(h, 'select pg_sleep(1.5)'),
      b = await begin(h, 'select 2')
    await nap(200)
    await h.m['job.cancel']({ id: b })
    assert.equal((await soon(h.wait(a))).statements[0]!.error, undefined)
    assert.equal((await soon(h.wait(b))).error, 'Cancelled')
    await begin(h, 'select pg_sleep(31.5)')
    await nap(300)
    const live = () =>
      eye.rows(
        "select count(*) from pg_stat_activity where state = 'active' and query like 'select pg_sleep(31.5%' and pid <> pg_backend_pid()"
      )
    assert.deepEqual(await live(), [[1]])
    await soon(h.service.stop(), 6000)
    await nap(300)
    assert.deepEqual(await live(), [[0]])
  } finally {
    await eye.service.stop()
  }
})
test('Oracle keeps nanoseconds and time zones', async () => {
  const h = await connect(ora),
    A: ObjRef = { schema: 'SYSTEM', name: 'RG_T', kind: 'table' },
    B: ObjRef = { ...A, name: 'RG_T2' }
  try {
    await h.run('drop table SYSTEM.RG_T')
    await h.run('drop table SYSTEM.RG_T2')
    ok(
      await h.run(
        "create table SYSTEM.RG_T(ID number(9) primary key, A timestamp(9), B timestamp(9) with time zone, C timestamp(6) with local time zone); insert into SYSTEM.RG_T values (1, timestamp '2024-02-29 23:59:59.123456789', timestamp '2024-02-29 23:59:59.123456789 +09:00', timestamp '2024-02-29 23:59:59.123456 +09:00'); insert into SYSTEM.RG_T values (2, timestamp '1969-12-31 23:59:59', timestamp '2024-02-29 23:59:59 -03:30', null)"
      )
    )
    const p = await h.m['data.page']({ ds: h.ds, ref: A, offset: 0, limit: 5 })
    assert.deepEqual(
      p.rows.map((r) => r.slice(1, 3)),
      [
        ['2024-02-29 23:59:59.123456789', '2024-02-29 23:59:59.123456789 +09:00'],
        ['1969-12-31 23:59:59', '2024-02-29 23:59:59 -03:30']
      ]
    )
    await h.m['data.changes']({
      ds: h.ds,
      ref: A,
      changes: [{ type: 'insert', values: Object.fromEntries(p.columns.map((c, i) => [c.name, i ? p.rows[0]![i]! : 3])) }]
    })
    const s = await h.wait(await h.m['copy.start']({ from: { ds: h.ds, ref: A }, to: { ds: h.ds, ref: B }, create: true }))
    assert.equal(s.error, undefined)
    const see = (t: string) => h.rows(`select ID, to_char(A), to_char(B), to_char(sys_extract_utc(C)) from SYSTEM.${t} order by ID`),
      a = await see('RG_T')
    assert.deepEqual(a[0], [1, '2024-02-29 23:59:59.123456789', '2024-02-29 23:59:59.123456789 +09:00', '2024-02-29 14:59:59.123456'])
    assert.deepEqual(a[2]!.slice(1), a[0]!.slice(1))
    assert.deepEqual(await see('RG_T2'), a)
    const d = await h.wait(
        await h.m['export.start']({
          ds: h.ds,
          name: 'x',
          from: { type: 'dump', schema: 'SYSTEM', tables: ['RG_T'], ddl: false, data: true, empty: false },
          options: { format: 'sql-insert' }
        })
      ),
      sql = Buffer.from((await h.m['file.read']({ id: (d.value as any).file, offset: 0, length: 600000 })).data, 'base64').toString()
    assert.match(sql, /TIMESTAMP '2024-02-29 23:59:59\.123456789 \+09:00'/)
    assert.match(sql, /TIMESTAMP '2024-02-29 23:59:59 -03:30'/)
    // Another database: the moment stays the same, in a type that has a zone or in UTC.
    const { source } = await h.m['ds.save']({
        source: { ...(pg as DataSource), id: 'pg', name: 'pg' },
        secrets: { password: 'Odbt_Pass_123' }
      }),
      other = await connect(pg)
    await other.run('drop table if exists public.rg_ora')
    const c = await h.wait(
      await h.m['copy.start']({
        from: { ds: h.ds, ref: A },
        to: { ds: source.id, ref: { schema: 'public', name: 'rg_ora', kind: 'table' } },
        create: true
      })
    )
    assert.equal(c.error, undefined)
    assert.deepEqual(await other.rows(`select ("B" at time zone 'UTC')::text from public.rg_ora where "ID" = 1`), [
      ['2024-02-29 14:59:59.123457']
    ])
    await other.run('drop table public.rg_ora')
    await other.service.stop()
    ok(await h.run('drop table SYSTEM.RG_T; drop table SYSTEM.RG_T2'))
  } finally {
    await h.service.stop()
  }
})
test('statements with passwords stay out of the history, secret options out of plain storage', async () => {
  const h = await connect(pg),
    w = 'hunter2'
  const say: [Src['kind'], string][] = [
    ['redis', `AUTH user ${w}`],
    ['redis', `ACL SETUSER x on >${w}`],
    ['redis', `CONFIG SET requirepass ${w}`],
    ['mongodb', `db.createUser({ user: "u", pwd: "${w}" })`],
    ['mysql', `ALTER USER x IDENTIFIED WITH caching_sha2_password BY '${w}'`],
    ['postgres', `CREATE ROLE x PASSWORD '${w}'`],
    ['postgres', `select dblink('postgres://u:${w}@h/db', 'x')`],
    ['clickhouse', `select * from mysql('h:1', 'd', 't', 'u', '${w}')`]
  ]
  for (const [kind, sql] of say) {
    ;(h.service as any).raw = [{ id: 'x', name: 'x', kind }]
    ;(h.service as any).remember({ at: 1, ds: 'x', dsName: 'x', sql, ms: 1, ok: true })
  }
  ;(h.service as any).remember({ at: 1, ds: 'x', dsName: 'x', sql: 'select passenger from flights', ms: 1, ok: true })
  const kept = JSON.stringify(await h.m['history.list']())
  assert.ok(!kept.includes(w))
  assert.ok(kept.includes('passenger'))
  await h.service.stop()
  const f = await start(),
    src = { ...(pg as DataSource), id: 'a', name: 'a' }
  await f.m['ds.save']({ source: { ...src, options: { sslpassword: w, application_name: 'x' } }, secrets: { password: 'Odbt_Pass_123' } })
  assert.ok(!JSON.stringify([...f.host.data]).includes(w))
  const saved = (await f.m.hello()).sources[0]!
  assert.equal(saved.options!['application_name'], 'x')
  await f.m['ds.save']({ source: { ...saved, name: 'b' } })
  assert.match(f.host.secretData.get('a.options')!, /hunter2/, 'saving again keeps it')
  assert.ok((await f.m['tree.schemas']({ ds: 'a' })).length)
  await f.m['ds.save']({ source: { ...saved, options: {} } })
  assert.equal(f.host.secretData.has('a.options'), false)
  for (const url of [`jdbc:x://u:${w}@h/db`, `jdbc:x:h;user=u;pass=${w}`, `jdbc:x://h/?token=${w}`, `jdbc:oracle:thin:u/${w}@h:1521/s`])
    await assert.rejects(f.m['ds.save']({ source: { id: 'j', name: 'j', kind: 'jdbc', jdbc: { url } } }), /password field/, url)
  for (const url of [
    'jdbc:h2:tcp://localhost/~/test',
    'jdbc:db2://localhost:50000/SAMPLE',
    'jdbc:snowflake://a.snowflakecomputing.com/?warehouse=w&db=d'
  ])
    await f.m['ds.save']({ source: { id: 'j', name: 'j', kind: 'jdbc', jdbc: { url } } })
  await f.service.stop()
})
test('JSON, one-column CSV and bits survive export and import', async () => {
  const h = await connect(my),
    p = await connect(pg),
    T: ObjRef = { schema: 'app', name: 'rg_j', kind: 'table' },
    P: ObjRef = { schema: 'public', name: 'rg_j', kind: 'table' }
  try {
    ok(
      await h.run(
        `drop table if exists app.rg_j; create table app.rg_j(id int primary key, j json, b bit(12)); insert into app.rg_j values (1, '{"n": 12345678901234567890, "s": "a,\\\\"b"}', b'101010101010'), (2, '"s"', null), (3, null, b'0')`
      )
    )
    const before = await h.rows('select id, j, b + 0 from app.rg_j order by id')
    for (const f of ['json', 'ndjson', 'csv'] as const) {
      const t = await text(h, T, f)
      ok(await h.run('delete from app.rg_j'))
      await load(h, T, f === 'csv' ? parseDelimited(t) : parseJsonRows(t), f === 'csv' ? [] : ['j'])
      assert.deepEqual(await h.rows('select id, j, b + 0 from app.rg_j order by id'), before, f)
    }
    ok(
      await p.run(
        `drop table if exists public.rg_j; create table public.rg_j(v text, j jsonb); insert into public.rg_j values ('a', '"s"'), (null, '[1.10, 12345678901234567890]'), ('', 'true')`
      )
    )
    const b2 = await p.rows('select v, j::text from public.rg_j order by j::text'),
      t = await text(p, P, 'json')
    ok(await p.run('delete from public.rg_j'))
    await load(p, P, parseJsonRows(t), ['j'])
    assert.deepEqual(await p.rows('select v, j::text from public.rg_j order by j::text'), b2)
    ok(await p.run('alter table public.rg_j drop column j'))
    const c = await text(p, P, 'csv')
    ok(await p.run('delete from public.rg_j'))
    await load(p, P, parseDelimited(c))
    assert.deepEqual(await p.rows('select count(*), count(v) from public.rg_j'), [[3, 2]])
    const o = await p.m['import.open']({ ds: p.ds, ref: P, columns: ['v'] })
    for (const n of [2, 130, 7]) await p.m['import.rows']({ id: o.id, rows: Array.from({ length: n }, () => ['x']) })
    assert.equal(await p.m['import.close']({ id: o.id, commit: true }), 139)
    ok(await p.run('drop table public.rg_j'))
    ok(await h.run('drop table app.rg_j'))
  } finally {
    await h.service.stop()
    await p.service.stop()
  }
})
const cascade = (s: string, on: string, n: string) => `constraint ${n} foreign key (p) references ${s}.rg_p(id)${on}`
for (const [name, src, mk, a, b] of [
  [
    'PostgreSQL',
    pg,
    (s: string) => [`drop schema if exists ${s} cascade`, `create schema ${s}`],
    (s: string) => [
      `create table ${s}.rg_p(id int primary key)`,
      `create table ${s}.rg_c(id int primary key, p int, constraint ck check (id > 0), ${cascade(s, ' on delete cascade', 'fk')})`,
      `create index ix on ${s}.rg_c(p) where p > 5`,
      `comment on table ${s}.rg_c is 'new'`
    ],
    (s: string) => [
      `create table ${s}.rg_p(id int primary key)`,
      `create table ${s}.rg_c(id int primary key, p int, constraint ck check (id > 1), ${cascade(s, '', 'fk')})`,
      `create index ix on ${s}.rg_c(p) where p > 6`
    ]
  ],
  ...(
    [
      ['MySQL', my],
      ['MariaDB', maria]
    ] as const
  ).map(
    ([n, x]) =>
      [
        n,
        x,
        (s: string) => [`drop database if exists ${s}`, `create database ${s}`],
        (s: string) => [
          `create table ${s}.rg_p(id int primary key)`,
          `create table ${s}.rg_c(id int primary key, p int, constraint ck check (id > 0), ${cascade(s, ' on delete cascade', 'fk')}) comment='new'`
        ],
        (s: string) => [
          `create table ${s}.rg_p(id int primary key)`,
          `create table ${s}.rg_c(id int primary key, p int, constraint ck check (id > 1), ${cascade(s, '', 'fk')})`
        ]
      ] as const
  ),
  [
    'SQL Server',
    ms,
    (s: string) => [`drop table if exists ${s}.rg_c`, `drop table if exists ${s}.rg_p`, `drop schema if exists ${s}`, `create schema ${s}`],
    (s: string) => [
      `create table ${s}.rg_p(id int primary key)`,
      `create table ${s}.rg_c(id int primary key, p int, constraint ck check (id > 0), ${cascade(s, ' on delete cascade', 'fk')})`
    ],
    (s: string) => [
      `create table ${s}.rg_p(id int primary key)`,
      `create table ${s}.rg_c(id int primary key, p int, constraint ck check (id > 1), ${cascade(s, '', 'fk')})`
    ]
  ]
] as [string, Src, (s: string) => string[], (s: string) => string[], (s: string) => string[]][])
  test(`${name}: compare sees foreign key actions, checks, index conditions and comments`, async () => {
    const h = await connect(src),
      one = async (l: string[]) => {
        for (const x of l) ok(await h.run(x))
      }
    try {
      await one([...mk('rg_a'), ...mk('rg_b'), ...a('rg_a'), ...b('rg_b')])
      const diff = async () =>
        diffSchemas(
          src.kind,
          await h.m['tree.model']({ ds: h.ds, schema: 'rg_a' }),
          await h.m['tree.model']({ ds: h.ds, schema: 'rg_b' }),
          'rg_b'
        )
      const d = (await diff()).find((x) => x.name === 'rg_c')!
      assert.equal(d.error, undefined)
      assert.equal(d.status, 'changed')
      assert.deepEqual(
        d.notes,
        ['~ foreign keys', '~ checks', ...(name === 'SQL Server' ? [] : ['~ comment'])]
          .concat(name === 'PostgreSQL' ? ['~ indexes'] : [])
          .sort(
            (x, y) =>
              ['~ indexes', '~ foreign keys', '~ checks', '~ comment'].indexOf(x) -
              ['~ indexes', '~ foreign keys', '~ checks', '~ comment'].indexOf(y)
          )
      )
      await one(diffScript(await diff()))
      assert.deepEqual(
        (await diff()).map((x) => [x.name, x.status, x.notes]),
        [
          ['rg_c', 'same', []],
          ['rg_p', 'same', []]
        ]
      )
      await one([...mk('rg_b')])
      await one(diffScript(await diff()))
      assert.deepEqual(
        (await diff()).map((x) => [x.status, x.notes]),
        [
          ['same', []],
          ['same', []]
        ],
        'from nothing'
      )
      await one([...mk('rg_a').slice(0, -1), ...mk('rg_b').slice(0, -1)])
    } finally {
      await h.service.stop()
    }
  })
test('MongoDB: the right _id, saved counts, read-only', async () => {
  const h = await connect(mongo),
    ro = await connect({ ...mongo, readOnly: true }),
    ref: ObjRef = { schema: 'rg', name: 'c', kind: 'collection' },
    A = '65e0000000000000000000aa',
    B = '65e0000000000000000000bb'
  const change = (key: string, v?: string) =>
      h.m['data.changes']({
        ds: h.ds,
        ref,
        changes: [v === undefined ? { type: 'delete', key: { _id: key } } : { type: 'update', key: { _id: key }, values: { s: v } }]
      }),
    all = () => h.rows('db.c.find({}).sort({ s: 1 })', 'rg')
  try {
    await h.run('db.dropDatabase()', { schema: 'rg' })
    ok(await h.run(`db.c.insertMany([{ _id: ObjectId("${A}"), s: "obj" }, { _id: "${B}", s: "str" }])`, { schema: 'rg' }))
    await change(B, 'changed')
    assert.equal(await h.m['data.cell']({ ds: h.ds, ref, key: { _id: B }, column: 's' }), 'changed')
    assert.equal(await h.m['data.cell']({ ds: h.ds, ref, key: { _id: A }, column: 's' }), 'obj')
    ok(await h.run(`db.c.insertOne({ _id: "${A}", s: "twin" })`, { schema: 'rg' }))
    await assert.rejects(change(A), /different types/)
    assert.equal((await all()).length, 3)
    const add = (ids: number[]) =>
      h.m['data.changes']({ ds: h.ds, ref, changes: ids.map((n) => ({ type: 'insert' as const, values: { _id: n } })) })
    await assert.rejects(add([7, 7]), /E11000[\s\S]*first 1 change/)
    await assert.rejects(add([7]), /Nothing was saved/)
    await assert.rejects(
      h.m['data.changes']({
        ds: h.ds,
        ref,
        changes: [
          { type: 'update', key: { _id: 7 }, values: { s: 'x' } },
          { type: 'delete', key: { _id: 99 } }
        ]
      }),
      /matched no document[\s\S]*first 1 change/
    )
    for (const q of ['db.c.aggregate([{"\\u0024out":"c2"}])', 'db.c.aggregate([{ $match: {} }, { "\\x24merge": { into: "c2" } }])'])
      await assert.rejects(ro.run(q, { schema: 'rg' }), /read-only/, q)
    assert.deepEqual(
      (await h.m['tree.objects']({ ds: h.ds, schema: 'rg' })).map((x) => x.name),
      ['c']
    )
    await h.run('db.dropDatabase()', { schema: 'rg' })
  } finally {
    await h.service.stop()
    await ro.service.stop()
  }
})
test('SQLite: a long query holds up nobody, and a stopped write leaves nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'odbt-rg-')),
    h = await start(),
    slow = '(with recursive r(i) as (select 1 union all select i + 1 from r where i < 6000000) select count(*) from r)'
  const go = (sql: string) => h.m['exec.start']({ ds: 'l', session: 's', maxRows: 10, statements: [{ text: sql }] }),
    done = async (sql: string) => {
      const s = await soon(h.wait(await go(sql)), 15000),
        r = s.statements[0]!
      assert.equal(r.error ?? s.error, undefined, sql)
      return r.result ? (await h.m['result.page']({ id: r.result.id, offset: 0, limit: 9 })).rows : []
    }
  try {
    await h.m['ds.save']({ source: { id: 'l', name: 'l', kind: 'sqlite', file: join(dir, 'a.db'), options: { create: 'true' } } })
    await done('create table d(id integer primary key, x)')
    await done("insert into d values (1, 7), (2, '007'), (3, 9007199254740993), (4, '1.50'), (5, 1.5)")
    const d = await h.wait(
      await h.m['copy.start']({
        from: { ds: 'l', ref: { schema: 'main', name: 'd', kind: 'table' } },
        to: { ds: 'l', ref: { schema: 'main', name: 'd2', kind: 'table' } },
        create: true
      })
    )
    assert.equal(d.error, undefined)
    assert.deepEqual(await done('select x, typeof(x) from d2 order by id'), await done('select x, typeof(x) from d order by id'))
    await done('create table t(a)')
    await done('insert into t values (1)')
    const t0 = Date.now(),
      job = await go(`update t set a = ${slow}`)
    await nap(100)
    assert.ok(Date.now() - t0 < 600, 'the worker stays free')
    await h.m['job.cancel']({ id: job })
    const s = await soon(h.wait(job), 1500)
    // It was ended from outside, so only looking tells whether that was just after its end.
    assert.match(s.statements[0]?.error ?? '', /^Cancelled\nIt is not known whether this was saved\./)
    assert.deepEqual(await done('select a from t'), [[1]])
    await nap(4000)
    assert.deepEqual(await done('select a from t'), [[1]])
    await done('update t set a = 2')
    assert.deepEqual(await done('select a from t'), [[2]])
  } finally {
    await h.service.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Written out, dropped and made again, an index must be the same to the server. The last statement changes one condition or order, which a comparison must see. */
for (const [name, src, ref, make, change, seen] of [
  [
    'SQL Server',
    ms,
    { schema: 'dbo', name: 'rg_ix' },
    [
      'create table dbo.rg_ix(id int not null primary key, a nvarchar(9), b int, c int, u int, constraint uq unique (u))',
      'create index i_desc on dbo.rg_ix(a desc, b)',
      'create index i_inc on dbo.rg_ix(a) include (b, c)',
      "create unique index i_flt on dbo.rg_ix(b) where b > 0 and a = N'x)y'",
      'create nonclustered columnstore index i_col on dbo.rg_ix(b, c)',
      'create index i_plain on dbo.rg_ix(c, b)'
    ],
    ['drop index i_flt on dbo.rg_ix', 'create unique index i_flt on dbo.rg_ix(b) where b > 5'],
    "select i.name, i.type_desc, i.is_unique, i.is_unique_constraint, i.filter_definition, c.name, ic.key_ordinal, ic.is_descending_key, ic.is_included_column from sys.indexes i join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id join sys.columns c on c.object_id = i.object_id and c.column_id = ic.column_id where i.object_id = object_id('dbo.rg_ix') and i.is_primary_key = 0 order by 1, 7, 6"
  ],
  [
    'SQL Server, clustered',
    ms,
    { schema: 'dbo', name: 'rg_iy' },
    ['create table dbo.rg_iy(id int not null, a int)', 'create clustered index i_cl on dbo.rg_iy(a desc)'],
    ['drop index i_cl on dbo.rg_iy', 'create clustered index i_cl on dbo.rg_iy(a)'],
    "select name, type_desc from sys.indexes where object_id = object_id('dbo.rg_iy')"
  ],
  [
    'SQL Server, columnstore',
    ms,
    { schema: 'dbo', name: 'rg_iz' },
    ['create table dbo.rg_iz(id int not null, a int)', 'create clustered columnstore index i_cc on dbo.rg_iz'],
    ['drop index i_cc on dbo.rg_iz', 'create clustered index i_cc on dbo.rg_iz(a)'],
    "select name, type_desc from sys.indexes where object_id = object_id('dbo.rg_iz')"
  ],
  [
    'Oracle',
    ora,
    { schema: 'SYSTEM', name: 'RG_IX' },
    [
      'create table SYSTEM.RG_IX(ID number primary key, A varchar2(9), B number, C number)',
      'create unique index SYSTEM.RG_FN on SYSTEM.RG_IX(upper(A), nvl(B, 0) desc)',
      'create index SYSTEM.RG_DESC on SYSTEM.RG_IX(A, B desc)',
      'create bitmap index SYSTEM.RG_BIT on SYSTEM.RG_IX(C)',
      'create index SYSTEM.RG_PLAIN on SYSTEM.RG_IX(C, B)'
    ],
    ['drop index SYSTEM.RG_FN', 'create unique index SYSTEM.RG_FN on SYSTEM.RG_IX(lower(A), nvl(B, 0) desc)'],
    "select i.index_name, i.index_type, i.uniqueness, c.column_position, c.descend, case when c.column_name like 'SYS\\_%' escape '\\' then 'made' else c.column_name end from all_indexes i join all_ind_columns c on c.index_owner = i.owner and c.index_name = i.index_name where i.table_name = 'RG_IX' and i.index_name like 'RG%' order by 1, 4"
  ],
  [
    'MySQL',
    my,
    { schema: 'app', name: 'rg_ix' },
    [
      'create table app.rg_ix(id int primary key, a varchar(99), b int, t text)',
      "create index i_fn on app.rg_ix((concat(a, '\\\\')), b)",
      'create index i_desc on app.rg_ix(b desc, a)',
      'create unique index i_pre on app.rg_ix(a(5), b)',
      'create fulltext index i_ft on app.rg_ix(t)',
      'create index i_plain on app.rg_ix(b, a)'
    ],
    ['drop index i_pre on app.rg_ix', 'create unique index i_pre on app.rg_ix(a(6), b)'],
    "select index_name, seq_in_index, column_name, collation, sub_part, non_unique, index_type, expression from information_schema.statistics where table_schema = 'app' and table_name = 'rg_ix' order by 1, 2"
  ],
  [
    'MariaDB',
    maria,
    { schema: 'app', name: 'rg_ix' },
    [
      'create table app.rg_ix(id int primary key, a varchar(99), b int)',
      'create index i_desc on app.rg_ix(b desc, a)',
      'create index i_pre on app.rg_ix(a(5), b)',
      'create index i_plain on app.rg_ix(b, a)'
    ],
    ['drop index i_desc on app.rg_ix', 'create index i_desc on app.rg_ix(b, a)'],
    "select index_name, seq_in_index, column_name, collation, sub_part, non_unique, index_type from information_schema.statistics where table_schema = 'app' and table_name = 'rg_ix' order by 1, 2"
  ]
] as [string, Src, { schema: string; name: string }, string[], string[], string][])
  test(`${name}: every index is written as it is, and a change of it is seen`, async () => {
    const h = await connect(src),
      one = async (l: string[]) => {
        for (const x of l) ok(await h.run(x))
      },
      full = `${ref.schema}.${ref.name}`
    const model = async () => (await h.m['tree.model']({ ds: h.ds, schema: ref.schema })).filter((t) => t.name === ref.name)
    try {
      await h.run(`drop table ${full}`)
      await one(make)
      const before = await h.rows(seen),
        a = await model()
      assert.ok(before.length)
      await h.run(`drop table ${full}`)
      await one(createTable(src.kind, a[0]!))
      assert.deepEqual(await h.rows(seen), before)
      assert.deepEqual((await model())[0]!.indexes, a[0]!.indexes)
      await one(change)
      const d = diffSchemas(src.kind, a, await model(), ref.schema)[0]!
      assert.deepEqual([d.status, d.notes], ['changed', ['~ indexes']])
      await one(diffScript([d]))
      assert.deepEqual(await h.rows(seen), before)
      await h.run(`drop table ${full}`)
    } finally {
      await h.service.stop()
    }
  })
test('a filtered unique index does not pick out one row', async () => {
  const h = await connect(ms),
    ref: ObjRef = { schema: 'dbo', name: 'rg_fk', kind: 'table' }
  try {
    ok(
      await h.run(
        'drop table if exists dbo.rg_fk; create table dbo.rg_fk(code int not null, del int not null, v int); create unique index x on dbo.rg_fk(code) where del = 0; insert into dbo.rg_fk values (1, 0, 1), (1, 1, 2)'
      )
    )
    assert.ok(!(await h.m['data.page']({ ds: h.ds, ref, offset: 0, limit: 5 })).key?.includes('code'))
    ok(await h.run('drop table dbo.rg_fk'))
  } finally {
    await h.service.stop()
  }
})
test('numbers written in any way stay numbers, and lose nothing', async () => {
  assert.deepEqual(
    parseJsonRows(
      '[{"a": 3.0, "b": 12.50, "c": 1e3, "d": -0.10, "e": 12345678901234567890, "f": 0.1234567890123456789, "g": 1e999, "h": 1.5E-3}]'
    ).rows,
    [[3, 12.5, 1000, -0.1, '12345678901234567890', '0.1234567890123456789', '1e999', 0.0015]]
  )
  const h = await connect(pg),
    ref: ObjRef = { schema: 'public', name: 'rg_nan', kind: 'table' }
  try {
    ok(
      await h.run(
        "drop table if exists public.rg_nan; create table public.rg_nan(id int primary key, f float8, n numeric); insert into public.rg_nan values (1, 'NaN', 'NaN'), (2, 'Infinity', 1.10), (3, '-Infinity', null), (4, 1.5, 1e30)"
      )
    )
    const q = 'select id, f::text, n::text from public.rg_nan order by id',
      before = await h.rows(q)
    for (const f of ['json', 'ndjson'] as const) {
      const t = await text(h, ref, f)
      for (const l of f === 'json' ? [t] : t.trim().split('\n')) JSON.parse(l)
      ok(await h.run('delete from public.rg_nan'))
      await load(h, ref, parseJsonRows(t))
      assert.deepEqual(await h.rows(q), before, f)
    }
    ok(await h.run('drop table public.rg_nan'))
  } finally {
    await h.service.stop()
  }
})
test('MySQL: checks, computed columns and defaults with backslashes are written as they are', async () => {
  const h = await connect(my),
    ref = { schema: 'app', name: 'rg_bs' },
    seen =
      "select check_clause from information_schema.check_constraints where constraint_schema = 'app' and constraint_name = 'rg_bs_ck' union all select concat(column_name, generation_expression, coalesce(column_default, '')) from information_schema.columns where table_schema = 'app' and table_name = 'rg_bs' order by 1"
  try {
    ok(
      await h.run(
        `drop table if exists app.rg_bs; create table app.rg_bs(id int primary key, a varchar(40) default 'x\\\\y''z', g varchar(50) as (concat(a, '\\\\', 'it''s')) stored, constraint rg_bs_ck check (a <> 'c:\\\\d' and regexp_like(a, '^[^\\\\n]+$')))`
      )
    )
    const before = await h.rows(seen),
      t = (await h.m['tree.model']({ ds: h.ds, schema: 'app' })).find((x) => x.name === ref.name)!
    ok(await h.run('drop table app.rg_bs'))
    for (const x of createTable('mysql', t)) ok(await h.run(x))
    assert.deepEqual(await h.rows(seen), before)
    ok(await h.run('drop table app.rg_bs'))
  } finally {
    await h.service.stop()
  }
})
test('more ways to write a password or to leave read-only are caught', async () => {
  const h = await connect({ ...pg, readOnly: true }),
    w = 'hunter2'
  try {
    for (const q of [
      `select "set_config"('default_transaction_read_only', 'off', false)`,
      `select U&"set\\005fconfig"('default_transaction_read_only', 'off', false)`
    ])
      await assert.rejects(h.run(q), /read-only/, q)
    const say: [Src['kind'], string][] = [
      ['sqlserver', `exec sp_addlogin 'u', '${w}'`],
      ['sqlserver', `exec sp_password null, '${w}', 'u'`],
      ['sqlserver', `exec sp_addlinkedsrvlogin 's', 'false', null, 'u', '${w}'`],
      ['sqlserver', `select * from openrowset('MSOLEDBSQL', 'h'; 'u'; '${w}', 'select 1')`],
      ['mongodb', `db.auth("u", "${w}")`],
      ['postgres', `select crypt('${w}', gen_salt('bf'))`],
      ['postgres', `select pgp_sym_encrypt('x', '${w}')`],
      ['redis', `EVAL "return redis.call('AUTH', '${w}')" 0`]
    ]
    for (const [kind, sql] of say) {
      ;(h.service as any).raw = [{ id: 'x', name: 'x', kind }]
      ;(h.service as any).remember({ at: 1, ds: 'x', dsName: 'x', sql, ms: 1, ok: true })
    }
    assert.ok(!JSON.stringify(await h.m['history.list']()).includes(w))
  } finally {
    await h.service.stop()
  }
})
test('SQLite: an endless query is really stopped, and lets go of the file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'odbt-rg-')),
    h = await start(),
    // Only those of this test, as others run at the same time.
    busy = () =>
      execFileSync('ps', ['-eo', 'ppid,args'], { encoding: 'utf8' })
        .split('\n')
        .filter((l) => Number(/^\s*(\d+)/.exec(l)?.[1]) === process.pid && l.includes('sqlite-process')).length,
    before = busy()
  const go = (sql: string) => h.m['exec.start']({ ds: 'l', session: 's', maxRows: 10, statements: [{ text: sql }] }),
    run = async (sql: string) => {
      const s = await soon(h.wait(await go(sql)))
      assert.equal(s.statements[0]?.error ?? s.error, undefined)
      return s.statements[0]!.result ? (await h.m['result.page']({ id: s.statements[0]!.result.id, offset: 0, limit: 9 })).rows : []
    }
  try {
    await h.m['ds.save']({ source: { id: 'l', name: 'l', kind: 'sqlite', file: join(dir, 'a.db'), options: { create: 'true' } } })
    await run('create table t(a)')
    await run('insert into t values (1)')
    const job = await go('update t set a = (with recursive r(i) as (select 1 union all select i + 1 from r) select count(*) from r)')
    await nap(300)
    await h.m['job.cancel']({ id: job })
    assert.match((await soon(h.wait(job), 1500)).statements[0]?.error ?? '', /^Cancelled\nIt is not known whether this was saved\./)
    const t0 = Date.now()
    await run('update t set a = a + 1')
    assert.ok(Date.now() - t0 < 1500, 'the file is free at once')
    assert.deepEqual(await run('select a, 9e999, -9e999 from t'), [[2, 'Infinity', '-Infinity']])
    await go('with recursive r(i) as (select 1 union all select i + 1 from r) select count(*) from r')
    await nap(200)
    await soon(h.service.stop(), 4000)
    await nap(300)
    assert.equal(busy(), before, 'nothing is left running')
  } finally {
    await h.service.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
test('stopping while still connecting ends at once', async () => {
  const net = await import('node:net'),
    quiet = net.createServer(() => {})
  await new Promise<void>((r) => quiet.listen(0, '127.0.0.1', r))
  const h = await connect({ ...pg, host: '127.0.0.1', port: (quiet.address() as any).port })
  try {
    const job = await begin(h, 'select 1')
    await nap(200)
    await h.m['job.cancel']({ id: job })
    const s = await soon(h.wait(job), 500)
    assert.equal(s.statements[0]?.error ?? s.error, 'Cancelled')
  } finally {
    await h.service.stop()
    quiet.close()
  }
})

for (const [name, src, schema, T, make, change, seen] of [
  [
    'PostgreSQL',
    pg,
    'public',
    'rg_uq',
    [
      'create table public.rg_uq(id int primary key, a int, b int, c int, r int4range, constraint u1 unique (a, b), constraint u2 unique (c) deferrable, constraint x1 exclude using gist (r with &&))'
    ],
    [
      'alter table public.rg_uq drop constraint u1',
      'alter table public.rg_uq drop constraint x1',
      'alter table public.rg_uq add constraint u1 unique (a)'
    ],
    "select conname, pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.rg_uq'::regclass order by 1"
  ],
  [
    'CockroachDB',
    crdb,
    'public',
    'rg_uq',
    ['create table defaultdb.public.rg_uq(id int primary key, a int, b int, constraint u1 unique (a, b))'],
    ['drop index defaultdb.public.rg_uq@u1 cascade', 'alter table defaultdb.public.rg_uq add constraint u1 unique (a)'],
    "select conname, pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.rg_uq'::regclass order by 1"
  ],
  [
    'SQL Server',
    ms,
    'dbo',
    'rg_uq',
    [
      'create table dbo.rg_uq(id int not null, a int not null, b int, constraint pk primary key nonclustered (id), constraint u1 unique clustered (a desc, b))'
    ],
    ['alter table dbo.rg_uq drop constraint u1', 'alter table dbo.rg_uq add constraint u1 unique (a)'],
    "select i.name, i.type_desc, i.is_unique_constraint, c.name, ic.is_descending_key from sys.indexes i join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id join sys.columns c on c.object_id = i.object_id and c.column_id = ic.column_id where i.object_id = object_id('dbo.rg_uq') order by 1, ic.key_ordinal"
  ],
  [
    'Oracle',
    ora,
    'SYSTEM',
    'RG_UQ',
    ['create table SYSTEM.RG_UQ(ID number primary key, A number, B number, constraint RG_U1 unique (A, B))'],
    ['alter table SYSTEM.RG_UQ drop constraint RG_U1', 'alter table SYSTEM.RG_UQ add constraint RG_U1 unique (A)'],
    "select constraint_name, column_name, position from all_cons_columns where owner = 'SYSTEM' and table_name = 'RG_UQ' and constraint_name like 'RG%' order by 1, 3"
  ]
] as [string, Src, string, string, string[], string[], string][])
  test(`${name}: UNIQUE constraints are made, compared and dropped as constraints`, async () => {
    const h = await connect(src, name === 'CockroachDB' ? '' : undefined),
      one = async (l: string[]) => {
        for (const x of l) ok(await h.run(x))
      },
      full = `${schema}.${T}`
    const model = async () => (await h.m['tree.model']({ ds: h.ds, schema })).filter((t) => t.name === T)
    try {
      await h.run(`drop table ${full}`)
      await one(make)
      const before = await h.rows(seen),
        a = await model()
      await h.run(`drop table ${full}`)
      await one(createTable(src.kind, a[0]!))
      assert.deepEqual(await h.rows(seen), before)
      assert.deepEqual((await model())[0]!.indexes, a[0]!.indexes)
      await one(change)
      const d = diffSchemas(src.kind, a, await model(), schema)[0]!
      assert.deepEqual([d.status, d.notes, d.error], ['changed', ['~ indexes'], undefined])
      await one(diffScript([d]))
      assert.deepEqual(await h.rows(seen), before)
      await h.run(`drop table ${full}`)
    } finally {
      await h.service.stop()
    }
  })
test('SQLite: a UNIQUE constraint is written into the table', async () => {
  const h = await start(),
    dir = mkdtempSync(join(tmpdir(), 'odbt-rg-'))
  try {
    await h.m['ds.save']({ source: { id: 'l', name: 'l', kind: 'sqlite', file: join(dir, 'a.db'), options: { create: 'true' } } })
    const run = async (sql: string) => {
      const s = await h.wait(await h.m['exec.start']({ ds: 'l', session: 's', maxRows: 10, statements: [{ text: sql }] }))
      return s.statements[0]?.error ?? s.error
    }
    assert.equal(await run('create table u(a int, b int, unique (a, b))'), undefined)
    const t = (await h.m['tree.model']({ ds: 'l', schema: 'main' }))[0]!
    await run('drop table u')
    for (const x of createTable('sqlite', t)) assert.equal(await run(x), undefined, x)
    await run('insert into u values (1, 1)')
    assert.match((await run('insert into u values (1, 1)'))!, /UNIQUE/)
  } finally {
    await h.service.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const [name, src] of [
  ['MySQL', my],
  ['MariaDB', maria]
] as const)
  test(`${name}: a dump goes back where it came from, whatever the default database is`, async () => {
    const h = await connect(src),
      { splitStatements } = await import('../../src/shared/split.ts')
    try {
      for (const def of [undefined, 'rg_e']) {
        for (const x of [
          'drop database if exists rg_d',
          'drop database if exists rg_e',
          'create database rg_d',
          'create database rg_e',
          'create table rg_d.`t``1`(id int primary key, n int)',
          'insert into rg_d.`t``1` values (1, 0), (2, 0)',
          'create view rg_d.v as select id from rg_d.`t``1`',
          'create procedure rg_d.p() select 1',
          'create function rg_d.f() returns int deterministic return 1',
          'create trigger rg_d.g before insert on rg_d.`t``1` for each row set new.n = 5'
        ])
          assert.equal((await h.run(x)).statements[0]!.error, undefined, x)
        const e = await h.wait(
          await h.m['export.start']({
            ds: h.ds,
            name: 'd.sql',
            from: { type: 'dump', schema: 'rg_d', ddl: true, data: true, empty: false },
            options: { format: 'sql-insert' }
          })
        )
        assert.equal(e.error, undefined)
        const sql = Buffer.from(
          (await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 600000 })).data,
          'base64'
        ).toString()
        ok(await h.run('drop database rg_d'))
        ok(await h.run('create database rg_d'))
        // One at a time, as when each is run on its own with another database picked in the toolbar.
        for (const x of splitStatements(sql, src.kind)) {
          const r = await h.run(x.text, { session: `r${def}`, ...(def ? { schema: def } : {}) })
          assert.equal(r.statements[0]?.error, undefined, x.text)
        }
        ok(await h.run('insert into rg_d.`t``1` values (3, 0)'))
        assert.deepEqual(await h.rows('select id, n from rg_d.`t``1` order by id'), [
          [1, 0],
          [2, 0],
          [3, 5]
        ])
        assert.deepEqual(
          await h.rows(
            "select (select count(*) from information_schema.tables where table_schema = 'rg_d') a, (select count(*) from information_schema.routines where routine_schema = 'rg_d') b, (select count(*) from information_schema.triggers where trigger_schema = 'rg_d') c, (select count(*) from information_schema.tables where table_schema = 'rg_e') d"
          ),
          [[2, 2, 1, 0]]
        )
      }
      await h.run('drop database rg_d')
      await h.run('drop database rg_e')
    } finally {
      await h.service.stop()
    }
  })
test('grants for a whole MySQL database reach no other, and MariaDB roles take them', async () => {
  for (const src of [my, maria]) {
    const h = await connect(src)
    try {
      for (const x of [
        'drop database if exists rg_p',
        'drop database if exists rgxp',
        "drop user if exists 'rg_u'@'%'",
        'create database rg_p',
        'create database rgxp',
        'create table rgxp.t(id int)',
        'create table rg_p.t(id int)',
        "create user 'rg_u'@'%' identified by 'Odbt_Pass_123'",
        ...grant(src.kind, true, ['SELECT'], { schema: 'rg_p' }, { name: 'rg_u', host: '%', login: true })
      ])
        ok(await h.run(x))
      const u = await connect({ ...src, user: 'rg_u' })
      try {
        assert.deepEqual(await u.rows('select count(*) from rg_p.t'), [[0]])
        assert.match((await u.run('select * from rgxp.t')).statements[0]!.error!, /denied/)
      } finally {
        await u.service.stop()
      }
      if (src === my) {
        const a = { name: 'rg_u', host: '%', login: true, notes: [] },
          ask = (on: boolean) => h.m['accounts.plain']({ ds: h.ds, account: a, schema: 'rg_p', on })
        assert.deepEqual([await ask(true), await ask(false)], [[false], [false]])
        // Grants written with and without the escape are both taken back; with partial_revokes on only the plain name works.
        ok(await h.run("grant select on `rg_p`.* to 'rg_u'@'%'"))
        assert.deepEqual(await ask(false), [false, true])
        ok(await h.run(grant('mysql', false, ['SELECT'], { schema: 'rg_p' }, a, [], false)[0]!))
        assert.deepEqual(await ask(false), [true])
        ok(await h.run(grant('mysql', false, ['SELECT'], { schema: 'rg_p' }, a, [], true)[0]!))
        ok(await h.run('set global partial_revokes = on'))
        try {
          assert.deepEqual(await ask(true), [true])
          ok(await h.run(grant('mysql', true, ['SELECT'], { schema: 'rg_p' }, a, [], true)[0]!))
          const v = await connect({ ...src, user: 'rg_u' })
          try {
            assert.deepEqual(await v.rows('select count(*) from rg_p.t'), [[0]])
          } finally {
            await v.service.stop()
          }
        } finally {
          ok(await h.run('set global partial_revokes = off'))
        }
      }
      if (src === maria) {
        await h.run('drop role rg_role')
        ok(await h.run('create role rg_role'))
        const a = (await h.m['accounts.list']({ ds: h.ds })).find((x) => x.name === 'rg_role')!
        for (const on of [true, false])
          for (const at of [{ schema: 'rg_p' }, { schema: 'rg_p', table: 't' }])
            for (const x of grant('mariadb', on, ['SELECT'], at, a)) ok(await h.run(x))
        ok(await h.run('drop role rg_role'))
      }
      for (const x of ['drop database rg_p', 'drop database rgxp', "drop user 'rg_u'@'%'"]) ok(await h.run(x))
    } finally {
      await h.service.stop()
    }
  }
})
test('SQL Server: an included column that is descending elsewhere', async () => {
  const h = await connect(ms),
    T = 'dbo.rg_inc'
  try {
    ok(
      await h.run(
        `drop table if exists ${T}; create table ${T}(a int not null, c int not null); create clustered index ci on ${T}(c desc); create index i on ${T}(a) include (c)`
      )
    )
    const t = (await h.m['tree.table']({ ds: h.ds, ref: { schema: 'dbo', name: 'rg_inc', kind: 'table' } }))!
    ok(await h.run(`drop table ${T}`))
    for (const x of createTable('sqlserver', t)) ok(await h.run(x))
    assert.deepEqual((await h.m['tree.table']({ ds: h.ds, ref: { schema: 'dbo', name: 'rg_inc', kind: 'table' } }))!.indexes, t.indexes)
    ok(await h.run(`drop table ${T}`))
  } finally {
    await h.service.stop()
  }
})
test('compare rows: Oracle ends equal, and a target that changed meanwhile is left alone', async () => {
  const h = await connect(pg),
    o = await connect(ora)
  try {
    await h.m['ds.save']({ source: { ...(await o.m.hello()).sources[0]!, id: 'ora' }, secrets: { password: 'Odbt_Pass_123' } })
    ok(
      await h.run(
        "drop table if exists public.rg_da; create table public.rg_da(id int primary key, d date, s text, x float8, ts timestamp); insert into public.rg_da values (1, '2024-02-29', '', 1e300, '2024-02-29 00:00:00'), (2, null, 'b', -1.5, '2024-03-01 01:02:03'), (3, '1999-12-31', null, null, null)"
      )
    )
    await o.run('drop table SYSTEM.RG_DA')
    ok(await o.run('create table SYSTEM.RG_DA(ID number(10) primary key, D date, S varchar2(20), X binary_double, TS timestamp)'))
    const A: ObjRef = { schema: 'public', name: 'rg_da', kind: 'table' },
      all = ['added', 'changed', 'removed'] as ('added' | 'changed' | 'removed')[],
      cmp = async (to: { ds: string; ref: ObjRef }) => {
        const s = await h.wait(await h.m['datadiff.start']({ from: { ds: h.ds, ref: A }, to }))
        assert.equal(s.error, undefined)
        return s.value as any
      },
      put = async (id: string) => h.wait(await h.m['datadiff.apply']({ id, only: all }))
    const O = { ds: 'ora', ref: { schema: 'SYSTEM', name: 'RG_DA', kind: 'table' } as ObjRef }
    assert.equal((await put((await cmp(O)).id)).error, undefined)
    const d = await cmp(O)
    assert.deepEqual([d.same, d.added, d.changed, d.removed], [3, 0, 0, 0])
    ok(
      await h.run(
        "drop table if exists public.rg_db; create table public.rg_db as select * from public.rg_da; alter table public.rg_db add primary key (id); update public.rg_db set s = 'old' where id = 2"
      )
    )
    const B = { ds: h.ds, ref: { ...A, name: 'rg_db' } }
    for (const x of ["update public.rg_db set s = 'someone' where id = 2", 'delete from public.rg_db where id = 2']) {
      const c = await cmp(B)
      ok(await h.run(x))
      const before = await h.rows('select id, s from public.rg_db order by id')
      assert.match((await put(c.id)).error!, /changed after/)
      assert.deepEqual(await h.rows('select id, s from public.rg_db order by id'), before)
    }
    assert.equal((await put((await cmp(B)).id)).error, undefined)
    assert.equal((await cmp(B)).same, 3)
    ok(await h.run('drop table public.rg_da; drop table public.rg_db'))
    ok(await o.run('drop table SYSTEM.RG_DA'))
  } finally {
    await h.service.stop()
    await o.service.stop()
  }
})
test('SQLite: a read-only source opens a file whose last write was cut off', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'odbt-rg-')),
    file = join(dir, 'a.db'),
    h = await start(),
    one = async (ds: string, sql: string) => {
      const s = await h.wait(await h.m['exec.start']({ ds, session: 's', maxRows: 5, statements: [{ text: sql }] })),
        r = s.statements[0]
      assert.equal(r?.error ?? s.error, undefined, sql)
      return r!.result ? (await h.m['result.page']({ id: r!.result.id, offset: 0, limit: 5 })).rows : []
    }
  try {
    for (const [id, readOnly] of [
      ['w', false],
      ['r', true]
    ] as const)
      await h.m['ds.save']({ source: { id, name: id, kind: 'sqlite', file, readOnly, options: { create: 'true' } } })
    await one('w', 'create table t(id integer primary key, a text)')
    await one(
      'w',
      "insert into t(a) with recursive r(i) as (select 1 union all select i + 1 from r where i < 400000) select 'x' || i || hex(zeroblob(60)) from r"
    )
    const job = await h.m['exec.start']({
        ds: 'w',
        session: 's',
        maxRows: 5,
        statements: [{ text: "update t set a = 'gone' || hex(randomblob(60))" }]
      }),
      { existsSync, statSync } = await import('node:fs')
    for (let n = 0; n < 300 && !(existsSync(`${file}-journal`) && statSync(`${file}-journal`).size > 3e6); n++) await nap(5)
    execFileSync('pkill', ['-9', '-P', String(process.pid), '-f', 'sqlite-process'])
    await h.wait(job)
    assert.ok(existsSync(`${file}-journal`), 'the journal is left')
    assert.deepEqual(await one('r', "select count(*), sum(a like 'gone%') from t"), [[400000, 0]])
  } finally {
    await h.service.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
test('Oracle: SET TRANSACTION begins a transaction only when it succeeds', async () => {
  const h = await connect(ora),
    eye = await connect(ora),
    count = async () => (await eye.rows('select count(*) from SYSTEM.RG_ST'))[0]![0]
  try {
    await h.run('drop table SYSTEM.RG_ST purge')
    ok(await h.run('create table SYSTEM.RG_ST(ID number)'))
    assert.match((await h.run('set transaction nonsense')).statements[0]!.error ?? '', /ORA-/)
    ok(await h.run('insert into SYSTEM.RG_ST values (1)'))
    assert.equal(await count(), 1)
    ok(await h.run('set transaction read write'))
    ok(await h.run('insert into SYSTEM.RG_ST values (2)'))
    assert.equal(await count(), 1)
    ok(await h.run('rollback'))
    ok(await h.run('insert into SYSTEM.RG_ST values (3)'))
    assert.equal(await count(), 2)
    ok(await h.run('drop table SYSTEM.RG_ST purge'))
  } finally {
    await h.service.stop()
    await eye.service.stop()
  }
})
test('MySQL: an edit gives the mode of the session back, and a file that stopped halfway says what it left', async () => {
  const h = await connect(my),
    ref: ObjRef = { schema: 'test', name: 'rg_md', kind: 'table' }
  try {
    ok(
      await h.run(
        'create database if not exists test; drop table if exists test.rg_md; create table test.rg_md(id int auto_increment primary key, n int)'
      )
    )
    const own = "set global sql_mode = concat(@@global.sql_mode, ',NO_AUTO_VALUE_ON_ZERO')",
      was = (await h.rows('select @@global.sql_mode'))[0]![0]
    try {
      ok(await h.run(own))
      const from = (await h.rows('select max(id) from information_schema.processlist'))[0]![0],
        x = await connect(my)
      try {
        for (const id of [0, 7]) await x.m['data.changes']({ ds: x.ds, ref, changes: [{ type: 'insert', values: { id, n: id } }] })
        assert.deepEqual(await x.rows('select id, n from test.rg_md order by id'), [
          [0, 0],
          [7, 7]
        ])
        const modes = await x.rows(
          `select v.variable_value from performance_schema.variables_by_thread v join performance_schema.threads t using (thread_id) where v.variable_name = 'sql_mode' and t.processlist_id > ${from}`
        )
        assert.ok(modes.length > 1)
        for (const [m] of modes) assert.match(String(m), /NO_AUTO_VALUE_ON_ZERO/)
      } finally {
        await x.service.stop()
      }
    } finally {
      ok(await h.run(`set global sql_mode = '${was}'`))
    }
    const last = async (sql: string, session: string) => (await h.run(sql, { session })).statements.at(-1)!.error ?? 'no error',
      left = /changed settings of this session.*Disconnect/
    assert.match(await last('set foreign_key_checks = 0; select nope', 'a'), /nope.*\n.*changed settings of this session/s)
    assert.doesNotMatch(await last('set foreign_key_checks = 0; set foreign_key_checks = 1; select nope', 'b'), left)
    assert.doesNotMatch(await last('select nope', 'c'), left)
    assert.match(await last("set foreign_key_checks = 0; select 'x set foreign_key_checks = 1'; select nope", 'f'), left)
    // Rows alone: such a file changes the mode and the time zone, not the keys.
    ok(await h.run('delete from test.rg_md; insert into test.rg_md values (1, 1)'))
    const e = await h.wait(
        await h.m['export.start']({
          ds: h.ds,
          name: 'd.sql',
          from: { type: 'dump', schema: 'test', tables: ['rg_md'], ddl: false, data: true, empty: false },
          options: { format: 'sql-insert' }
        })
      ),
      file = Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 640000 })).data, 'base64').toString()
    assert.doesNotMatch(file, /foreign_key/i)
    ok(await h.run('alter table test.rg_md rename column n to m'))
    assert.match(await last(file, 'd'), left)
    ok(await h.run('alter table test.rg_md rename column m to n; delete from test.rg_md'))
    assert.doesNotMatch(await last(`${file}; select nope`, 'e'), left)
  } finally {
    await h.run('drop table if exists test.rg_md')
    await h.service.stop()
  }
})
test('SQL Server: varchar text of another code page is kept, or refused', async () => {
  const h = await connect(ms),
    A = 'rg_tw',
    B = 'rg_us',
    drop = [A, B].map(
      (d) => `if db_id('${d}') is not null begin alter database ${d} set single_user with rollback immediate; drop database ${d} end`
    ),
    go = (sql: string, catalog: string) => h.run(sql, { catalog, session: catalog }),
    rows = async (catalog: string, sql: string) => {
      const l = ok(await go(sql, catalog)).statements.at(-1)!
      return (await h.m['result.page']({ id: l.result!.id, offset: 0, limit: 20 })).rows
    }
  const ref = (catalog: string, name: string): ObjRef => ({ catalog, schema: 'dbo', name, kind: 'table' }),
    file = async (o: { ddl: boolean; empty: boolean }) => {
      const e = await h.wait(
        await h.m['export.start']({
          ds: h.ds,
          name: 'd.sql',
          from: { type: 'dump', catalog: A, schema: 'dbo', data: true, ...o },
          options: { format: 'sql-insert' }
        })
      )
      assert.equal(e.error, undefined)
      return Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 640000 })).data, 'base64').toString()
    }
  try {
    for (const x of drop) await h.run(x)
    ok(await h.run(`create database ${A} collate Chinese_Taiwan_Stroke_CI_AS`))
    ok(await h.run(`create database ${B} collate SQL_Latin1_General_CP1_CI_AS`))
    ok(
      await go(
        "create table dbo.cust(id int primary key, name varchar(40), nname nvarchar(40)); insert into dbo.cust values (1, N'王小明', N'王小明'), (2, N'Bob', N'é')",
        A
      )
    )
    const was = [
        [1, '王小明', '王小明'],
        [2, 'Bob', 'é']
      ],
      q = 'select id, name, nname from dbo.cust order by id'
    // A new table, by copying and by a dump.
    const copy = (to: ObjRef, create: boolean) =>
      h.m['copy.start']({ from: { ds: h.ds, ref: ref(A, 'cust') }, to: { ds: h.ds, ref: to }, create }).then((j) => h.wait(j))
    assert.equal((await copy(ref(B, 'cust'), true)).error, undefined)
    assert.deepEqual(await rows(B, q), was)
    ok(await go('drop table dbo.cust', B))
    ok(await go(await file({ ddl: true, empty: false }), B))
    assert.deepEqual(await rows(B, q), was)
    // A table that is there and cannot hold it says so, and stays as it was.
    ok(
      await go(
        "drop table dbo.cust; create table dbo.cust(id int primary key, name varchar(40), nname nvarchar(40)); insert into dbo.cust values (9, 'old', null)",
        B
      )
    )
    const old = [[9, 'old', null]]
    assert.match(
      (await copy(ref(B, 'cust'), false)).error ?? '',
      /Column name \(SQL_Latin1_General_CP1_CI_AS\) cannot hold these characters: 王小明/
    )
    for (const empty of [true, false])
      assert.match((await go(await file({ ddl: false, empty }), B)).statements.at(-1)!.error ?? '', /another code page.*Disconnect/s)
    // The console still does what it is told.
    assert.deepEqual(await rows(B, q), old)
    await h.m['session.close']({ session: B })
    await assert.rejects(
      h.m['data.changes']({ ds: h.ds, ref: ref(B, 'cust'), changes: [{ type: 'update', key: { id: 9 }, values: { name: '王' } }] }),
      /cannot hold/
    )
    await h.m['data.changes']({
      ds: h.ds,
      ref: ref(B, 'cust'),
      changes: [{ type: 'update', key: { id: 9 }, values: { name: 'café', nname: '王' } }]
    })
    assert.deepEqual(await rows(B, q), [[9, 'café', '王']])
    const o = await h.m['import.open']({ ds: h.ds, ref: ref(B, 'cust'), columns: ['id', 'name'] })
    await assert.rejects(
      h.m['import.rows']({
        id: o.id,
        rows: [
          ['1', 'x'],
          ['2', '中']
        ]
      }),
      /cannot hold these characters: 中/
    )
    assert.deepEqual((await rows(B, q)).length, 1)
    // UTF-8 holds everything.
    ok(
      await go(
        'drop table dbo.cust; create table dbo.cust(id int primary key, name varchar(40) collate Latin1_General_100_CI_AS_SC_UTF8, nname nvarchar(40))',
        B
      )
    )
    ok(await go(await file({ ddl: false, empty: true }), B))
    assert.deepEqual(await rows(B, q), was)
  } finally {
    await h.m['ds.disconnect']({ id: h.ds })
    for (const x of drop) await h.run(x)
    await h.service.stop()
  }
})
test('SQL Server: columns of types made with CREATE TYPE', async () => {
  const h = await connect(ms),
    A = 'rg_at',
    B = 'rg_au',
    drop = [A, B].map(
      (d) => `if db_id('${d}') is not null begin alter database ${d} set single_user with rollback immediate; drop database ${d} end`
    ),
    go = (sql: string, catalog: string) => h.run(sql, { catalog, session: catalog }),
    rows = async (catalog: string, sql: string) => {
      const l = ok(await go(sql, catalog)).statements.at(-1)!
      return (await h.m['result.page']({ id: l.result!.id, offset: 0, limit: 20 })).rows
    }
  const ref = (catalog: string, name: string): ObjRef => ({ catalog, schema: 'dbo', name, kind: 'table' }),
    wipe = async () => {
      await h.m['ds.disconnect']({ id: h.ds })
      await h.run(drop[1]!)
      ok(await h.run(`create database ${B} collate SQL_Latin1_General_CP1_CI_AS`))
    }
  const dump = async (catalog: string, tables?: string[]) => {
    const e = await h.wait(
      await h.m['export.start']({
        ds: h.ds,
        name: 'd.sql',
        from: { type: 'dump', catalog, schema: 'dbo', data: true, ddl: true, empty: false, ...(tables ? { tables } : {}) },
        options: { format: 'sql-insert' }
      })
    )
    assert.equal(e.error, undefined)
    return Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 640000 })).data, 'base64').toString()
  }
  const copy = async (a: string, b: string, name: string, to = name, create = true) =>
    (await h.wait(await h.m['copy.start']({ from: { ds: h.ds, ref: ref(a, name) }, to: { ds: h.ds, ref: ref(b, to) }, create }))).error
  const types = (catalog: string, t: string) =>
    rows(
      catalog,
      `select c.name, type_name(c.user_type_id), c.is_nullable from sys.columns c where object_id = object_id('dbo.${t}') order by column_id`
    )
  try {
    for (const x of drop) await h.run(x)
    ok(await h.run(`create database ${A} collate Chinese_Taiwan_Stroke_CI_AS`))
    ok(await h.run(`create database ${B} collate SQL_Latin1_General_CP1_CI_AS`))
    ok(await go('create schema [s 2]', A))
    ok(
      await go(
        'create type dbo.Name from nvarchar(50); create type [s 2].Code from varchar(20) not null; create type dbo.Blob from varbinary(20); create type dbo.Qty from decimal(9, 2); create type dbo.Flag from bit; create type dbo.Tag from varchar(9)',
        A
      )
    )
    ok(
      await go(
        "create table dbo.person(id int primary key, n dbo.Name, c [s 2].Code null, b dbo.Blob, q dbo.Qty, f dbo.Flag, s sysname null); insert into dbo.person values (1, N'王小明', N'許', 0x01ff, 1.50, 1, N'功'), (2, null, null, null, null, null, null)",
        A
      )
    )
    ok(await go("create table dbo.plain(id int primary key, n dbo.Name, t dbo.Tag); insert into dbo.plain values (1, N'王', 'k')", A))
    const q = 'select id, n, c, b, q, f, s from dbo.person order by id',
      was = await rows(A, q)
    assert.deepEqual(was[0], [1, '王小明', '許', '0x01ff', 1.5, true, '功'])
    // The same database: the types stay, by copying and by a dump.
    const made = [
      ['id', 'int', false],
      ['n', 'Name', true],
      ['c', 'Code', true],
      ['b', 'Blob', true],
      ['q', 'Qty', true],
      ['f', 'Flag', true],
      ['s', 'sysname', true]
    ]
    assert.equal(await copy(A, A, 'person', 'twin'), undefined)
    assert.deepEqual(await rows(A, q.replace('person', 'twin')), was)
    assert.deepEqual(await types(A, 'twin'), made)
    ok(await go('drop table dbo.twin', A))
    const all = await dump(A),
      some = await dump(A, ['person']),
      plain = await dump(A, ['plain'])
    ok(await go('drop table dbo.person, dbo.plain', A))
    ok(await go(all, A))
    assert.deepEqual(await rows(A, q), was)
    assert.deepEqual(await types(A, 'person'), made)
    // Another code page: a copy keeps the text without the type, a file refuses before anything is made, and takes the types along where that is safe.
    assert.equal(await copy(A, B, 'person'), undefined)
    assert.deepEqual(await rows(B, q), was)
    assert.deepEqual((await types(B, 'person')).slice(1, 3), [
      ['n', 'nvarchar', true],
      ['c', 'varchar', true]
    ])
    await wipe()
    for (const f of [all, some]) {
      assert.match((await go(f, B)).statements.at(-1)!.error ?? '', /person\.c uses another code page/)
      assert.deepEqual(await rows(B, 'select count(*) from sys.tables'), [[0]])
      await wipe()
    }
    ok(await go(plain, B))
    assert.deepEqual(await rows(B, 'select n, t from dbo.plain'), [['王', 'k']])
    assert.deepEqual((await types(B, 'plain')).slice(1), [
      ['n', 'Name', true],
      ['t', 'Tag', true]
    ])
    // Text its code page does not have is refused, whichever way it comes.
    ok(await go("create table dbo.src(id int primary key, t nvarchar(9)); insert into dbo.src values (1, N'功')", B))
    const no = /Column t \(SQL_Latin1_General_CP1_CI_AS\) cannot hold these characters/,
      t = ref(B, 'plain')
    await assert.rejects(h.m['data.changes']({ ds: h.ds, ref: t, changes: [{ type: 'update', key: { id: 1 }, values: { t: '王' } }] }), no)
    const o = await h.m['import.open']({ ds: h.ds, ref: t, columns: ['id', 't'] })
    await assert.rejects(h.m['import.rows']({ id: o.id, rows: [['2', '許']] }), no)
    assert.match((await copy(B, B, 'src', 'plain', false)) ?? '', no)
    assert.deepEqual(await rows(B, 'select id, t from dbo.plain'), [[1, 'k']])
    await h.m['data.changes']({
      ds: h.ds,
      ref: ref(A, 'person'),
      changes: [{ type: 'insert', values: { id: 3, c: '王', b: '0x02', q: 2.25 } }]
    })
    assert.deepEqual(await rows(A, 'select c, b, q from dbo.person where id = 3'), [['王', '0x02', 2.25]])
  } finally {
    await h.m['ds.disconnect']({ id: h.ds })
    for (const x of drop) await h.run(x)
    await h.service.stop()
  }
})
test('SQL Server: a type of the same name that is another one', async () => {
  const h = await connect(ms),
    A = 'rg_ta',
    B = 'rg_tb',
    drop = [A, B].map(
      (d) => `if db_id('${d}') is not null begin alter database ${d} set single_user with rollback immediate; drop database ${d} end`
    ),
    go = (sql: string, catalog: string) => h.run(sql, { catalog, session: catalog })
  try {
    for (const x of drop) await h.run(x)
    for (const d of [A, B]) ok(await h.run(`create database ${d}`))
    ok(await go('create type dbo.T1 from nvarchar(20); create type dbo.T2 from decimal(18, 6); create type dbo.T3 from datetime2(7)', A))
    ok(
      await go(
        "create table dbo.p(id int primary key, a dbo.T1, b dbo.T2, c dbo.T3); insert into dbo.p values (1, N'王小明', 1.234567, '2024-01-02 03:04:05.1234567')",
        A
      )
    )
    const e = await h.wait(
      await h.m['export.start']({
        ds: h.ds,
        name: 'd.sql',
        from: { type: 'dump', catalog: A, schema: 'dbo', data: true, ddl: true, empty: false },
        options: { format: 'sql-insert' }
      })
    )
    assert.equal(e.error, undefined)
    const file = Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 640000 })).data, 'base64').toString()
    for (const [t, type] of [
      ['T1', 'varchar(20)'],
      ['T1', 'nvarchar(2)'],
      ['T2', 'decimal(18, 2)'],
      ['T3', 'datetime2(0)'],
      ['T1', '']
    ] as const) {
      if (type) ok(await go(`create type dbo.${t} from ${type}`, B))
      const r = await go(file, B)
      if (type) {
        assert.match(r.statements.at(-1)!.error ?? '', new RegExp(`The type dbo.${t} is not .* nothing was changed`))
        await h.m['ds.disconnect']({ id: h.ds })
        const left = await go(
          `select (select count(*) from sys.tables), (select count(*) from sys.types where is_user_defined = 1); drop type dbo.${t}`,
          B
        )
        assert.deepEqual((await h.m['result.page']({ id: left.statements[0]!.result!.id, offset: 0, limit: 1 })).rows, [[0, 1]])
      } else ok(r)
    }
  } finally {
    await h.m['ds.disconnect']({ id: h.ds })
    for (const x of drop) await h.run(x)
    await h.service.stop()
  }
})
test('copying and importing rows with their own numbers', async () => {
  const lite = join(mkdtempSync(join(tmpdir(), 'odbt-id-')), 'a.db')
  for (const [src, schema, id] of [
    [ms, 'dbo', 'int identity(1,1) primary key'],
    [pg, 'public', 'int generated always as identity primary key'],
    [pg, 'public', 'int generated by default as identity primary key'],
    [pg, 'public', 'serial primary key'],
    [crdb, 'public', 'int8 generated by default as identity primary key'],
    [my, 'app', 'int auto_increment primary key'],
    [maria, 'app', 'int auto_increment primary key'],
    [ora, 'SYSTEM', 'number generated by default as identity primary key'],
    [{ kind: 'sqlite', file: lite, options: { create: 'true' } } as Src, 'main', 'integer primary key autoincrement']
  ] as const) {
    const h = await connect(src),
      up = src.kind === 'oracle',
      n = (s: string) => (up ? s.toUpperCase() : s),
      ref = (name: string): ObjRef => ({ schema, name: n(name), kind: 'table' }),
      q = (sql: string) => h.run(sql, { schema }),
      what = `${src.kind} ${id}`,
      wipe = async () => {
        for (const t of ['rg_ia', 'rg_ib', 'rg_ic']) await q(`drop table ${t}`)
      }
    const copy = async (from: string, to: string, create: boolean) =>
        (await h.wait(await h.m['copy.start']({ from: { ds: h.ds, ref: ref(from) }, to: { ds: h.ds, ref: ref(to) }, create }))).error,
      list = async (t: string) =>
        (await h.m['data.page']({ ds: h.ds, ref: ref(t), offset: 0, limit: 50, orderBy: n('id') })).rows.map((r) => [Number(r[0]), r[1]])
    try {
      await wipe()
      ok(await q(`create table rg_ia(id ${id}, v varchar(9))`))
      for (const v of ['p', 'q', 'r']) ok(await q(`insert into rg_ia(v) values ('${v}')`))
      ok(await q("delete from rg_ia where v = 'q'"))
      const was = await list('rg_ia')
      assert.equal(was.length, 2, what)
      // A new table keeps the numbers and goes on after them.
      assert.equal(await copy('rg_ia', 'rg_ib', true), undefined, what)
      assert.deepEqual(await list('rg_ib'), was, what)
      ok(await q("insert into rg_ib(v) values ('new')"))
      const ids = (await list('rg_ib')).map((r) => r[0] as number)
      assert.equal(ids.length, 3, what)
      assert.equal(ids[2], (was[1]![0] as number) + 1, what)
      // One that is there; an import; and rows added in the grid.
      ok(await q('delete from rg_ib'))
      assert.equal(await copy('rg_ia', 'rg_ib', false), undefined, what)
      assert.deepEqual(await list('rg_ib'), was, what)
      const o = await h.m['import.open']({ ds: h.ds, ref: ref('rg_ia'), columns: [n('id'), n('v')] })
      await h.m['import.rows']({ id: o.id, rows: [['901', 'x']] })
      await h.m['import.close']({ id: o.id, commit: true })
      await h.m['data.changes']({ ds: h.ds, ref: ref('rg_ib'), changes: [{ type: 'insert', values: { [n('id')]: 801, [n('v')]: 'y' } }] })
      assert.deepEqual((await list('rg_ia')).at(-1), [901, 'x'], what)
      assert.deepEqual((await list('rg_ib')).at(-1), [801, 'y'], what)
      if (!up) {
        ok(await q("insert into rg_ia(v) values ('z')"))
        assert.equal((await list('rg_ia')).length, 4, what)
      }
      // The rows as a file of INSERT statements.
      const e = await h.wait(
          await h.m['export.start']({
            ds: h.ds,
            name: 'd.sql',
            from: { type: 'table', ref: ref('rg_ia') },
            options: { format: 'sql-insert', ref: ref('rg_ia') }
          })
        ),
        all = await list('rg_ia')
      assert.equal(e.error, undefined, what)
      ok(await q('delete from rg_ia'))
      ok(await q(Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 640000 })).data, 'base64').toString()))
      assert.deepEqual(await list('rg_ia'), all, what)
      // What was made for a copy or an import that failed does not stay in the way.
      ok(await q('create table rg_ic(id int)'))
      assert.ok(await copy('rg_ia', 'rg_ic', true), what)
      assert.deepEqual(await list('rg_ic').catch(() => []), [], what)
      ok(await q('drop table rg_ic'))
      const make = {
          schema,
          name: n('rg_ic'),
          kind: 'table' as const,
          indexes: [],
          foreignKeys: [],
          columns: [{ name: n('v'), type: up ? 'NUMBER' : 'int', nullable: false }]
        },
        i = await h.m['import.open']({ ds: h.ds, ref: ref('rg_ic'), columns: [n('v')], create: make })
      await assert.rejects(h.m['import.rows']({ id: i.id, rows: [[null]] }), /./, what)
      assert.equal(
        (await h.m['tree.objects']({ ds: h.ds, schema })).some((x) => x.name === n('rg_ic')),
        false,
        what
      )
    } finally {
      await wipe()
      await h.service.stop()
    }
  }
})
test('ClickHouse: an error half way is an error, not a row', async () => {
  const h = await connect(ch),
    small = await connect({ ...ch, options: { max_execution_time: '1', timeout_before_checking_execution_speed: '0' } }),
    ref: ObjRef = { schema: 'default', name: 'rg_half', kind: 'table' }
  const bad = (n: string) =>
      `select ${n}, sleepEachRow(0.1) s, throwIf(number = 6) t from numbers(10) settings max_block_size = 1, http_response_buffer_size = 1`,
    out = async (x: typeof h, from: unknown, format: string) =>
      h.wait(
        await x.m['export.start']({
          ds: x.ds,
          name: 'x',
          from: from as any,
          options: { format: format as any, ...(format === 'sql-insert' ? { ref } : {}) }
        }).then((id) => id)
      )
  try {
    const r = await h.run(bad('number'))
    assert.match(r.statements[0]!.error ?? '', /^Value passed to 'throwIf'.*non-zero/s)
    assert.doesNotMatch(r.statements[0]!.error!, /__exception__/)
    for (const f of ['csv', 'json', 'sql-insert', 'xlsx']) {
      const e = await out(h, { type: 'sql', sql: bad('number') }, f)
      assert.match(e.error ?? '', /throwIf/, f)
      assert.equal((e.value as any)?.file, undefined)
    }
    // Its own format, whose text says nothing about where it stops.
    assert.match(
      (await h.run('select number, sleepEachRow(0.1), throwIf(number = 6) from numbers(10) settings max_block_size = 1 format TSV'))
        .statements[0]!.error ?? '',
      /throwIf/
    )
    // A table that takes longer than this account may.
    ok(await h.run('drop table if exists default.rg_half'))
    ok(await h.run('create table default.rg_half(v String, n Nullable(Int64)) engine = MergeTree order by tuple()'))
    ok(await h.run('insert into default.rg_half select repeat(toString(number), 3), number from numbers(3000000)'))
    for (const [from, f] of [
      [{ type: 'table', ref }, 'csv'],
      [{ type: 'table', ref }, 'sql-insert'],
      [{ type: 'dump', schema: 'default', tables: ['rg_half'], data: true, ddl: true, empty: false }, 'sql-insert']
    ] as const) {
      const e = await small.wait(await small.m['export.start']({ ds: small.ds, name: 'x', from: from as any, options: { format: f, ref } }))
      assert.match(e.error ?? '', /Timeout exceeded/i, f)
    }
    for (const end of ['format TSV -- why', 'format /* so */ CSV', 'format TSV settings max_threads = 1;\n'])
      assert.match(
        (
          await h.run(
            `select number, sleepEachRow(0.1), throwIf(number = 6) from numbers(10) ${end}`.replace('numbers(10)', 'numbers(10) where 1'),
            {}
          )
        ).statements[0]!.error ?? '',
        /throwIf/,
        end
      )
    // An administrator who fixed the setting.
    await h.run('drop user if exists rg_fix')
    ok(await h.run("create user rg_fix identified by 'Rg_1' settings http_write_exception_in_output_format = 1 const"))
    ok(await h.run('grant select on *.* to rg_fix'))
    const x = await connect({ ...ch, user: 'rg_fix' }, 'Rg_1')
    try {
      ok(await x.run('select 1'))
      assert.match((await x.run(bad('number'))).statements[0]!.error ?? '', /throwIf/)
    } finally {
      await x.service.stop()
      await h.run('drop user if exists rg_fix')
    }
    // Text that only reads like one.
    const say = 'Code: 395. DB::Exception: just text'
    for (const q of [`select '${say}' as a`, `select '${say}' as a union all select '${say}'`]) {
      const l = ok(await h.run(q)).statements[0]!
      assert.ok((await h.m['result.page']({ id: l.result!.id, offset: 0, limit: 5 })).rows.every((x) => x[0] === say))
    }
  } finally {
    await h.run('drop table if exists default.rg_half')
    await small.service.stop()
    await h.service.stop()
  }
})
test('a query that fails after some rows fails, whatever reads it', async () => {
  const ten =
      '(select 0 x union all select 1 union all select 2 union all select 3 union all select 4 union all select 5 union all select 6 union all select 7 union all select 8 union all select 9)',
    my10k = `select exp(710 * ((a.x + 10*b.x + 100*c.x + 1000*d.x) = 5000)) v from ${ten} a, ${ten} b, ${ten} c, ${ten} d`
  for (const [src, sql] of [
    [pg, 'select 1/(5000-g) v from generate_series(1,10000) g'],
    [crdb, 'select 1//(5000-g) v from generate_series(1,10000) g'],
    [my, my10k],
    [maria, my10k],
    [
      ms,
      'select 1/(5000-n) v from (select top 10000 row_number() over (order by a.object_id, b.object_id) n from sys.all_objects a cross join sys.all_objects b) t'
    ],
    [ora, 'select 1/(5000-level) v from dual connect by level <= 10000'],
    [
      { kind: 'sqlite', file: join(mkdtempSync(join(tmpdir(), 'odbt-hf-')), 'a.db'), options: { create: 'true' } } as Src,
      'with recursive t(n) as (select 1 union all select n+1 from t where n < 10000) select abs(case n when 5000 then -9223372036854775807-1 else n end) v from t'
    ],
    [mongo, 'db.rg_half.aggregate([{ $project: { v: { $divide: [1, { $subtract: [5000, "$n"] }] } } }])']
  ] as [Src, string][]) {
    const h = await connect(src),
      at = src.kind === 'mongodb' ? { schema: 'test' } : {}
    try {
      if (src.kind === 'mongodb') {
        await h.run('db.rg_half.drop()', at)
        ok(await h.run(`db.rg_half.insertMany([${Array.from({ length: 6000 }, (_, n) => `{ n: ${n} }`).join(',')}])`, at))
      }
      const r = await h.run(sql, { ...at, maxRows: 20000 })
      assert.ok(r.statements[0]!.error, `${src.kind} console`)
      for (const format of ['csv', 'xlsx'] as const) {
        const e = await h.wait(await h.m['export.start']({ ds: h.ds, name: 'x', from: { type: 'sql', sql, ...at }, options: { format } }))
        assert.ok(e.error, `${src.kind} ${format}`)
        assert.equal((e.value as any)?.file, undefined)
      }
    } finally {
      if (src.kind === 'mongodb') await h.run('db.rg_half.drop()', at)
      await h.service.stop()
    }
  }
})
test('numbers go on after rows that brought their own', async () => {
  const p = await connect(pg),
    m = await connect(ms),
    t = (schema: string): ObjRef => ({ schema, name: 'rg_nx', kind: 'table' }),
    add = (h: H, schema: string, ...rows: Record<string, unknown>[]) =>
      h.m['data.changes']({ ds: h.ds, ref: t(schema), changes: rows.map((values) => ({ type: 'insert' as const, values: values as any })) })
  try {
    const run = async (def: string, ids: number[]) => {
      ok(await p.run(`drop table if exists rg_nx; create table rg_nx(id int generated by default as identity ${def} primary key, v text)`))
      await add(p, 'public', ...ids.map((id) => ({ id, v: 'x' })))
      return Number((await p.rows("insert into rg_nx(v) values ('n') returning id"))[0]![0])
    }
    assert.equal(await run('', [3, 7]), 8)
    assert.equal(await run('(increment -1 start with -1)', [-1, -5]), -6)
    assert.equal(await run('(maxvalue 50)', [10, 90]), 11)
    assert.equal(await run('(start with 100)', [5]), 100)
    // Text made from a sequence, and work on other tables, which must not hold this up.
    ok(
      await p.run(
        "drop table if exists rg_nx; create sequence rg_nx_s; create table rg_nx(id text primary key default 'INV' || nextval('rg_nx_s'), v text); alter sequence rg_nx_s owned by rg_nx.id"
      )
    )
    await add(p, 'public', { id: 'A', v: 'x' })
    assert.deepEqual(await p.rows('select id from rg_nx'), [['A']])
    ok(
      await p.run(
        'drop table if exists rg_nx, rg_ny, rg_nz; create table rg_nx(id serial primary key, v text); create table rg_ny(id serial, v text)'
      )
    )
    const o = await connect(pg)
    try {
      await o.m['tx.mode']({ ds: o.ds, session: 's', mode: 'manual' })
      ok(await o.run('drop table rg_ny'))
      await soon(
        add(p, 'public', { id: 5, v: 'x' }, { v: 'y' }).then(() => {}),
        4000
      )
      await soon(
        p.m['copy.start']({ from: { ds: p.ds, ref: t('public') }, to: { ds: p.ds, ref: { ...t('public'), name: 'rg_nz' } }, create: true })
          .then((j) => p.wait(j))
          .then((r) => assert.equal(r.error, undefined)),
        4000
      )
    } finally {
      await o.m['tx.finish']({ ds: o.ds, session: 's', how: 'rollback' })
      await o.service.stop()
    }
    // A type of one's own over a number, also two deep, and someone who may add rows but not read them.
    for (const how of ['add', 'load', 'copy'] as const) {
      ok(
        await p.run(
          'drop table if exists rg_nx, rg_nz; drop domain if exists rg_nd2; drop domain if exists rg_nd; create domain rg_nd as int; create domain rg_nd2 as rg_nd check (value > 0); create table rg_nx(id serial primary key, v text); alter table rg_nx alter id type rg_nd2'
        )
      )
      if (how === 'add') await add(p, 'public', { id: 1, v: 'x' }, { id: 6, v: 'x' })
      else if (how === 'load')
        await load(p, t('public'), {
          header: ['id', 'v'],
          rows: [
            ['1', 'x'],
            ['6', 'x']
          ]
        } as any)
      else {
        ok(await p.run("create table rg_nz(id int primary key, v text); insert into rg_nz values (1, 'x'), (6, 'x')"))
        assert.equal(
          (
            await p.wait(
              await p.m['copy.start']({
                from: { ds: p.ds, ref: { ...t('public'), name: 'rg_nz' } },
                to: { ds: p.ds, ref: t('public') },
                create: false
              })
            )
          ).error,
          undefined
        )
      }
      assert.deepEqual(await p.rows("insert into rg_nx(v) values ('n') returning id"), [[7]], how)
    }
    await p.run('drop owned by rg_nu')
    await p.run('drop role if exists rg_nu')
    ok(await p.run("create role rg_nu login password 'Rg_1'; grant insert on rg_nx to rg_nu; grant all on sequence rg_nx_id_seq to rg_nu"))
    const u = await connect({ ...pg, user: 'rg_nu' }, 'Rg_1')
    try {
      await add(u, 'public', { id: 20, v: 'u' })
      await load(u, t('public'), { header: ['id', 'v'], rows: [['21', 'u']] } as any)
      assert.deepEqual(await p.rows("select id from rg_nx where v = 'u' order by id"), [[20], [21]])
    } finally {
      await u.service.stop()
      await p.run('drop owned by rg_nu')
      await p.run('drop role if exists rg_nu')
    }
    // Both kinds of row at once.
    ok(await m.run('drop table if exists dbo.rg_nx; create table dbo.rg_nx(id int identity primary key, v varchar(9))'))
    await add(m, 'dbo', { v: 'a' }, { id: 40, v: 'b' }, { v: 'c' }, { id: 50, v: 'd' })
    assert.deepEqual(await m.rows('select id, v from dbo.rg_nx order by id'), [
      [1, 'a'],
      [40, 'b'],
      [41, 'c'],
      [50, 'd']
    ])
  } finally {
    await p.run('drop table if exists rg_nx, rg_ny, rg_nz; drop domain if exists rg_nd2; drop domain if exists rg_nd')
    await m.run('drop table if exists dbo.rg_nx')
    await p.service.stop()
    await m.service.stop()
  }
})
test('changing a column keeps the collation its text is in', async () => {
  for (const [src, make, end] of [
    [
      ms,
      "create table rg_col(id int primary key, c varchar(20) collate Chinese_Taiwan_Stroke_CI_AS null); insert into rg_col values (1, N'王小明')",
      'dbo'
    ],
    [
      my,
      "create table rg_col(id int primary key, c varchar(20) character set utf8mb4 collate utf8mb4_bin null) default charset latin1; insert into rg_col values (1, '王小明')",
      'app'
    ]
  ] as const) {
    const h = await connect(src),
      at = { schema: end }
    try {
      await h.run('drop table if exists rg_col', at)
      ok(await h.run(make, at))
      const read = async () => (await h.m['tree.table']({ ds: h.ds, ref: { ...at, name: 'rg_col', kind: 'table' } }))!,
        was = await read(),
        collation = was.columns[1]!.collation
      assert.ok(collation)
      const to = {
        ...was,
        columns: was.columns.map((c) => ({ ...c, was: c.name, ...(c.name === 'c' ? { nullable: false, type: 'varchar(30)' } : {}) }))
      }
      for (const s of alterTable(src.kind, was, to)) ok(await h.run(s, at))
      const now = (await read()).columns[1]!
      assert.deepEqual([now.collation, now.nullable, now.type], [collation, false, 'varchar(30)'])
      assert.deepEqual(await h.rows('select c from rg_col'), [['王小明']])
    } finally {
      await h.run('drop table if exists rg_col', at)
      await h.service.stop()
    }
  }
})
test('Oracle: text that grows while it is written out', async () => {
  const h = await connect(ora),
    v = `${String.fromCharCode(...Array.from({ length: 126 }, (_, i) => i + 1))}${'&\n'.repeat(1850)}`,
    ref: ObjRef = { schema: 'SYSTEM', name: 'RG_GR', kind: 'table' }
  try {
    await h.run('drop table SYSTEM.RG_GR purge')
    ok(await h.run('create table SYSTEM.RG_GR(ID number primary key, A varchar2(4000))'))
    await h.m['data.changes']({ ds: h.ds, ref, changes: [{ type: 'insert', values: { ID: 1, A: v } }] })
    const e = await h.wait(
      await h.m['export.start']({ ds: h.ds, name: 'd.sql', from: { type: 'table', ref }, options: { format: 'sql-insert', ref } })
    )
    assert.equal(e.error, undefined)
    const sql = Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 640000 })).data, 'base64').toString()
    ok(await h.run('delete from SYSTEM.RG_GR'))
    ok(await h.run(sql))
    assert.equal(await h.m['data.cell']({ ds: h.ds, ref, column: 'A', key: { ID: 1 } }), v)
  } finally {
    await h.run('drop table SYSTEM.RG_GR purge')
    await h.service.stop()
  }
})
