import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type Account, createAccount, dropAccount, grant, recompile, setPassword, toggles, toggleTrigger } from '../../src/shared/admin.ts'
import { qualify } from '../../src/shared/dialects.ts'
import { parseGeo } from '../../src/shared/geo.ts'
import type { DataSource, DbKind, ObjRef } from '../../src/shared/types.ts'
import { PW, at, connect, ok } from './env.ts'

type Src = Partial<DataSource> & { kind: DbKind }
const S: Record<string, [Src, string?]> = {
  postgres: [{ kind: 'postgres', ...at('postgres', 5432), user: 'postgres' }],
  cockroachdb: [{ kind: 'cockroachdb', ...at('cockroach', 26257), user: 'root' }, ''],
  mysql: [{ kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } }],
  mariadb: [{ kind: 'mariadb', ...at('mariadb', 3306), user: 'root', ssl: { mode: 'prefer' } }],
  sqlserver: [{ kind: 'sqlserver', ...at('mssql', 1433), user: 'sa', ssl: { mode: 'require' } }],
  oracle: [{ kind: 'oracle', ...at('oracle', 1521), user: 'system', database: 'FREEPDB1' }],
  clickhouse: [{ kind: 'clickhouse', ...at('clickhouse', 8123), user: 'default' }],
  mongodb: [{ kind: 'mongodb', ...at('mongo', 27017), user: 'root' }]
}
type H = Awaited<ReturnType<typeof connect>>
const open = (k: string) => connect(S[k]![0], S[k]![1]),
  all = async (h: H, sql: string[]) => {
    for (const x of sql) ok(await h.run(x))
  },
  up = (k: string, s: string) => (k === 'oracle' ? s.toUpperCase() : s)
const SCHEMA: Record<string, string> = {
  postgres: 'public',
  cockroachdb: 'public',
  mysql: 'app',
  mariadb: 'app',
  sqlserver: 'dbo',
  oracle: 'SYSTEM',
  clickhouse: 'default'
}

for (const k of Object.keys(SCHEMA))
  test(`${k}: users, passwords and permissions`, async () => {
    const h = await open(k),
      kind = k as DbKind,
      name = up(k, `ft_${k}`),
      role = up(k, `ft_r_${k}`),
      schema = SCHEMA[k]!,
      table = up(k, 'ft_acl'),
      insecure = k === 'cockroachdb',
      a = { name, host: '%', password: insecure ? '' : 'Ab1!xyzxyz', login: true },
      id = { ds: h.ds }
    const find = async (n: string): Promise<Account | undefined> => (await h.m['accounts.list'](id)).find((x) => x.name === n)
    try {
      for (const n of [name, role]) {
        const x = await find(n)
        if (x)
          await all(
            h,
            dropAccount(kind, x).filter((q) => !/ROLE|LOGIN/.test(q) || true)
          )
      }
      await h.run(`drop table ${qualify(kind, { schema, name: table })}`)
      ok(
        await h.run(
          `create table ${qualify(kind, { schema, name: table })} (id int${k === 'clickhouse' ? ') engine = MergeTree order by id' : ')'}`
        )
      )
      await all(h, createAccount(kind, a))
      await all(h, createAccount(kind, { name: role, password: '', login: false }))
      const user = (await find(name))!,
        r = (await find(role))!
      assert.equal(user.login, true)
      assert.equal(r.login, false)
      assert.equal(user.host, ['mysql', 'mariadb'].includes(k) ? '%' : undefined)
      await all(h, grant(kind, true, ['SELECT', 'INSERT'], { schema, table }, user))
      let g = (await h.m['accounts.grants']({ ...id, account: user })).join('\n')
      assert.match(g, /SELECT/)
      assert.match(g, new RegExp(table, 'i'))
      assert.match(g, /INSERT/)
      await all(h, grant(kind, false, ['INSERT'], { schema, table }, user))
      g = (await h.m['accounts.grants']({ ...id, account: user })).join('\n')
      assert.match(g, /SELECT/)
      assert.doesNotMatch(g, /INSERT/)
      if (!insecure) {
        await all(h, setPassword(kind, user, 'Zz9!newnew'))
        const src = { ...(await h.m.hello()).sources[0]!, id: 'u', user: name }
        assert.ok((await h.m['ds.test']({ source: src, secrets: { password: 'Zz9!newnew' } })).version)
        await assert.rejects(h.m['ds.test']({ source: src, secrets: { password: a.password } }))
      }
      await all(h, grant(kind, false, ['SELECT'], { schema, table }, user))
      if (k === 'cockroachdb') await h.run(`revoke all on schema public from ${name}`)
      await all(h, dropAccount(kind, user))
      await all(h, dropAccount(kind, r))
      assert.equal(await find(name), undefined)
      assert.equal(await find(role), undefined)
      ok(await h.run(`drop table ${qualify(kind, { schema, name: table })}`))
      assert.ok(!JSON.stringify(await h.m['history.list']()).includes('newnew'))
    } finally {
      await h.service.stop()
    }
  })
