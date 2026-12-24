import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ColumnMap } from '../../src/shared/types.ts'
import type { Part } from '../../src/shared/sqlgen.ts'
import { PW, at, connect, ok } from './env.ts'

const MY = { kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } } as const,
  PG = { kind: 'postgres', ...at('postgres', 5432), user: 'postgres' } as const,
  MS = { kind: 'sqlserver', ...at('mssql', 1433), user: 'sa', database: 'tempdb', ssl: { mode: 'require' } } as const,
  ALL: Part[] = ['indexes', 'foreignKeys', 'checks', 'triggers', 'views', 'routines']
type H = Awaited<ReturnType<typeof connect>>
/** `h` gets the other data source too. */
const beside = async (h: H, source: object): Promise<string> =>
  (await h.m['ds.save']({ source: { ...source, id: '', name: 'other' } as any, secrets: { password: PW } })).source.id
const done = async (h: H, job: string) => {
  const s = await h.wait(job)
  assert.equal(s.error, undefined)
  return s.value as { rows: number; tables: number; left: string[]; failed: string[] }
}
const t = (schema: string, name: string) => ({ schema, name, kind: 'table' as const })
const SHOP = [
  'drop database if exists cp_a',
  'drop database if exists cp_b',
  'create database cp_a',
  'create database cp_b',
  "create table cp_a.kind(id smallint unsigned primary key, label varchar(20) not null, unique key label(label)) comment 'Kinds'",
  "create table cp_a.item(id int unsigned auto_increment primary key, kind smallint unsigned, name varchar(40) not null comment 'What it is called', price decimal(12,3), weight double, on_sale tinyint(1) not null default 0, tags set('a','b'), big bigint unsigned, made datetime(3), note text, key name(name), key two(kind, price), fulltext key words(note), constraint of_kind foreign key (kind) references cp_a.kind(id) on delete set null, constraint cheap check (price < 1000))",
  'create table cp_a.log(id int auto_increment primary key, what varchar(40))',
  'create trigger cp_a.item_log after insert on cp_a.item for each row insert into log(what) values (new.name)',
  'create view cp_a.priced as select id, name, price from cp_a.item where price is not null',
  'create view cp_a.cheap_ones as select id from cp_a.priced where price < 5',
  'create view cp_a.logs as select what from cp_a.log',
  'create function cp_a.twice(x int) returns int deterministic return x * 2',
  "insert into cp_a.kind values (1, 'tool'), (65535, 'toy')",
  "insert into cp_a.item values (7, 1, 'saw', 12.345, 1e300, 1, 'a,b', 18446744073709551615, '2024-02-03 04:05:06.789', 'x'), (9, null, 'top', null, null, 0, '', 0, null, null)"
]

