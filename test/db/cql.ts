import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { createAccount, dropAccount, grant, setPassword } from '../../src/shared/admin.ts'
import { alterTable, createTable } from '../../src/shared/sqlgen.ts'
import type { Cell, ObjRef, TableInfo } from '../../src/shared/types.ts'
import { PW, at, connect, ok } from './env.ts'

/** What every version of Cassandra has to do. `login`: the server asks who is there. */
export function cassandraSuite(name: string, host: string, major: 3 | 4 | 5, login: boolean): void {
  describe(name, { concurrency: false }, () => {
    const src = { kind: 'cassandra' as const, ...at(host, 9042), ...(login ? { user: 'cassandra' } : {}) },
      table = (n: string, schema = 'odbt_c'): ObjRef => ({ schema, name: n, kind: 'table' })
    let h: Awaited<ReturnType<typeof connect>>
    const info = async (n: string, schema?: string): Promise<TableInfo> => (await h.m['tree.table']({ ds: h.ds, ref: table(n, schema) }))!,
      all = async (...l: string[]) => {
        for (const s of l) ok(await h.run(s))
      }
    const page = async (n: string, o: { where?: string; orderBy?: string } = {}) => {
      const p = await h.m['data.page']({ ds: h.ds, ref: table(n), offset: 0, limit: 50, ...o })
      return p.rows.map((r) => Object.fromEntries(p.columns.map((c, i) => [c.name, r[i]!])))
    }
    before(async () => {
      h = await connect(src, login ? 'cassandra' : '')
      for (const k of ['odbt_c', 'odbt_d']) {
        await h.run(`DROP KEYSPACE IF EXISTS ${k}`)
        ok(await h.run(`CREATE KEYSPACE ${k} WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}`))
      }
      await all(
        `CREATE TYPE odbt_c."Addr" (street text, "No" int)`,
        'CREATE TYPE odbt_c.person (name text, home frozen<"Addr">)',
        `CREATE TABLE odbt_c.t (a int, b text, c int, d timestamp, s text static, name text, m map<text, int>, "get" text, keys text, PRIMARY KEY ((a, b), c, d)) WITH CLUSTERING ORDER BY (c DESC, d ASC) AND comment = 'it''s' AND default_time_to_live = 864000`,
        'CREATE INDEX t_name ON odbt_c.t (name)',
        'CREATE INDEX t_keys ON odbt_c.t (keys(m))',
        'CREATE INDEX "T_Get" ON odbt_c.t ("get")',
        'CREATE TABLE odbt_c.base (id int PRIMARY KEY, v text, w int)',
        'CREATE MATERIALIZED VIEW odbt_c.by_v AS SELECT id, v, w FROM odbt_c.base WHERE v IS NOT NULL AND id IS NOT NULL PRIMARY KEY (v, id) WITH CLUSTERING ORDER BY (id DESC)',
        'CREATE FUNCTION odbt_c.twice(x int) CALLED ON NULL INPUT RETURNS int LANGUAGE java AS $$ return x == null ? null : x * 2; $$',
        'CREATE FUNCTION odbt_c.twice(x text) RETURNS NULL ON NULL INPUT RETURNS text LANGUAGE java AS $$ return x + x; $$',
        'CREATE FUNCTION odbt_c.plus(s int, x int) CALLED ON NULL INPUT RETURNS int LANGUAGE java AS $$ return s + (x == null ? 0 : x); $$',
        'CREATE AGGREGATE odbt_c.total(int) SFUNC plus STYPE int INITCOND 0'
      )
    })
    after(async () => {
      for (const k of ['odbt_c', 'odbt_d']) await h.run(`DROP KEYSPACE IF EXISTS ${k}`)
      await h.service.stop()
    })

    test('structure', async () => {
      const t = await info('t')
      assert.deepEqual(
        [t.primaryKey!.columns, t.partition, t.clustering, t.comment, t.suffix],
        [['a', 'b', 'c', 'd'], 2, 'c DESC, d ASC'.replace(/\b[cd]\b/g, '"$&"'), "it's", 'default_time_to_live = 864000']
      )
      assert.deepEqual(t.columns.find((c) => c.name === 's')!.type, 'text static')
      assert.deepEqual(t.indexes.map((i) => [i.name, i.columns, !!i.def]).sort(), [
        ['T_Get', ['get'], false],
        ['t_keys', ['m'], true],
        ['t_name', ['name'], false]
      ])
      const o = await h.m['tree.objects']({ ds: h.ds, schema: 'odbt_c' })
      assert.deepEqual(o.map((x) => [x.kind, x.name, x.detail ?? '']).sort(), [
        ['aggregate', 'total', 'int'],
        ['function', 'plus', 'int, int'],
        ['function', 'twice', 'int'],
        ['function', 'twice', 'text'],
        ['matview', 'by_v', ''],
        ['table', 'base', ''],
        ['table', 't', ''],
        ['type', 'Addr', ''],
        ['type', 'person', '']
      ])
      const v = await info('by_v')
      assert.deepEqual([v.kind, v.primaryKey!.columns], ['matview', ['v', 'id']])
      const text = await h.m.ddl({ ds: h.ds, ref: { ...table('twice'), kind: 'function', detail: 'text' } })
      assert.match(text, /x \+ x/)
      assert.doesNotMatch(text, /x \* 2/)
      const s = (await h.m['tree.schemas']({ ds: h.ds })).map((x) => x.name)
      assert.equal(s.includes('system_views'), major >= 4)
      if (major >= 4) {
        assert.ok((await h.m['tree.objects']({ ds: h.ds, schema: 'system_views' })).some((x) => x.name === 'clients'))
        assert.ok((await h.m['data.page']({ ds: h.ds, ref: table('clients', 'system_views'), offset: 0, limit: 5 })).rows.length)
      }
      const u = await h.wait(await h.m['usages.start']({ ds: h.ds, schema: 'odbt_c', name: 'Addr' }))
      assert.deepEqual(
        (u.value as any[]).map((x) => x.ref.name),
        ['person']
      )
    })
    test('a dump makes the same keyspace again', async () => {
      await all(
        "INSERT INTO odbt_c.base (id, v, w) VALUES (1, 'it''s', 5)",
        "INSERT INTO odbt_c.t (a, b, c, d, s, name, m, \"get\") VALUES (1, 'x', 2, '2024-02-29 12:34:56.123+0000', 'st', '王', {'k': 1}, 'g')"
      )
      const was = [await info('t'), await info('base'), await info('by_v')],
        had = [await page('t'), await page('base'), await page('by_v')],
        from = { type: 'dump' as const, schema: 'odbt_c', ddl: true, data: true, empty: false }
      const e = await h.wait(await h.m['export.start']({ ds: h.ds, name: 'x.cql', from, options: { format: 'sql-insert' } }))
      assert.equal(e.error, undefined)
      const sql = Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 600000 })).data, 'base64').toString()
      await all('DROP KEYSPACE odbt_c', "CREATE KEYSPACE odbt_c WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}")
      ok(await h.run(sql, { schema: 'odbt_c' }))
      assert.deepEqual([await info('t'), await info('base'), await info('by_v')], was)
      assert.deepEqual([await page('t'), await page('base')], had.slice(0, 2))
      // The server fills a view in its own time.
      for (let i = 0; i < 50 && !(await page('by_v')).length; i++) await new Promise((r) => setTimeout(r, 200))
      assert.deepEqual(await page('by_v'), had[2])
      assert.deepEqual(await h.rows('SELECT odbt_c.twice(w), odbt_c.twice(v), odbt_c.total(w) FROM odbt_c.base'), [[10, "it'sit's", 5]])
    })
    test('a dump of types within types, counters, and partitions without rows', async () => {
      await all(
        'DROP KEYSPACE IF EXISTS "OdbtMix"',
        "CREATE KEYSPACE \"OdbtMix\" WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}",
        'CREATE TYPE "OdbtMix".zz (n int)',
        'CREATE TYPE "OdbtMix"."M m" (z frozen<zz>)',
        'CREATE TYPE "OdbtMix".aa ("M m" int, l list<frozen<"M m">>, "q""x" text)',
        'CREATE TABLE "OdbtMix".deep (id int PRIMARY KEY, a frozen<aa>)',
        `INSERT INTO "OdbtMix".deep (id, a) VALUES (1, {"M m": 1, l: [{z: {n: 2}}], "q""x": 'y'})`,
        'CREATE TABLE "OdbtMix".hits (p text, k int, n counter, "N2" counter, s counter static, PRIMARY KEY (p, k))',
        ...[
          'n = n + 5, "N2" = "N2" - 3 WHERE p = \'it\'\'s\' AND k = 1',
          "n = n + 9007199254740993 WHERE p = 'it''s' AND k = 2",
          "s = s + 7 WHERE p = 'it''s'",
          "s = s + 4 WHERE p = 'only'"
        ].map((x) => `UPDATE "OdbtMix".hits SET ${x}`),
        'CREATE TABLE "OdbtMix".st (p int, k int, s text static, v double, f float, PRIMARY KEY (p, k))',
        `INSERT INTO "OdbtMix".st (p, s) VALUES (1, 'alone')`,
        'INSERT INTO "OdbtMix".st (p, k, v, f) VALUES (2, 1, NaN, -Infinity)'
      )
      const w = await connect({ ...src, database: 'OdbtMix' }, login ? 'cassandra' : ''),
        tables = ['deep', 'hits', 'st'],
        read = async (from = w) =>
          Promise.all(tables.map(async (t) => (await from.rows(`SELECT * FROM "OdbtMix".${t}`)).map((r) => JSON.stringify(r)).sort()))
      try {
        assert.deepEqual(await w.rows('SELECT id FROM deep'), [[1]])
        assert.ok((await w.m['tree.schemas']({ ds: w.ds })).find((x) => x.name === 'OdbtMix')!.current)
        const quoted = await connect({ ...src, database: '"OdbtMix"' }, login ? 'cassandra' : '')
        try {
          assert.deepEqual(await quoted.rows('SELECT id FROM deep'), [[1]])
        } finally {
          await quoted.service.stop()
        }
        const had = await read()
        assert.ok(
          had[1]!.some((r) => r.includes('9007199254740993')) && had[2]!.some((r) => r.includes('NaN') && r.includes('-Infinity')),
          JSON.stringify(had)
        )
        const e = await w.wait(
          await w.m['export.start']({
            ds: w.ds,
            name: 'x.cql',
            from: { type: 'dump', schema: 'OdbtMix', ddl: true, data: true, empty: false },
            options: { format: 'sql-insert' }
          })
        )
        assert.equal(e.error, undefined)
        const sql = Buffer.from(
          (await w.m['file.read']({ id: (e.value as any).file, offset: 0, length: 600000 })).data,
          'base64'
        ).toString()
        const c = await w.wait(
          await w.m['copy.start']({
            from: { ds: w.ds, ref: table('hits', 'OdbtMix') },
            to: { ds: w.ds, ref: table('hits2', 'OdbtMix') },
            create: true
          })
        )
        assert.equal(c.error, undefined)
        assert.deepEqual((await w.rows('SELECT * FROM hits2')).map((r) => JSON.stringify(r)).sort(), had[1])
        await all(
          'DROP KEYSPACE "OdbtMix"',
          "CREATE KEYSPACE \"OdbtMix\" WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}"
        )
        ok(await h.run(sql))
        assert.deepEqual(await read(h), had)
      } finally {
        await w.service.stop()
        await h.run('DROP KEYSPACE IF EXISTS "OdbtMix"')
      }
    })
    test('every type goes in and comes back', async () => {
      const uuid = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
        v: Record<string, [string, Cell]> = {
          ti: ['tinyint', -128],
          si: ['smallint', 32767],
          bi: ['bigint', '9223372036854775807'],
          vi: ['varint', '123456789012345678901234567890'],
          de: ['decimal', '1.10'],
          fl: ['float', 1.5],
          du: ['double', 1e-7],
          asci: ['ascii', "a'b"],
          tx: ['text', '王小明\n;--'],
          bo: ['boolean', false],
          bl: ['blob', '0x00ff'],
          em: ['blob', '0x'],
          ine: ['inet', '10.1.2.3'],
          dat: ['date', '1969-12-31'],
          tim: ['time', '23:59:59.999999999'],
          ts: ['timestamp', '1969-12-31 23:59:59.999'],
          uu: ['uuid', uuid],
          tu: ['timeuuid', '50554d6e-29bb-11e5-b345-feff819cdc9f'],
          dr: ['duration', '1mo2d3h'],
          li: ['list<text>', "['x', 'it''s']"],
          se: ['set<int>', '{1, 2}'],
          ma: ['map<text, timestamp>', "{'k': '2024-01-02 03:04:05'}"],
          tup: ['tuple<int, text>', "(1, 'z')"],
          ad: ['frozen<odbt_c."Addr">', '{street: \'Main\', "No": 7}'],
          pe: ['odbt_c.person', "{name: 'Zoë', home: {street: 'x', \"No\": 1}}"],
          ne: ['map<text, frozen<list<int>>>', "{'a': [1, 2]}"],
          ...(major === 5 ? { ve: ['vector<float, 3>', '[1.5, 2, -3]'] as [string, Cell] } : {})
        }
      await all(
        `CREATE TABLE odbt_c.every (id int PRIMARY KEY, ${Object.entries(v)
          .map(([n, [t]]) => `${n} ${t}`)
          .join(', ')})`
      )
      const values = Object.fromEntries(Object.entries(v).map(([n, [, x]]) => [n, x]))
      await h.m['data.changes']({
        ds: h.ds,
        ref: table('every'),
        changes: [
          { type: 'insert', values: { id: 1, ...values } },
          { type: 'insert', values: { id: 2 } },
          { type: 'update', key: { id: 2 }, values }
        ]
      })
      const l = await page('every')
      for (const n of [1, 2])
        assert.deepEqual(
          l.find((r) => r['id'] === n),
          { id: n, ...values }
        )
      // The same through a file, a copy and a filter.
      const e = await h.wait(
        await h.m['export.start']({
          ds: h.ds,
          name: 'x',
          from: { type: 'table', ref: table('every') },
          options: { format: 'sql-insert', ref: table('every2') }
        })
      )
      assert.equal(e.error, undefined)
      const sql = Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 600000 })).data, 'base64').toString()
      for (const s of createTable('cassandra', { ...(await info('every')), name: 'every2' })) ok(await h.run(s))
      ok(await h.run(sql))
      assert.deepEqual(
        (await page('every2')).find((r) => r['id'] === 2),
        { id: 2, ...values }
      )
      const c = await h.wait(
        await h.m['copy.start']({ from: { ds: h.ds, ref: table('every') }, to: { ds: h.ds, ref: table('every3') }, create: true })
      )
      assert.equal(c.error, undefined)
      assert.deepEqual(
        (await page('every3')).find((r) => r['id'] === 1),
        { id: 1, ...values }
      )
    })
    test('edits, filters, emptying before an import, copies', async () => {
      const key = { a: 5, b: "it's", c: 1, d: '2024-01-02 03:04:05.6' }
      await h.m['data.changes']({
        ds: h.ds,
        ref: table('t'),
        changes: [{ type: 'insert', values: { ...key, name: 'n', get: 'G', keys: 'K' } }]
      })
      assert.deepEqual(
        (await page('t', { where: 'a = 5' })).map((r) => [r['get'], r['keys'], r['name']]),
        [['G', 'K', 'n']]
      )
      assert.equal(await h.m['data.count']({ ds: h.ds, ref: table('t'), where: "name = 'n'" }), 1)
      await h.m['data.changes']({ ds: h.ds, ref: table('t'), changes: [{ type: 'update', key, values: { name: null, m: "{'z': 9}" } }] })
      assert.deepEqual(
        (await page('t', { where: 'a = 5' })).map((r) => [r['name'], r['m']]),
        [[null, "{'z': 9}"]]
      )
      await h.m['data.changes']({ ds: h.ds, ref: table('t'), changes: [{ type: 'delete', key }] })
      assert.equal((await page('t', { where: 'a = 5' })).length, 0)
      const o = await h.m['import.open']({ ds: h.ds, ref: table('base'), columns: ['id', 'v'], truncate: true })
      await h.m['import.rows']({
        id: o.id,
        rows: [
          ['7', 'seven'],
          ['8', '']
        ]
      })
      await h.m['import.close']({ id: o.id, commit: true })
      assert.deepEqual((await page('base')).map((r) => r['id']).sort(), [7, 8])
      const c = await h.wait(
          await h.m['copy.start']({ from: { ds: h.ds, ref: table('t') }, to: { ds: h.ds, ref: table('t2', 'odbt_d') }, create: true })
        ),
        t = await info('t2', 'odbt_d')
      assert.equal(c.error, undefined)
      assert.deepEqual([t.primaryKey!.columns, t.partition, t.clustering], [['a', 'b', 'c', 'd'], 2, '"c" DESC, "d" ASC'])
    })
    test('changing a table', async () => {
      const was = await info('t'),
        to = {
          ...was,
          comment: 'new',
          columns: [
            ...was.columns.filter((c) => c.name !== 'keys').map((c) => ({ ...c, was: c.name })),
            { name: 'New One', type: 'list<int>', nullable: true }
          ],
          indexes: was.indexes.filter((i) => i.name !== 't_name')
        }
      for (const s of alterTable('cassandra', was, to)) ok(await h.run(s))
      const now = await info('t')
      assert.equal(now.comment, 'new')
      assert.deepEqual(now.indexes.map((i) => i.name).sort(), ['T_Get', 't_keys'])
      assert.ok(now.columns.some((c) => c.name === 'New One'))
      assert.ok(!now.columns.some((c) => c.name === 'keys'))
      assert.equal(now.clustering, was.clustering)
      assert.throws(
        () => alterTable('cassandra', was, { ...was, columns: was.columns.map((c) => ({ ...c, was: c.name, type: 'blob' })) }),
        /in place/
      )
    })
    test('console: batches, consistency, stopping, places of errors', async () => {
      ok(
        await h.run(
          "BEGIN BATCH INSERT INTO odbt_c.base (id, v) VALUES (100, ';'); UPDATE odbt_c.base SET w = 1 WHERE id = 100; APPLY BATCH; SELECT * FROM odbt_c.base WHERE id = 100"
        )
      )
      assert.deepEqual(await h.rows('SELECT v, w FROM odbt_c.base WHERE id = 100'), [[';', 1]])
      assert.deepEqual(await h.rows('CONSISTENCY'), [['LOCAL_ONE']])
      assert.deepEqual(await h.rows('CONSISTENCY quorum'), [['QUORUM']])
      assert.deepEqual(await h.rows('CONSISTENCY'), [['QUORUM']])
      assert.match((await h.run('CONSISTENCY lots')).statements[0]!.error!, /LOCAL_QUORUM/)
      assert.deepEqual(await h.rows('SELECT v FROM odbt_c.base WHERE id = 100'), [[';']])
      const e = (await h.run('SELECT *\nFROM odbt_c.base WHRE id = 1')).statements[0]!
      assert.match(e.error!, /WHRE|input/)
      assert.ok(e.errorPos! > 9)
      assert.deepEqual(await h.rows("INSERT INTO odbt_c.base (id, v) VALUES (100, 'x') IF NOT EXISTS"), [[false, 100, ';', 1]])
      const w = await connect({ ...src, options: { consistency: 'one', datacenter: 'datacenter1' } }, login ? 'cassandra' : '')
      try {
        assert.deepEqual(await w.rows('CONSISTENCY'), [['ONE']])
      } finally {
        await w.service.stop()
      }
      await assert.rejects(
        connect({ ...src, options: { consistency: 'some' } }, login ? 'cassandra' : '').then(async (x) => {
          try {
            await x.rows('SELECT now() FROM system.local')
          } finally {
            await x.service.stop()
          }
        }),
        /not a consistency level/
      )
      const r = await connect({ ...src, database: 'odbt_c', readOnly: true }, login ? 'cassandra' : '')
      try {
        assert.deepEqual(await r.rows('SELECT v FROM base WHERE id = 100'), [[';']])
        await assert.rejects(r.run('TRUNCATE base'), /read-only/i)
      } finally {
        await r.service.stop()
      }
    })
    if (login)
      test('roles and permissions', async () => {
        const at = { schema: 'odbt_c' },
          who = { name: 'odbt Role', login: true }
        await h.run('DROP ROLE IF EXISTS "odbt Role"')
        await h.run('DROP ROLE IF EXISTS odbt_group')
        try {
          await all(
            ...createAccount('cassandra', { ...who, password: "p'w" }),
            ...createAccount('cassandra', { name: 'odbt_group', password: '', login: false }),
            'GRANT odbt_group TO "odbt Role"'
          )
          const l = await h.m['accounts.list']({ ds: h.ds }),
            me = l.find((a) => a.name === who.name)!
          assert.deepEqual([me.login, me.notes], [true, ['∈ odbt_group']])
          assert.equal(l.find((a) => a.name === 'odbt_group')!.login, false)
          assert.ok(l.find((a) => a.name === 'cassandra')!.notes.includes('SUPERUSER'))
          await all(
            ...grant('cassandra', true, ['SELECT', 'MODIFY', 'CREATE'], { ...at, table: 'base' }, who),
            ...grant('cassandra', true, ['SELECT', 'CREATE'], at, { name: 'odbt_group' })
          )
          const g = await h.m['accounts.grants']({ ds: h.ds, account: me })
          assert.ok(
            g.some((x) => /^MODIFY ON table odbt_c.base$/.test(x)),
            g.join('\n')
          )
          assert.ok(
            g.some((x) => /^CREATE ON keyspace odbt_c ∈ odbt_group$/.test(x)),
            g.join('\n')
          )
          await all(...grant('cassandra', false, ['MODIFY'], { ...at, table: 'base' }, who))
          // The newest version takes a new password only every five seconds.
          for (let i = 0; ; i++) {
            const e = (await h.run(setPassword('cassandra', who, PW)[0]!)).statements[0]!.error
            if (!e) break
            assert.ok(i < 12 && /every/.test(e), e)
            await new Promise((r) => setTimeout(r, 1000))
          }
          const u = await connect({ ...src, user: who.name }, PW)
          try {
            assert.ok((await u.rows('SELECT * FROM odbt_c.base LIMIT 1')).length)
            assert.match((await u.run("INSERT INTO odbt_c.base (id, v) VALUES (1, 'x')")).statements[0]!.error!, /MODIFY/)
            await assert.rejects(u.rows('LIST ROLES OF cassandra'))
            assert.ok((await u.m['accounts.list']({ ds: u.ds })).some((a) => a.name === who.name))
          } finally {
            await u.service.stop()
          }
        } finally {
          await all(...dropAccount('cassandra', { ...who, notes: [] }), 'DROP ROLE odbt_group')
        }
        const bad = await connect(src, 'nope')
        try {
          await assert.rejects(bad.rows('SELECT now() FROM system.local'), /incorrect|credentials/i)
        } finally {
          await bad.service.stop()
        }
      })
  })
}
