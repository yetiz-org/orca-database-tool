// Rows in a dump: every value as it was, whatever the client is set to, and all of them or none.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { DataSource, DbKind } from '../../src/shared/types.ts'
import { splitStatements } from '../../src/shared/split.ts'
import { start } from '../host.ts'
import { PW, at, connect } from './env.ts'

type Src = Partial<DataSource> & { kind: DbKind }
type H = Awaited<ReturnType<typeof connect>>
const pg: Src = { kind: 'postgres', ...at('postgres', 5432), user: 'postgres' },
  my: Src = { kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } },
  maria: Src = { ...my, kind: 'mariadb', ...at('mariadb', 3306) }
const ms: Src = { kind: 'sqlserver', ...at('mssql', 1433), user: 'sa', ssl: { mode: 'require' } },
  ora: Src = { kind: 'oracle', ...at('oracle', 1521), user: 'system', database: 'FREEPDB1' },
  crdb: Src = { kind: 'cockroachdb', ...at('cockroach', 26257), user: 'root' }
const all = async (h: H, l: string[], session = 's') => {
  for (const x of l) {
    const r = await h.run(x, { session })
    assert.equal(r.statements.find((s) => s.error)?.error, undefined, x)
  }
}
const job = async (h: Pick<H, 'm' | 'wait'> & { ds: string }, schema: string, empty: boolean, tables?: string[]) =>
  h.wait(
    await h.m['export.start']({
      ds: h.ds,
      name: 'd.sql',
      from: { type: 'dump', schema, ...(tables ? { tables } : {}), ddl: !empty, data: true, empty },
      options: { format: 'sql-insert' }
    })
  )
const dump = async (h: Parameters<typeof job>[0], schema: string, empty: boolean, tables?: string[]) => {
  const e = await job(h, schema, empty, tables)
  assert.equal(e.error, undefined)
  return Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 640000 })).data, 'base64').toString()
}
/** The way a client does that does not stop at errors, after what that client is set to. */
const replay = async (h: H, sql: string, set: string[] = []) => {
  const session = `r${Math.random()}`
  await all(h, set, session)
  const s = await h.run(sql, { session, keepGoing: true })
  return s.statements.filter((x) => x.error).map((x) => `${x.error} :: ${x.sql.slice(0, 200)}`)
}