test('MySQL to PostgreSQL: types, numbers, indexes and keys go along; the rest is named', async () => {
  const h = await connect(MY),
    pg = await connect(PG),
    to = await beside(h, PG)
  try {
    for (const s of SHOP) ok(await h.run(s))
    ok(await pg.run('drop schema if exists cp_a cascade; create schema cp_a; create table cp_a.there(id int, title text)'))
    const plan = await h.m['copy.plan']({
      from: { ds: h.ds, ref: t('cp_a', 'item') },
      to: { ds: to, ref: t('cp_a', 'item') },
      create: true
    })
    assert.deepEqual(
      plan.columns.map((c) => [c.name, c.near, c.key]),
      [
        ['id', 'bigint', true],
        ['kind', 'integer', false],
        ['name', 'varchar(40)', false],
        ['price', 'numeric(12, 3)', false],
        ['weight', 'double precision', false],
        ['on_sale', 'smallint', false],
        ['tags', 'varchar(255)', false],
        ['big', 'numeric(20)', false],
        ['made', 'timestamp', false],
        ['note', 'text', false]
      ]
    )
    assert.deepEqual(plan.count, { indexes: 3, foreignKeys: 1, checks: 1, triggers: 1 })
    const r = await done(
      h,
      await h.m['copy.schema']({ from: { ds: h.ds, schema: 'cp_a' }, to: { ds: to, schema: 'cp_a' }, make: false, data: true })
    )
    assert.deepEqual(
      [r.tables, r.failed, r.left.sort()],
      [3, [], ['cheap_ones', 'item.cheap', 'item.words', 'item_log', 'logs', 'priced', 'twice'].sort()]
    )
    assert.deepEqual(
      await pg.rows('select id, name, price::text, weight, on_sale, tags, big::text, made::text from cp_a.item order by id'),
      [
        [7, 'saw', '12.345', 1e300, 1, 'a,b', '18446744073709551615', '2024-02-03 04:05:06.789'],
        [9, 'top', null, null, 0, '', '0', null]
      ]
    )
    assert.deepEqual(
      await pg.rows("select indexname from pg_indexes where schemaname = 'cp_a' and indexname not like '%pkey' order by 1"),
      [['item_name'], ['item_two'], ['kind_label']]
    )
    ok(await pg.run("insert into cp_a.item(name, on_sale) values ('next', 0)"))
    assert.deepEqual(await pg.rows("select id from cp_a.item where name = 'next'"), [[10]], 'numbers go on')
    assert.deepEqual(await pg.rows("select obj_description('cp_a.kind'::regclass), col_description('cp_a.item'::regclass, 3)"), [
      ['Kinds', 'What it is called']
    ])

    // One table, its columns as chosen.
    const columns: ColumnMap[] = [
      { from: 'id', to: 'item_id' },
      { from: 'kind', to: 'kind_id' },
      { from: 'name', to: 'title', type: 'text' },
      { from: 'on_sale', to: 'on_sale', type: 'boolean' }
    ]
    const one = await done(
      h,
      await h.m['copy.start']({
        from: { ds: h.ds, ref: t('cp_a', 'item') },
        to: { ds: to, ref: t('cp_a', 'product') },
        create: true,
        columns,
        parts: ['indexes', 'foreignKeys']
      })
    )
    // The index over a column that stayed behind is told, not made.
    assert.deepEqual(one, { rows: 2, left: ['item.two', 'item.words', 'item.cheap', 'item_log', 'cheap_ones', 'priced'], failed: [] })
    assert.deepEqual(await pg.rows('select * from cp_a.product order by 1'), [
      [7, 1, 'saw', true],
      [9, null, 'top', false]
    ])
    ok(await pg.run('delete from cp_a.kind where id = 1'))
    assert.deepEqual(
      await pg.rows('select (select kind from cp_a.item where id = 7), (select kind_id from cp_a.product where item_id = 7)'),
      [[null, null]],
      'the keys do what they did'
    )
    // Into a table that is there: only where a column was chosen for it.
    const into = { from: { ds: h.ds, ref: t('cp_a', 'item') }, to: { ds: to, ref: t('cp_a', 'there') }, create: false }
    const p = await h.m['copy.plan'](into)
    assert.deepEqual(
      [p.columns.slice(0, 3).map((c) => c.to), p.there!.map((c) => c.name)],
      [
        ['id', '', ''],
        ['id', 'title']
      ]
    )
    await done(
      h,
      await h.m['copy.start']({
        ...into,
        columns: [
          { from: 'id', to: 'id' },
          { from: 'name', to: 'title' }
        ]
      })
    )
    assert.deepEqual(await pg.rows('select * from cp_a.there order by 1'), [
      [7, 'saw'],
      [9, 'top']
    ])
  } finally {
    await pg.run('drop schema if exists cp_a cascade')
    await pg.service.stop()
    await h.run('drop database if exists cp_a; drop database if exists cp_b')
    await h.service.stop()
  }
})