test('mongodb lists its users', async () => {
  const h = await open('mongodb')
  try {
    const u = (await h.m['accounts.list']({ ds: h.ds })).find((x) => x.name === 'root')!
    assert.deepEqual([u.host, u.notes], ['admin', ['root@admin']])
  } finally {
    await h.service.stop()
  }
})

const TRG: Record<string, [string[], (on: string) => string]> = {
  postgres: [
    [
      'create or replace function public.ft_f() returns trigger language plpgsql as $$ begin new.v := 9; return new; end $$',
      'create trigger ft_g before insert on public.ft_t for each row execute function public.ft_f()'
    ],
    () => "select tgenabled::text from pg_trigger where tgname = 'ft_g'"
  ],
  sqlserver: [
    ['create trigger dbo.ft_g on dbo.ft_t after insert as update dbo.ft_t set v = 9 where id in (select id from inserted)'],
    () => "select case is_disabled when 1 then 'D' else 'O' end from sys.triggers where name = 'ft_g'"
  ],
  oracle: [
    ['create or replace trigger SYSTEM.FT_G before insert on SYSTEM.FT_T for each row begin :new.V := 9; end;'],
    () => "select case status when 'DISABLED' then 'D' else 'O' end from user_triggers where trigger_name = 'FT_G'"
  ]
}
for (const [k, [make, state]] of Object.entries(TRG))
  test(`${k}: triggers and constraints off and on, usages, recompile`, async () => {
    const h = await open(k),
      kind = k as DbKind,
      s = SCHEMA[k]!,
      n = (x: string) => up(k, x),
      q = (x: string) => qualify(kind, { schema: s, name: n(x) }),
      as = k === 'oracle' ? '' : 'as'
    try {
      for (const x of [`drop view ${q('ft_v')}`, `drop table ${q('ft_c')}`, `drop table ${q('ft_t')}`]) await h.run(x)
      await all(h, [
        `create table ${q('ft_t')} (id int primary key, v int)`.replace(/\b(id|v)\b(?= int)/g, (x) =>
          k === 'oracle' ? x.toUpperCase() : x
        ),
        `create table ${q('ft_c')} (id int primary key, p int, constraint ft_fk foreign key (p) references ${q('ft_t')} (id))`,
        `create view ${q('ft_v')} as select id from ${q('ft_t')} ${as === '' ? '' : ''}`,
        ...make
      ])
      const ref: ObjRef = { schema: s, name: n('ft_t'), kind: 'table' },
        info = (await h.m['tree.table']({ ds: h.ds, ref }))!,
        child = (await h.m['tree.table']({ ds: h.ds, ref: { ...ref, name: n('ft_c') } }))!,
        g: ObjRef = { schema: s, name: n('ft_g'), kind: 'trigger', detail: n('ft_t') },
        now = async () => (await h.rows(state('')))[0]![0]
      const sw = (what: string, on: boolean, t = info) => toggles(kind, t).find((x) => x.what === what && x.on === on)?.sql
      await all(h, sw('triggers', false)!)
      assert.equal(await now(), 'D')
      await all(h, sw('triggers', true)!)
      assert.equal(await now(), 'O')
      await all(h, toggleTrigger(kind, g, false)!)
      assert.equal(await now(), 'D')
      await all(h, toggleTrigger(kind, g, true)!)
      assert.equal(await now(), 'O')
      if (sw('constraints', false, child)) {
        await all(h, sw('constraints', false, child)!)
        ok(await h.run(`insert into ${q('ft_c')} values (1, 99)`))
        ok(await h.run(`delete from ${q('ft_c')}`))
        await all(h, sw('constraints', true, child)!)
        assert.ok((await h.run(`insert into ${q('ft_c')} values (1, 99)`)).statements[0]!.error)
      }
      const u = await h.wait(await h.m['usages.start']({ ds: h.ds, schema: s, name: n('ft_t') }))
      assert.equal(u.error, undefined)
      const hits = (u.value as { ref: ObjRef; how: string }[]).map((x) => `${x.how} ${x.ref.kind} ${x.ref.name.toLowerCase()}`)
      for (const x of ['fk table ft_c', 'code view ft_v', 'code trigger ft_g']) assert.ok(hits.includes(x), `${x} in ${hits}`)
      const rc = recompile(kind, { schema: s, name: n('ft_v'), kind: 'view' })
      if (rc) await all(h, rc)
      if (k !== 'postgres') await all(h, recompile(kind, g)!)
      for (const x of [`drop view ${q('ft_v')}`, `drop table ${q('ft_c')}`, `drop table ${q('ft_t')}`]) ok(await h.run(x))
    } finally {
      await h.service.stop()
    }
  })