for (const [name, src] of [
  ['MySQL', my],
  ['MariaDB', maria]
] as const) {
  test(`${name}: 0 in an auto-increment column, moments, odd dates and the mode of routines stay`, async () => {
    const h = await connect(src),
      S = 'dv_a',
      gone = ['drop database if exists dv_a', 'drop database if exists dv_b'],
      seen = (s = S) =>
        Promise.all([
          h.rows(`select id, n, d, unix_timestamp(t), unix_timestamp(u) from ${s}.a order by id`),
          h.rows(`select id, a from ${s}.b order by id`)
        ])
    try {
      await all(h, [
        ...gone,
        'create database dv_a',
        "create table dv_a.a(id int auto_increment primary key, n varchar(20), d date, t timestamp null, u timestamp not null default '2024-07-01 00:00:00')",
        'create table dv_a.b(id int primary key, a int, foreign key (a) references dv_a.a(id))'
      ])
      await all(
        h,
        [
          "set session sql_mode = 'NO_AUTO_VALUE_ON_ZERO,PIPES_AS_CONCAT'",
          "insert into dv_a.a(id, n, d, t) values (0, 'zero', '0000-00-00', '2024-07-01 12:00:00'), (5, 'a\\\\b', '2024-02-29', null)",
          'insert into dv_a.b values (1, 0)',
          "create function dv_a.f() returns varchar(9) deterministic return 'a' || 'b'",
          "create trigger dv_a.g before insert on dv_a.b for each row set new.id = new.id + length('a' || 'b') - 2"
        ],
        'odd'
      )
      const was = await seen(),
        far = ["set session sql_mode = 'ANSI_QUOTES,STRICT_TRANS_TABLES,NO_ZERO_DATE,NO_ZERO_IN_DATE'", "set session time_zone = '+08:00'"],
        build = await dump(h, S, false)
      await all(h, ['drop database dv_a', 'create database dv_a'])
      assert.deepEqual(await replay(h, build, far), [])
      assert.deepEqual(await seen(), was)
      assert.deepEqual(await h.rows('select dv_a.f()'), [['ab']])
      assert.deepEqual(
        await h
          .rows("select column_default from information_schema.columns where table_schema = 'dv_a' and column_name = 'u'")
          .then((r) => String(r[0]![0]).replaceAll("'", '')),
        '2024-07-01 00:00:00'
      )
      await all(h, ['drop trigger dv_a.g'])
      const refill = await dump(h, S, true)
      await all(h, ["update dv_a.a set n = 'x', t = null"])
      assert.deepEqual(await replay(h, refill, far), [])
      assert.deepEqual(await seen(), was)
      // The session goes on as it was.
      await all(h, far, 'after')
      await all(
        h,
        splitStatements(refill, src.kind).map((s) => s.text),
        'after'
      )
      const l = (await h.run('select @@time_zone, @@sql_mode', { session: 'after' })).statements[0]!
      assert.match(JSON.stringify((await h.m['result.page']({ id: l.result!.id, offset: 0, limit: 5 })).rows), /\+08:00.*ANSI_QUOTES/)
    } finally {
      for (const x of gone) await h.run(x)
      await h.service.stop()
    }
  })
  test(`${name}: copying, importing and comparing keep 0 and the moment`, async () => {
    const h = await connect(src),
      moments = (t: string) => h.rows(`select id, unix_timestamp(t) from dv_c.${t} order by id`)
    try {
      await all(h, [
        'drop database if exists dv_c',
        'create database dv_c',
        'create table dv_c.a(id int auto_increment primary key, t timestamp null)',
        'create table dv_c.b like dv_c.a'
      ])
      await all(
        h,
        [
          "set session sql_mode = 'NO_AUTO_VALUE_ON_ZERO'",
          "insert into dv_c.a values (0, '2024-07-01 12:00:00'), (3, '2024-01-01 00:00:00')"
        ],
        'odd'
      )
      const ref = (name: string) => ({ schema: 'dv_c', name, kind: 'table' as const }),
        was = await moments('a')
      for (const where of [undefined, 'id < 9']) {
        await all(h, ['delete from dv_c.b'])
        const s = await h.wait(
          await h.m['copy.start']({
            from: { ds: h.ds, ref: ref('a'), ...(where ? { where } : {}) },
            to: { ds: h.ds, ref: ref('b') },
            create: false
          })
        )
        assert.equal(s.error, undefined)
        assert.deepEqual(await moments('b'), was)
      }
      await all(h, ['delete from dv_c.b'])
      const o = await h.m['import.open']({ ds: h.ds, ref: ref('b'), columns: ['id'] })
      await h.m['import.rows']({ id: o.id, rows: [['0'], ['4']] })
      await h.m['import.close']({ id: o.id, commit: true })
      assert.deepEqual(await h.rows('select id from dv_c.b order by id'), [[0], [4]])
      await all(h, ['delete from dv_c.b'])
      const d = await h.wait(await h.m['datadiff.start']({ from: { ds: h.ds, ref: ref('a') }, to: { ds: h.ds, ref: ref('b') } }))
      assert.equal(d.error, undefined)
      const y = await h.wait(await h.m['datadiff.apply']({ id: (d.value as any).id, only: ['added'] }))
      assert.equal(y.error, undefined)
      assert.deepEqual(await moments('b'), was)
    } finally {
      await h.run('drop database if exists dv_c')
      await h.service.stop()
    }
  })
  test(`${name}: tables that cannot take rows back are not emptied`, async () => {
    const h = await connect(src)
    try {
      await all(h, [
        'drop database if exists dv_m',
        'create database dv_m',
        'create table dv_m.a(id int, n int) engine = InnoDB',
        'insert into dv_m.a values (1, 1), (2, 2)'
      ])
      const refill = await dump(h, 'dv_m', true)
      await all(h, ['alter table dv_m.a engine = MyISAM', 'alter table dv_m.a rename column n to m'])
      assert.match((await job(h, 'dv_m', true)).error ?? '', /a uses MyISAM/)
      const s = await h.run(refill, { session: 'x' })
      assert.match(s.statements.at(-1)!.error ?? '', /not InnoDB/)
      assert.deepEqual(await h.rows('select count(*) from dv_m.a'), [[2]])
    } finally {
      await h.run('drop database if exists dv_m')
      await h.service.stop()
    }
  })
}
test('an account that does not see every row or value gets no dump', async () => {
  const h = await connect(pg),
    gone = ['drop schema if exists dv_r cascade', 'drop role if exists dv_u']
  try {
    for (const x of gone) await h.run(x)
    await all(h, [
      `create role dv_u login password '${PW}'`,
      'create schema dv_r',
      'create table dv_r.d(id int, who text)',
      "insert into dv_r.d values (1, 'dv_u'), (2, 'x'), (3, 'y')",
      'grant usage on schema dv_r to dv_u',
      'grant select on dv_r.d to dv_u',
      'alter table dv_r.d enable row level security',
      'create policy p on dv_r.d using (who = current_user)'
    ])
    const u = await connect({ ...pg, user: 'dv_u', database: 'postgres' })
    try {
      for (const e of [true, false]) assert.match((await job(u, 'dv_r', e)).error ?? 'written', /^d: row-level security hides rows/)
    } finally {
      await u.service.stop()
    }
    assert.match(await dump(h, 'dv_r', true), /'y'/)
  } finally {
    for (const x of gone) await h.run(x)
    await h.service.stop()
  }
  const m = await connect(ms),
    away = [
      'drop security policy if exists dv_r.pol',
      'drop table if exists dv_r.d',
      'drop table if exists dv_r.k',
      'drop function if exists dv_r.f',
      'drop schema if exists dv_r',
      'drop user if exists dv_u',
      'drop login dv_u'
    ]
  try {
    for (const x of away) await m.run(x)
    await all(m, [
      'create schema dv_r',
      `create login dv_u with password = '${PW}'`,
      'create user dv_u for login dv_u',
      'create table dv_r.d(id int, who sysname)',
      "insert into dv_r.d values (1, 'dv_u'), (2, 'x')",
      "create table dv_r.k(id int, s varchar(20) masked with (function = 'default()'))",
      "insert into dv_r.k values (1, 'secret')",
      "create function dv_r.f(@w sysname) returns table with schemabinding as return select 1 ok where @w = user_name() or is_member('db_owner') = 1",
      'create security policy dv_r.pol add filter predicate dv_r.f(who) on dv_r.d',
      'grant select on schema::dv_r to dv_u'
    ])
    const u = await connect({ ...ms, user: 'dv_u' })
    try {
      for (const e of [true, false]) {
        assert.match((await job(u, 'dv_r', e, ['d'])).error ?? 'written', /^d: row-level security hides rows/)
        assert.match((await job(u, 'dv_r', e, ['k'])).error ?? 'written', /^k: the values of s are masked/)
      }
    } finally {
      await u.service.stop()
    }
    assert.match(await dump(m, 'dv_r', true), /'secret'/)
  } finally {
    for (const x of away) await m.run(x)
    await m.service.stop()
  }
  const o = await connect(ora),
    bye = ['drop user DV_R cascade']
  try {
    for (const x of bye) await o.run(x)
    await all(o, [
      `create user DV_R identified by "${PW}" quota unlimited on users`,
      'create table DV_R.D(ID number)',
      'insert into DV_R.D values (1)',
      "create function DV_R.F(s varchar2, t varchar2) return varchar2 as begin return 'ID > 1'; end;",
      "begin dbms_rls.add_policy('DV_R', 'D', 'P', 'DV_R', 'F'); end;"
    ])
    assert.match((await job(o, 'DV_R', true)).error ?? 'written', /^D: row-level security may hide rows/)
  } finally {
    for (const x of bye) await o.run(x)
    await o.service.stop()
  }
})
test('SQLite and Oracle: a client that goes on after an error changes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'odbt-dv-')),
    x = await start(),
    run = async (ds: string, sql: string, keepGoing = false) => {
      const s = await x.wait(
          await x.m['exec.start']({
            ds,
            session: 's',
            maxRows: 50,
            keepGoing,
            statements: splitStatements(sql, 'sqlite').map(({ text }) => ({ text }))
          })
        ),
        l = s.statements.at(-1)!
      if (!keepGoing) assert.equal(l.error ?? s.error, undefined, l.sql)
      return keepGoing
        ? s.statements.filter((y) => y.error).map((y) => y.error!)
        : l.result
          ? (await x.m['result.page']({ id: l.result.id, offset: 0, limit: 50 })).rows
          : []
    }
  const file = (empty: boolean) => dump({ m: x.m, wait: x.wait, ds: 'a' }, 'main', empty)
  try {
    for (const ds of ['a', 'b', 'c'])
      await x.m['ds.save']({ source: { id: ds, name: ds, kind: 'sqlite', file: join(dir, ds), options: { create: 'true' } } })
    await run(
      'a',
      "create table p(id integer primary key, n text); create table z(v int); create table log(t text); create trigger g after insert on p begin insert into log values ('in'); end; insert into p values (1, 'a'), (2, 'b'); insert into z values (1), (1); create virtual table ft using fts5(t); insert into ft values ('hello')"
    )
    const see = async (ds: string) => [
        await run(ds, 'select * from p'),
        await run(ds, 'select count(*) from z'),
        await run(ds, 'select * from log')
      ],
      was = await see('a'),
      build = await file(false),
      refill = await file(true)
    assert.match(build, /ft is a virtual table/)
    // The trigger does not count the rows a second time.
    await run('b', build)
    assert.deepEqual(await see('b'), was)
    assert.match(String(await run('b', build, true)), /already exists.*not every row was written/)
    assert.deepEqual(await see('b'), was)
    await run('b', refill)
    assert.deepEqual(await see('b'), was)
    for (const spoil of ['alter table z rename column v to w', 'drop table z']) {
      await run('b', spoil)
      const now = [await run('b', 'select * from p'), await run('b', 'select * from log')]
      assert.match(String(await run('b', refill, true)), /not every row was written/)
      assert.deepEqual([await run('b', 'select * from p'), await run('b', 'select * from log')], now)
      assert.deepEqual(await run('b', "select name from sqlite_master where type = 'trigger'"), [['g']])
    }
    assert.equal((await x.m['hello']()).transactions, 0)
  } finally {
    await x.service.stop()
    rmSync(dir, { recursive: true, force: true })
  }
  const h = await connect(ora),
    gone = 'drop user DV_O cascade'
  try {
    await h.run(gone)
    await all(h, [
      `create user DV_O identified by "${PW}" quota unlimited on users`,
      'create table DV_O.A(V number)',
      'create table DV_O.B(V number)',
      'insert into DV_O.A values (1)',
      'insert into DV_O.B values (2)'
    ])
    // In one transaction, as SQL*Plus does it.
    const build = await dump(h, 'DV_O', false),
      s = await h.run(build, { session: 'plus', keepGoing: true })
    assert.match(
      s.statements
        .filter((y) => y.error)
        .map((y) => y.error)
        .join(),
      /has 2 rows instead of 1/
    )
  } finally {
    await h.run(gone)
    await h.service.stop()
  }
})