test('MySQL to MySQL: all of it, a part of it, and beside the old table', async () => {
  const h = await connect(MY)
  const names = async (what: string, schema: string) => {
    const [col, from, own] = {
      index: ['index_name', 'statistics', 'table_schema'],
      key: ['constraint_name', 'referential_constraints', 'constraint_schema'],
      check: ['constraint_name', 'check_constraints', 'constraint_schema'],
      trigger: ['trigger_name', 'triggers', 'trigger_schema'],
      view: ['table_name', 'views', 'table_schema'],
      routine: ['routine_name', 'routines', 'routine_schema']
    }[what]!
    return (
      await h.rows(`select distinct ${col} from information_schema.${from} where ${own} = '${schema}' and ${col} <> 'PRIMARY' order by 1`)
    ).map((r) => r[0])
  }
  const all = async (schema: string) =>
      Object.fromEntries(
        await Promise.all(['index', 'key', 'check', 'trigger', 'view', 'routine'].map(async (w) => [w, await names(w, schema)] as const))
      ),
    one = async (name: string, to: ReturnType<typeof t>, parts: Part[]) =>
      done(h, await h.m['copy.start']({ from: { ds: h.ds, ref: t('cp_a', name) }, to: { ds: h.ds, ref: to }, create: true, parts })),
    clear = async () => {
      for (const s of ['drop database cp_b', 'create database cp_b']) ok(await h.run(s))
    }
  try {
    for (const s of SHOP) ok(await h.run(s))
    // What it refers to is not there: the rows are, and the key is told.
    let r = await one('item', t('cp_b', 'item'), ALL)
    assert.equal(r.rows, 2)
    assert.equal(r.failed.length, 1)
    assert.match(r.failed[0]!, /of_kind[\s\S]*-- /)
    assert.deepEqual((await all('cp_b'))['key'], [])
    await clear()
    r = await one('kind', t('cp_b', 'kind'), ALL)
    assert.deepEqual(r, { rows: 2, left: [], failed: [] })
    r = await one('item', t('cp_b', 'item'), ALL)
    assert.deepEqual(r, { rows: 2, left: [], failed: [] })
    assert.deepEqual(await all('cp_b'), {
      index: ['label', 'name', 'of_kind', 'two', 'words'].filter((n) => n !== 'of_kind'),
      key: ['of_kind'],
      check: ['cheap'],
      trigger: ['item_log'],
      view: ['cheap_ones', 'priced'],
      routine: []
    })
    assert.deepEqual(await h.rows('select id from cp_b.priced'), [[7]])
    // Next to the old one, under another name.
    r = await one('item', t('cp_a', 'item2'), ALL)
    assert.deepEqual([r.failed, r.left.sort()], [[], ['cheap_ones', 'item_log', 'priced']])
    assert.deepEqual(await names('key', 'cp_a'), ['item2_of_kind', 'of_kind'])
    assert.deepEqual(await names('check', 'cp_a'), ['cheap', 'item2_cheap'])
    ok(await h.run('drop table cp_a.item2'))
    // Only what was asked for.
    await clear()
    const some = async (parts: Part[]) =>
      done(
        h,
        await h.m['copy.schema']({ from: { ds: h.ds, schema: 'cp_a' }, to: { ds: h.ds, schema: 'cp_b' }, make: false, data: true, parts })
      )
    assert.deepEqual((await some(['indexes'])).failed, [])
    assert.deepEqual(await all('cp_b'), {
      index: ['label', 'name', 'two', 'words'],
      key: [],
      check: [],
      trigger: [],
      view: [],
      routine: []
    })
    await clear()
    r = await some(ALL.filter((p) => p !== 'routines'))
    assert.deepEqual([r.failed, r.left], [[], ['twice']])
    assert.deepEqual(await names('view', 'cp_b'), ['cheap_ones', 'logs', 'priced'])
    assert.deepEqual(await names('trigger', 'cp_b'), ['item_log'])
  } finally {
    await h.run('drop database if exists cp_a; drop database if exists cp_b')
    await h.service.stop()
  }
})