test('compare rows: the same database, another one, and making them equal', async () => {
  const h = await open('postgres'),
    my = await open('mysql'),
    ms = await open('sqlserver')
  const run = async (p: Parameters<H['m']['datadiff.start']>[0]) => {
    const s = await h.wait(await h.m['datadiff.start'](p))
    assert.equal(s.error, undefined)
    return s.value as { id: string; same: number; added: number; changed: number; removed: number; key: string[]; skipped: string[] }
  }
  const sync = async (id: string, only: ('added' | 'changed' | 'removed')[] = ['added', 'changed', 'removed']) => {
    const s = await h.wait(await h.m['datadiff.apply']({ id, only }))
    assert.equal(s.error, undefined)
    return s.value as { changes: number }
  }
  try {
    for (const x of [my, ms])
      await h.m['ds.save']({ source: { ...(await x.m.hello()).sources[0]!, id: x === my ? 'my' : 'ms' }, secrets: { password: PW } })
    const A: ObjRef = { schema: 'public', name: 'ft_a', kind: 'table' },
      B: ObjRef = { ...A, name: 'ft_b' },
      body =
        '(id int primary key, name varchar(40) unique, amount numeric(12,4), at timestamp(3), ok boolean, j jsonb, bin bytea, extra_a int)'
    await all(h, [
      'drop table if exists public.ft_a',
      'drop table if exists public.ft_b',
      `create table public.ft_a ${body}`,
      `create table public.ft_b ${body.replace('extra_a', 'extra_b')}`,
      `insert into public.ft_a select i, 'n' || i, i * 1.5, timestamp '2024-01-01' + i * interval '1 hour', i % 2 = 0, '{"a": [1, 2]}', '\\x00ff' from generate_series(1, 1500) i`,
      'insert into public.ft_b select id, name, amount, at, ok, j, bin from public.ft_a where id > 10',
      "update public.ft_b set amount = 0, name = 'x' || id where id between 11 and 13",
      "insert into public.ft_b(id, name) values (9001, 'n1'), (9002, 'n2')"
    ])
    const p = { from: { ds: h.ds, ref: A }, to: { ds: h.ds, ref: B } },
      d = await run(p)
    assert.deepEqual([d.same, d.added, d.changed, d.removed, d.key, d.skipped.sort()], [1487, 10, 3, 2, ['id'], ['extra_a', 'extra_b']])
    const page = await h.m['datadiff.page']({ id: d.id, only: ['changed'], offset: 0, limit: 10 })
    assert.equal(page.total, 3)
    assert.deepEqual(page.rows[0]!.at!.length, 2)
    assert.equal(
      (await h.m['datadiff.sql']({ id: d.id, only: ['removed'], limit: 1 })).sql[0],
      'DELETE FROM "public"."ft_b" WHERE "id" = 9001'
    )
    // Unique names move from the rows that go to the rows that come.
    assert.deepEqual(await sync(d.id), { changes: 15 })
    const again = await run(p)
    assert.deepEqual([again.same, again.added, again.changed, again.removed], [1500, 0, 0, 0])
    await assert.rejects(h.m['datadiff.page']({ id: d.id, only: ['added'], offset: 0, limit: 1 }), /no longer/)
    const f = await run({ from: { ...p.from, where: 'id <= 100' }, to: { ...p.to, where: 'id <= 100' }, key: ['name'] })
    assert.deepEqual([f.same, f.key], [100, ['name']])
    const bad = await h.wait(await h.m['datadiff.start']({ ...p, key: ['ok'] }))
    assert.match(bad.error!, /not unique/)
    // Another kind of database spells values its own way: that is no difference.
    ok(await my.run('drop table if exists app.ft_m'))
    ok(
      await my.run(
        'create table app.ft_m(ID int primary key, name varchar(40), amount decimal(20,6), at datetime(6), ok tinyint(1), j json, bin varbinary(20))'
      )
    )
    const M: ObjRef = { schema: 'app', name: 'ft_m', kind: 'table' }
    const m = await run({ from: { ds: h.ds, ref: A }, to: { ds: 'my', ref: M } })
    assert.equal(m.added, 1500)
    await sync(m.id)
    const m2 = await run({ from: { ds: h.ds, ref: A }, to: { ds: 'my', ref: M } })
    assert.deepEqual([m2.same, m2.added, m2.changed, m2.removed], [1500, 0, 0, 0])
    const back = await run({ from: { ds: 'my', ref: M }, to: { ds: h.ds, ref: A } })
    assert.equal(back.same, 1500)
    // Identity columns take the source's own numbers.
    ok(await ms.run('drop table if exists dbo.ft_s'))
    ok(await ms.run('create table dbo.ft_s(id int identity primary key, name nvarchar(40), amount decimal(12,4))'))
    const T: ObjRef = { schema: 'dbo', name: 'ft_s', kind: 'table' },
      i = await run({ from: { ds: h.ds, ref: A, where: 'id in (5, 700)' }, to: { ds: 'ms', ref: T } })
    await sync(i.id)
    assert.deepEqual(await ms.rows('select id, name from dbo.ft_s order by id'), [
      [5, 'n5'],
      [700, 'n700']
    ])
    ok(await ms.run('drop table dbo.ft_s'))
    ok(await my.run('drop table app.ft_m'))
    await all(h, ['drop table public.ft_a', 'drop table public.ft_b'])
  } finally {
    for (const x of [h, my, ms]) await x.service.stop()
  }
})
test('geometry from real databases, and a template export', async () => {
  for (const k of ['mysql', 'mariadb']) {
    const h = await open(k)
    try {
      const r = (
        await h.rows(
          "select ST_GeomFromText('POLYGON((0 0, 4 0, 4 4, 0 0))', 4326), ST_GeomFromText('POINT(1 2)'), ST_AsGeoJSON(ST_GeomFromText('LINESTRING(0 0, 1 1)')), ST_AsText(ST_GeomFromText('POINT(1 2)'))"
        )
      )[0]!
      assert.deepEqual(
        r.map((v) => parseGeo(v as string)?.shapes[0]!.type),
        ['area', 'point', 'line', 'point']
      )
      assert.equal(parseGeo(r[0] as string)!.srid, 4326)
    } finally {
      await h.service.stop()
    }
  }
  const h = await open('postgres')
  try {
    const s = await h.wait(
      await h.m['export.start']({
        ds: h.ds,
        name: 'x.txt',
        from: { type: 'sql', sql: "select i as id, 'a\"' || i as v from generate_series(1, 3) i" },
        options: { format: 'template', template: { head: '[', row: '{${id}:${v|json}}', between: ',\\n', foot: ']' } }
      })
    )
    assert.equal(s.error, undefined)
    assert.equal(
      Buffer.from((await h.m['file.read']({ id: (s.value as any).file, offset: 0, length: 1000 })).data, 'base64').toString(),
      '[{1:"a\\"1"},\n{2:"a\\"2"},\n{3:"a\\"3"}]'
    )
    const bad = await h.wait(
      await h.m['export.start']({
        ds: h.ds,
        name: 'x.txt',
        from: { type: 'sql', sql: 'select 1 as a' },
        options: { format: 'template', template: { head: '', row: '${b}', between: '', foot: '' } }
      })
    )
    assert.match(bad.error!, /b, which is not a column/)
  } finally {
    await h.service.stop()
  }
})