/** Values as text, by the database itself. */
const TYPES: [string, Src, string | undefined, string, string[], string[], string[], string][] = [
  [
    'PostgreSQL',
    pg,
    undefined,
    'dv_t',
    ['drop schema if exists dv_t cascade', 'create schema dv_t'],
    [],
    [
      'create table dv_t.t(id int primary key, a numeric, b float8, c real, d bytea, e json, f jsonb, g text[], h int4range, i interval, j timestamptz, k time with time zone, l inet, m uuid, n bit(5), o point, p money, q xml, r tsvector, s bool, t char(5), u date)',
      String.raw`insert into dv_t.t values (1, 'NaN', 'Infinity', 1.1, '\x00ff', '{"a": 1.0}', '{"a": "\\"}', array['a,b', null, '"', 'null'], '[1,5)', '-1 day 2 hours', '2024-01-01 00:00:00.123456+08', '10:00+05:30', '::1/64', gen_random_uuid(), '10101', '(1.5,2)', 12.34, '<a>x</a>', 'a:1 b', false, 'ab', 'infinity'), (2, 12345678901234567890.123456789, 5e-324, 3.4e38, '', 'null', 'null', '{}', 'empty', '1 year 2 mons', '0044-03-15 12:00:00+00 BC', null, null, null, null, null, null, null, null, null, '', '-infinity')`
    ],
    'select t::text from dv_t.t order by id'
  ],
  [
    'CockroachDB',
    crdb,
    '',
    'dv_t',
    ['drop schema if exists dv_t cascade', 'create schema dv_t'],
    [],
    [
      'create table dv_t.t(id int primary key, a decimal, b float8, d bytes, f jsonb, g string[], i interval, j timestamptz, l inet, m uuid, s bool, u date, x int not visible)',
      String.raw`insert into dv_t.t(id, a, b, d, f, g, i, j, l, m, s, u, x) values (1, 1.50, 1e300, b'\x00\xff', '{"a": "\\"}', array['a,b', null], '-1 day 2 hours', '2024-01-01 00:00:00.123456+08', '::1', gen_random_uuid(), false, '2024-02-29', 9)`
    ],
    'select id, a::string, b::string, d::string, f::string, g::string, i::string, j::string, l::string, m::string, s, u::string, x from dv_t.t order by id'
  ],
  [
    'SQL Server',
    ms,
    undefined,
    'dv_t',
    ['drop table if exists dv_t.t', 'drop schema if exists dv_t', 'create schema dv_t'],
    ['set language British'],
    [
      'create table dv_t.t(id int primary key, a decimal(38,9), b float, c real, d varbinary(max), g geography, h hierarchyid, j datetimeoffset, k datetime, l datetime2, m uniqueidentifier, n bit, p money, q xml, t time, u date, v nvarchar(max), w smalldatetime)',
      `insert into dv_t.t values (1, 12345678901234567890123456789.123456789, 1e300, 1.1, 0x00ff, geography::Point(1, 2, 4326), '/1/2/', '2024-01-02 23:59:59.1234567 +08:00', '2024-07-01T12:00:00.123', '2024-07-01 12:00:00.1234567', newid(), 1, 922337203685477.5807, '<a>é</a>', '23:59:59.1234567', '0001-01-01', N'王''; --', '2024-07-01T12:00:00'), (2, null, 0.1, 3.4e38, 0x, null, null, null, null, null, null, 0, -0.0001, null, null, null, '', null)`
    ],
    'select id, convert(varchar(60), a), convert(varchar(40), b, 3), convert(varchar(40), c, 3), convert(varchar(99), d, 1), g.ToString(), h.ToString(), convert(varchar(40), j), convert(varchar(40), k, 126), convert(varchar(40), l, 126), convert(varchar(40), m), n, convert(varchar(40), p, 2), convert(nvarchar(99), q), convert(varchar(40), t), convert(varchar(40), u), v, convert(varchar(40), w, 126) from dv_t.t order by id'
  ],
  [
    'Oracle',
    ora,
    undefined,
    'DV_T',
    ['drop user DV_T cascade', `create user DV_T identified by "${PW}" quota unlimited on users`],
    ["alter session set nls_date_format = 'DD-MON-RR' nls_numeric_characters = ',.'"],
    [
      'create table DV_T.T(ID number primary key, X number invisible default 7 not null, A number, B binary_double, C binary_float, D raw(9), E clob, I interval day(3) to second(6), J interval year(3) to month, K date, L timestamp(9), M timestamp with time zone, N nvarchar2(20), O char(5), P blob)',
      "insert into DV_T.T(ID, X, A, B, C, D, E, I, J, K, L, M, N, O, P) values (1, 42, 1234567890123456789012345678.5, 1e300d, 1.5f, '00ff', 'it''s', interval '100 04:05:06.7' day(3) to second, interval '102-3' year(3) to month, to_date('2024-07-01 12:34:56', 'YYYY-MM-DD HH24:MI:SS'), timestamp '2024-01-01 00:00:00.123456789', timestamp '2024-01-01 00:00:00.5 +08:00', n'王', 'ab', hextoraw('00ff'))",
      "insert into DV_T.T(ID, X, B, C, I, J) values (2, 1, -binary_double_infinity, binary_float_nan, interval '-3 04:05:06.7' day to second, interval '-2-3' year to month)"
    ],
    "select ID, X, to_char(A, 'TM9'), to_char(B), to_char(C), rawtohex(D), to_char(E), to_char(I), to_char(J), to_char(K, 'YYYY-MM-DD HH24:MI:SS'), to_char(L, 'YYYY-MM-DD HH24:MI:SS.FF9'), to_char(M, 'YYYY-MM-DD HH24:MI:SS.FF9 TZH:TZM'), N, O, rawtohex(dbms_lob.substr(P, 9)) from DV_T.T order by ID"
  ],
  ...(
    [
      ['MySQL', my],
      ['MariaDB', maria]
    ] as const
  ).map(([n, s]): [string, Src, undefined, string, string[], string[], string[], string] => [
    n,
    s,
    undefined,
    'dv_t',
    ['drop database if exists dv_t', 'create database dv_t'],
    ["set session time_zone = '-05:00'"],
    [
      'create table dv_t.t(id int primary key, a decimal(40,10), b double, d varbinary(9), e json, f bit(5), g geometry, h set("a","b"), i enum("x","y"), j datetime(6), k timestamp(6) null, l time(3), m year, n bool, o char(5), p blob, q bigint unsigned, x int invisible)',
      String.raw`insert into dv_t.t(id, a, b, d, e, f, g, h, i, j, k, l, m, n, o, p, q, x) values (1, 123456789012345678901234567890.0123456789, 1.7e308, x'00ff', '{"a": "\\\\"}', b'10101', st_geomfromtext('point(1 2)'), 'a,b', 'y', '2024-01-01 00:00:00.123456', '2024-07-01 12:00:00.5', '-838:59:59', 2024, 1, 'ab', x'', 18446744073709551615, 42)`
    ],
    'select id, a, b, hex(d), e, bin(f), st_astext(g), h, i, j, unix_timestamp(k), l, m, n, o, hex(p), q, x from dv_t.t'
  ])
]
for (const [name, src, pw, S, fresh, set, make, seen] of TYPES)
  test(`${name}: values of every type come back the same`, async () => {
    const h = await connect(src, pw)
    try {
      for (const x of fresh) await h.run(x)
      await all(h, make)
      const was = await h.rows(seen),
        build = await dump(h, S, false),
        refill = await dump(h, S, true)
      assert.deepEqual(await replay(h, refill, set), [])
      assert.deepEqual(await h.rows(seen), was, 'refilled')
      for (const x of fresh) await h.run(x)
      assert.deepEqual(await replay(h, build, set), [])
      assert.deepEqual(await h.rows(seen), was, 'made again')
    } finally {
      await h.run(fresh[0]!)
      if (name === 'SQL Server') await h.run('drop schema if exists dv_t')
      await h.service.stop()
    }
  })