test('PostgreSQL to others, and to itself with other columns', async () => {
  const h = await connect(PG),
    my = await connect(MY),
    ms = await connect(MS),
    toMy = await beside(h, MY),
    toMs = await beside(h, MS),
    toLite = (await h.m['ds.save']({ source: { id: '', name: 'lite', kind: 'sqlite', file: ':memory:' } as any })).source.id
  const make = [
    'drop schema if exists cp_s cascade; drop schema if exists cp_t cascade; create schema cp_s; create schema cp_t',
    'create table cp_s.a(id serial primary key, code uuid not null unique, name varchar(30), ok boolean, at timestamptz, n numeric(10,2), check (n > 0))',
    'create table cp_s.b(id bigint generated by default as identity primary key, a int references cp_s.a on delete cascade, long text, t time)',
    'create index low on cp_s.a(lower(name))',
    'create index plain on cp_s.b(a, id)',
    'create index longs on cp_s.b(long)',
    'create function cp_s.up() returns trigger language plpgsql as $$ begin new.name := upper(new.name); return new; end $$',
    'create trigger loud before insert on cp_s.a for each row execute function cp_s.up()',
    'create materialized view cp_s.m as select id, name from cp_s.a',
    "insert into cp_s.a(code, name, ok, at, n) values ('00000000-0000-0000-0000-0000000000aa', 'x', true, '2024-05-06 07:08:09+02', 1.5)",
    "insert into cp_s.b(a, long, t) values (1, 'words', '10:11:12')"
  ]
  try {
    for (const s of make) ok(await h.run(s))
    ok(await my.run('drop database if exists cp_s; create database cp_s'))
    ok(
      await ms.run("if schema_id('cp_s') is not null begin drop table if exists cp_s.b; drop table if exists cp_s.a; drop schema cp_s end")
    )
    ok(await ms.run('create schema cp_s'))
    const from = { ds: h.ds, schema: 'cp_s' },
      left = ['a.a_n_check', 'a.low', 'loud', 'm', 'up']
    let r = await done(h, await h.m['copy.schema']({ from, to: { ds: toMy, schema: 'cp_s' }, make: false, data: true }))
    // MySQL has no index over a text without a length.
    assert.deepEqual([r.left.sort(), r.failed.length], [left, 1])
    assert.match(r.failed[0]!, /longs/)
    assert.deepEqual(await my.rows('select id, code, name, ok, n from cp_s.a'), [
      [1, '00000000-0000-0000-0000-0000000000aa', 'X', 1, '1.50']
    ])
    assert.deepEqual(await my.rows('select id, a, `long`, t from cp_s.b'), [[1, 1, 'words', '10:11:12.000000']])
    assert.deepEqual(await my.rows("select delete_rule from information_schema.referential_constraints where constraint_schema = 'cp_s'"), [
      ['CASCADE']
    ])
    r = await done(h, await h.m['copy.schema']({ from, to: { ds: toMs, schema: 'cp_s' }, make: false, data: true }))
    assert.deepEqual([r.left.sort(), r.failed.length], [left, 1])
    assert.deepEqual(await ms.rows('select id, lower(convert(varchar(40), code)), name, ok from cp_s.a'), [
      [1, '00000000-0000-0000-0000-0000000000aa', 'X', true]
    ])
    assert.deepEqual(await ms.rows("select count(*) from sys.foreign_keys where schema_name(schema_id) = 'cp_s'"), [[1]])
    // To its own kind with one column under another name: what still fits goes along.
    r = await done(
      h,
      await h.m['copy.start']({ from: { ds: h.ds, ref: t('cp_s', 'a') }, to: { ds: h.ds, ref: t('cp_t', 'a') }, create: true, parts: ALL })
    )
    assert.deepEqual([r.rows, r.left], [1, []])
    assert.deepEqual(r.failed, [], 'the function of the trigger is found where it is, or the trigger is told')
    r = await done(
      h,
      await h.m['copy.start']({
        from: { ds: h.ds, ref: t('cp_s', 'a') },
        to: { ds: h.ds, ref: t('cp_t', 'a2') },
        create: true,
        columns: ['id', 'code', 'name'].map((n) => ({ from: n, to: n === 'name' ? 'title' : n })),
        parts: ALL
      })
    )
    assert.deepEqual([r.rows, r.left.sort(), r.failed], [1, ['a.a_n_check', 'a.low', 'loud', 'm'], []])
    assert.deepEqual(await h.rows("select count(*) from pg_constraint where conrelid = 'cp_t.a2'::regclass and contype = 'u'"), [[1]])
  } finally {
    await ms.run('drop table if exists cp_s.b; drop table if exists cp_s.a; drop schema if exists cp_s')
    await my.run('drop database if exists cp_s')
    await h.run('drop schema if exists cp_s cascade; drop schema if exists cp_t cascade')
    for (const x of [ms, my, h]) await x.service.stop()
    void toLite
  }
})

test('PostgreSQL: a type someone made, and views or functions left out', async () => {
  const h = await connect(PG)
  const go = async (parts: Part[]) => {
    ok(await h.run('drop schema if exists cp_v cascade; create schema cp_v'))
    return done(
      h,
      await h.m['copy.schema']({ from: { ds: h.ds, schema: 'cp_u' }, to: { ds: h.ds, schema: 'cp_v' }, make: false, data: true, parts })
    )
  }
  const kinds = async () => [
    await h.rows("select typname from pg_type where typnamespace = 'cp_v'::regnamespace and typtype = 'e'"),
    await h.rows("select table_name from information_schema.views where table_schema = 'cp_v'"),
    await h.rows("select proname from pg_proc where pronamespace = 'cp_v'::regnamespace"),
    await h.rows("select tgname from pg_trigger where tgrelid = 'cp_v.a'::regclass and not tgisinternal"),
    await h.rows('select id, how::text from cp_v.a'),
    await h.rows(
      "select format_type(atttypid, null), pg_get_expr(adbin, adrelid) from pg_attribute join pg_attrdef on adrelid = attrelid and adnum = attnum where attrelid = 'cp_v.a'::regclass and attname = 'how'"
    )
  ]
  try {
    for (const s of [
      'drop schema if exists cp_u cascade; create schema cp_u',
      "create type cp_u.mood as enum ('good', 'bad')",
      "create table cp_u.a(id serial primary key, how cp_u.mood not null default 'good', check (how <> 'bad'::cp_u.mood or id > 0))",
      'create view cp_u.v as select id from cp_u.a',
      'create function cp_u.f() returns trigger language plpgsql as $$ begin return new; end $$',
      'create trigger g before insert on cp_u.a for each row execute function cp_u.f()',
      "insert into cp_u.a(how) values ('bad')"
    ])
      ok(await h.run(s))
    const how = [['cp_v.mood', "'good'::cp_v.mood"]]
    assert.deepEqual(
      [await go(ALL), await kinds()],
      [{ tables: 1, left: [], failed: [] }, [[['mood']], [['v']], [['f']], [['g']], [[1, 'bad']], how]]
    )
    let r = await go(ALL.filter((p) => p !== 'views'))
    assert.deepEqual([r.left, r.failed, await kinds()], [['v'], [], [[['mood']], [], [['f']], [['g']], [[1, 'bad']], how]])
    // The function goes with the trigger that calls it.
    r = await go(ALL.filter((p) => p !== 'routines'))
    assert.deepEqual([r.left, r.failed, await kinds()], [[], [], [[['mood']], [['v']], [['f']], [['g']], [[1, 'bad']], how]])
    r = await go(['indexes'])
    assert.deepEqual([r.left.sort(), r.failed, (await kinds()).slice(0, 5)], [['f', 'g', 'v'], [], [[['mood']], [], [], [], [[1, 'bad']]]])
    // One table by itself, into a schema that has nothing.
    ok(await h.run('drop schema cp_v cascade; create schema cp_v'))
    const one = await done(
      h,
      await h.m['copy.start']({ from: { ds: h.ds, ref: t('cp_u', 'a') }, to: { ds: h.ds, ref: t('cp_v', 'a') }, create: true, parts: ALL })
    )
    assert.deepEqual([one, await kinds()], [{ rows: 1, left: [], failed: [] }, [[['mood']], [['v']], [['f']], [['g']], [[1, 'bad']], how]])
  } finally {
    await h.run('drop schema if exists cp_u cascade; drop schema if exists cp_v cascade')
    await h.service.stop()
  }
})

test('any relational database to any other', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'odbt-cp-')),
    lite = join(dir, 'a.db')
  writeFileSync(lite, '')
  const OR = { kind: 'oracle', ...at('oracle', 1521), user: 'app', database: 'FREEPDB1' } as const
  const sides = [
    { source: MY, schema: 'cp_x', auto: 'int auto_increment', num: 'decimal(9,2)', when: 'datetime', day: 'date', text: 'varchar(30)' },
    {
      source: PG,
      schema: 'cp_x',
      auto: 'int generated by default as identity',
      num: 'numeric(9,2)',
      when: 'timestamp',
      day: 'date',
      text: 'varchar(30)'
    },
    { source: MS, schema: 'cp_x', auto: 'int identity', num: 'decimal(9,2)', when: 'datetime2(0)', day: 'date', text: 'nvarchar(30)' },
    {
      source: OR,
      schema: 'APP',
      auto: 'number(9) generated by default as identity',
      num: 'number(9,2)',
      when: 'timestamp(0)',
      day: 'date',
      text: 'varchar2(30 char)'
    },
    {
      source: { kind: 'sqlite', file: lite } as const,
      schema: 'main',
      auto: 'integer',
      num: 'numeric(9,2)',
      when: 'text',
      day: 'text',
      text: 'varchar(30)'
    }
  ]
  const hs = await Promise.all(sides.map((s) => connect(s.source as Parameters<typeof connect>[0]))),
    drop = async (i: number, name: string) => {
      for (const x of ['KID', 'PAR']) await hs[i]!.run(`drop table ${sides[i]!.schema}.${name}${x}`)
    },
    fold = (i: number, s: string) => (sides[i]!.source.kind === 'oracle' ? s.toUpperCase() : s.toLowerCase())
  try {
    for (const [i, s] of sides.entries()) {
      const h = hs[i]!
      if (s.source.kind === 'mysql') ok(await h.run('drop database if exists cp_x; create database cp_x'))
      if (s.source.kind === 'postgres') ok(await h.run('drop schema if exists cp_x cascade; create schema cp_x'))
      if (s.source.kind === 'sqlserver') {
        for (const o of ['', 'c0', 'c1', 'c2', 'c3', 'c4']) await drop(i, o)
        await h.run('create schema cp_x')
      }
      const n = (x: string) => `${s.schema}.${fold(i, x)}`
      if (s.source.kind === 'oracle') await drop(i, '')
      ok(
        await h.run(
          `create table ${n('par')}(id ${s.auto} ${s.source.kind === 'sqlite' ? 'primary key autoincrement' : 'primary key'}, name ${s.text} not null, price ${s.num}, made ${s.when}, born ${s.day})`
        )
      )
      ok(
        await h.run(
          `create table ${n('kid')}(id int primary key, par_id ${s.source.kind === 'oracle' ? 'number(9)' : 'int'}, constraint kid_par foreign key (par_id) references ${s.source.kind === 'sqlite' ? 'par' : n('par')}(id))`
        )
      )
      ok(
        await h.run(
          `create unique index ${s.source.kind === 'sqlite' ? 'main.' : ''}par_name on ${s.source.kind === 'sqlite' ? 'par' : n('par')}(name)`
        )
      )
      const d = (x: string) => (s.source.kind === 'oracle' ? `${x.length > 10 ? 'timestamp' : 'date'} '${x}'` : `'${x}'`)
      ok(
        await h.run(
          `insert into ${n('par')}(name, price, made, born) values ('Zoë', 12.5, ${d('2024-02-03 04:05:06')}, ${d('2024-02-03')})`
        )
      )
      ok(await h.run(`insert into ${n('par')}(name) values ('two')`))
      ok(await h.run(`insert into ${n('kid')} values (5, 2)`))
      await h.run('commit')
    }
    for (const [a, from] of sides.entries())
      for (const [b, to] of sides.entries()) {
        if (a === b) continue
        const what = `${from.source.kind} to ${to.source.kind}`,
          h = hs[a]!,
          other = (await h.m['ds.save']({ source: { ...to.source, id: '', name: what } as any, secrets: { password: PW } })).source.id
        if (to.source.kind === 'mysql') ok(await hs[b]!.run('drop database if exists cp_y; create database cp_y'))
        else if (to.source.kind === 'postgres') ok(await hs[b]!.run('drop schema if exists cp_y cascade; create schema cp_y'))
        const place = to.source.kind === 'mysql' || to.source.kind === 'postgres' ? 'cp_y' : to.schema,
          pre = place === 'cp_y' ? '' : `c${a}`,
          open_ = from.source.kind === 'sqlite' && /^(mysql|sqlserver)$/.test(to.source.kind)
        for (const x of ['par', 'kid']) {
          const r = await done(
            h,
            await h.m['copy.start']({
              from: { ds: h.ds, ref: t(from.schema, fold(a, x)) },
              to: { ds: other, ref: t(place, fold(b, pre + x)) },
              create: true,
              parts: ['indexes', 'foreignKeys']
            })
          )
          // Under another name in the same schema the key looks for the table it knew.
          assert.deepEqual([r.rows, r.left, r.failed.filter((f) => !/par/i.test(f))], [x === 'par' ? 2 : 1, [], []], what)
          // Texts of SQLite have no limit, and these two have no index over such.
          if (x === 'par') assert.equal(r.failed.length, open_ ? 1 : 0, what)
        }
        const at_ = `${place}.${fold(b, pre + 'par')}`,
          [row] = await hs[b]!.rows(
            `select ${['id', 'name', 'price', 'made', 'born'].map((c) => (from.source.kind === 'oracle' || to.source.kind === 'oracle' ? c1(c, from.source.kind, to.source.kind) : c)).join(', ')} from ${at_} order by 1`
          )
        assert.deepEqual([Number(row![0]), row![1], Number(row![2])], [1, 'Zoë', 12.5], what)
        assert.match(String(row![3]), /^2024-02-03[ T]04:05:06/, what)
        assert.match(String(row![4]), /^2024-02-03/, what)
        ok(await hs[b]!.run(`insert into ${at_}(${c1('name', from.source.kind, to.source.kind)}) values ('three')`))
        const again = await hs[b]!.run(`insert into ${at_}(${c1('name', from.source.kind, to.source.kind)}) values ('two')`)
        if (!open_) assert.match(again.statements[0]!.error ?? '', /unique|duplicate/i, `${what}: the index is unique`)
        if (pre) await drop(b, pre)
      }
  } finally {
    for (const i of [2, 3]) for (const o of ['', 'c0', 'c1', 'c2', 'c3', 'c4']) await drop(i, o)
    await hs[0]!.run('drop database if exists cp_x; drop database if exists cp_y')
    await hs[1]!.run('drop schema if exists cp_x cascade; drop schema if exists cp_y cascade')
    await hs[2]!.run('drop schema if exists cp_x')
    for (const h of hs) await h.service.stop()
    rmSync(dir, { recursive: true })
  }
})
/** Names keep the case they had. */
const c1 = (n: string, from: string, to: string) =>
  from === 'oracle' ? (to === 'mysql' ? n : `"${n.toUpperCase()}"`) : to === 'oracle' ? `"${n}"` : n

test('what cannot be the same elsewhere is kept as well as it can be, or told', async () => {
  const h = await connect(PG),
    my = await connect(MY),
    toMy = await beside(h, MY),
    toMongo = await beside(h, { kind: 'mongodb', ...at('mongo', 27017), user: 'root', options: { authSource: 'admin' } }),
    from = { ds: h.ds, ref: t('cp_o', 'a') }
  try {
    for (const s of [
      'drop schema if exists cp_o cascade; create schema cp_o',
      'create table cp_o.a(x int, id int generated by default as identity, l numeric[], d double precision[], n numeric, twice int generated always as (x * 2) stored, check (x > 0), primary key (x, id))',
      `comment on column cp_o.a.n is '${'c'.repeat(3000)}'`,
      `comment on table cp_o.a is '${'t'.repeat(3000)}'`,
      "insert into cp_o.a(x, l, d, n) values (1, '{1.5,2}', '{3}', 1.123456789012345)"
    ])
      ok(await h.run(s))
    ok(await my.run('drop database if exists cp_o; create database cp_o'))
    const to = { ds: toMy, ref: t('cp_o', 'a') },
      plan = await h.m['copy.plan']({ from, to, create: true })
    assert.deepEqual(
      plan.columns.map((c) => c.near),
      ['int', 'int', 'longtext', 'longtext', 'decimal(65,30)', 'int']
    )
    // Without x there is no key, and MySQL numbers only what is one.
    const r = await done(
      h,
      await h.m['copy.start']({ from, to, create: true, parts: ALL, columns: ['id', 'l', 'n', 'twice'].map((n) => ({ from: n, to: n })) })
    )
    assert.deepEqual(r, { rows: 1, left: ['a.PRIMARY KEY', 'a.id AUTO_INCREMENT', 'a.twice = (x * 2)', 'a.a_x_check'], failed: [] })
    assert.deepEqual(await my.rows('select id, l, n + 0e0, twice from cp_o.a'), [[1, '{1.5,2}', 1.123456789012345, 2]])
    assert.deepEqual(
      await my.rows(
        "select length(table_comment) < 1100, table_comment like '%…' from information_schema.tables where table_schema = 'cp_o'"
      ),
      [[1, 1]]
    )
    // Rows without a fixed shape take every column, also where there are none yet.
    const doc = { ds: toMongo, ref: { schema: 'cp_o', name: 'a', kind: 'collection' as const } },
      p = await h.m['copy.plan']({ from, to: doc, create: false })
    assert.deepEqual([p.there, p.free], [undefined, true])
    assert.equal((await done(h, await h.m['copy.start']({ from, to: doc, create: false }))).rows, 1)
  } finally {
    const m = await connect({ kind: 'mongodb', ...at('mongo', 27017), user: 'root', options: { authSource: 'admin' } } as Parameters<
      typeof connect
    >[0])
    await m.run('db.dropDatabase()', { schema: 'cp_o' }).catch(() => {})
    await m.service.stop()
    await my.run('drop database if exists cp_o')
    await h.run('drop schema if exists cp_o cascade')
    for (const x of [my, h]) await x.service.stop()
  }
})

test('the row number of SQL Server goes along as bytes; a comment is not cut within a character', async () => {
  const h = await connect(MS),
    my = await connect(MY),
    toMy = await beside(h, MY)
  try {
    ok(await my.run('drop database if exists cp_r; create database cp_r'))
    ok(
      await h.run(
        'drop table if exists dbo.cp_r, dbo.cp_r2; create table dbo.cp_r(id int primary key, v rowversion); insert into dbo.cp_r(id) values (1)'
      )
    )
    ok(
      await h.run(
        `exec sp_addextendedproperty 'MS_Description', N'${'c'.repeat(998)}😀${'c'.repeat(9)}', 'SCHEMA', 'dbo', 'TABLE', 'cp_r', 'COLUMN', 'id'`
      )
    )
    const what = { from: { ds: h.ds, ref: t('dbo', 'cp_r') }, to: { ds: toMy, ref: t('cp_r', 'r') }, create: true, parts: ALL }
    assert.deepEqual(await done(h, await h.m['copy.start'](what)), { rows: 1, left: ['cp_r.v timestamp'], failed: [] })
    const near = { ...what, to: { ds: h.ds, ref: t('dbo', 'cp_r2') } }
    assert.deepEqual(await done(h, await h.m['copy.start'](near)), { rows: 1, left: [], failed: [] })
    assert.deepEqual(await h.rows('select count(*) from dbo.cp_r2 where v is not null'), [[1]])
    // With a type of its own it takes what the old one holds.
    const columns = [
      { from: 'id', to: 'id' },
      { from: 'v', to: 'v', type: 'binary(8)' }
    ]
    ok(await h.run('drop table dbo.cp_r2'))
    assert.equal((await done(h, await h.m['copy.start']({ ...near, columns }))).rows, 1)
    assert.deepEqual(await h.rows('select count(*) from dbo.cp_r a join dbo.cp_r2 b on convert(binary(8), a.v) = b.v'), [[1]])
    const [[old]] = (await h.rows('select convert(varchar(18), convert(binary(8), v), 1) from dbo.cp_r')) as [[string]]
    assert.deepEqual(await my.rows("select concat('0x', hex(v)) from cp_r.r"), [[old]])
    const [[note]] = (await my.rows(
      "select column_comment from information_schema.columns where table_schema = 'cp_r' and column_name = 'id'"
    )) as [[string]]
    assert.equal(note, `${'c'.repeat(998)}…`)
  } finally {
    await h.run('drop table if exists dbo.cp_r, dbo.cp_r2')
    await my.run('drop database if exists cp_r')
    for (const x of [my, h]) await x.service.stop()
  }
})
