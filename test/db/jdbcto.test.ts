import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { DataSource, DbKind, JobState } from '../../src/shared/types.ts'
import { diffSchemas } from '../../src/shared/diff.ts'
import { alterTable, indexDdl } from '../../src/shared/sqlgen.ts'
import { spoken, written } from '../../src/shared/dialects.ts'
import { condition, opsOf } from '../../src/shared/filters.ts'
import { jdbc } from '../../src/worker/drivers/jdbc.ts'
import { at, connect, ok } from './env.ts'
import { jar } from './jars.ts'

// What is behind a JDBC driver writes values, types and blocks in its own way. Needs Java 11 or newer, as jdbc.test.ts.
type Source = Partial<DataSource> & { kind: DbKind }
type H = Awaited<ReturnType<typeof connect>>
const pg = at('postgres', 5432),
  ms = at('mssql', 1433),
  ora = at('oracle', 1521),
  custom = async (url: string, path: string, sha1: string): Promise<DataSource['jdbc']> => ({
    preset: 'custom',
    url,
    jars: await jar(path, sha1)
  }),
  EACH: { name: string; schema: string; over: () => Promise<Source>; own: Source; up?: true }[] = [
    {
      name: 'SQL Server',
      schema: 'dbo',
      own: { kind: 'sqlserver', user: 'sa', database: 'tempdb', ssl: { mode: 'require' }, ...ms },
      over: async () => ({
        kind: 'jdbc',
        user: 'sa',
        jdbc: (await custom(
          `jdbc:sqlserver://${ms.host}:${ms.port};encrypt=false;databaseName=tempdb`,
          'com/microsoft/sqlserver/mssql-jdbc/12.8.1.jre11/mssql-jdbc-12.8.1.jre11.jar',
          '1f641274a8cc1ff71d05eb6d5c9f8e8a6d217c54'
        ))!
      })
    },
    {
      name: 'Oracle',
      schema: 'SYSTEM',
      up: true,
      own: { kind: 'oracle', user: 'system', database: 'FREEPDB1', ...ora },
      over: async () => ({
        kind: 'jdbc',
        user: 'system',
        jdbc: (await custom(
          `jdbc:oracle:thin:@${ora.host}:${ora.port}/FREEPDB1`,
          'com/oracle/database/jdbc/ojdbc11/23.5.0.24.07/ojdbc11-23.5.0.24.07.jar',
          '6e07003d57be5e280ef0492209e20fa27edec5b6'
        ))!
      })
    },
    {
      name: 'PostgreSQL',
      schema: 'public',
      own: { kind: 'postgres', user: 'postgres', ...pg },
      over: async () => ({
        kind: 'jdbc',
        user: 'postgres',
        jdbc: (await custom(
          `jdbc:postgresql://${pg.host}:${pg.port}/postgres`,
          'org/postgresql/postgresql/42.7.4/postgresql-42.7.4.jar',
          '264310fd7b2cd76738787dc0b9f7ea2e3b11adc1'
        ))!
      })
    }
  ]
const LONG = '長'.repeat(5000),
  MAKE = `create table jt_a(id int primary key, n numeric(12,3), b boolean, s varchar(40), t text, x bytea, d date, ts timestamp, z timestamptz);
insert into jt_a values (1, 12345.678, true, '中文 ''q'' & \\', '${LONG}', '\\x00ff10', '2024-02-29', '2024-02-29 13:14:15.123456', '2024-02-29 13:14:15+08'),
 (2, -0.5, false, '', 'short', '\\x', '1999-12-31', '1999-12-31 23:59:59', '1999-12-31 23:59:59+00'), (3, null, null, null, null, null, null, null, null)`,
  ALL =
    "select id, n::numeric(12,3), b::int, coalesce(s, ''), md5(coalesce(t, '')), encode(coalesce(x, ''), 'hex'), d::date::text, ts::text, extract(epoch from z)::bigint from {} order by 1"
const done = async (h: H, job: string | Promise<string>): Promise<JobState> => {
  const s = await h.wait(await job)
  assert.equal(s.error, undefined)
  return s
}
/** From where everything of a schema was asked for, but for the one that a test takes whole. */
const whole: string[] = [],
  WHOLE = 'jt_w'
const { objects, describe: tell } = jdbc
jdbc.objects = (c, s) => (s.toLowerCase() !== WHOLE && whole.push(new Error().stack!), objects(c, s))
jdbc.describe = (c, s, t) => (t === undefined && s.toLowerCase() !== WHOLE && whole.push(new Error().stack!), tell(c, s, t))
/** What is asked with this is refused. */
let dark = ''
/** What happens as soon as all rows of a table were read. */
const taken = new Map<string, () => Promise<void>>(),
  { connect: open } = jdbc
jdbc.connect = async (cfg) => {
  const c = await open(cfg),
    run = c.run.bind(c)
  c.run = async (sql, ...more) => {
    if (dark && sql.includes(dark)) throw new Error('The catalog cannot be read')
    const r = await run(sql, ...more)
    for (const [t, f] of taken) if (sql.startsWith('SELECT "') && sql.endsWith(`."${t}"`)) await f()
    return r
  }
  return c
}
/** Oracle takes long to tell about its tables when much runs beside it. */
const SLOW = { timeout: 400_000 }
/** Beside each other, two of these may change the catalog of SQL Server at once, and one has to give way. The database says to do it again. */
const calm = (f: () => Promise<void>) => async (): Promise<void> => {
  for (let n = 0; ; n++)
    try {
      return await f()
    } catch (e: any) {
      if (n > 1 || !/chosen as the deadlock victim/.test(e.message)) throw e
    }
}
describe('over JDBC as with the built-in driver', { concurrency: true }, () => {
  const one = async (h: H, text: string, stop?: number, session = 's') => {
    const job = await h.m['exec.start']({ ds: h.ds, session, maxRows: 9, statements: [{ text }] })
    if (stop !== undefined) {
      await new Promise((r) => setTimeout(r, stop))
      await h.m['job.cancel']({ id: job })
    }
    const s = await h.wait(job)
    return s.statements[0] ?? { sql: text, ms: 0, error: s.error ?? 'nothing was run' }
  }
  for (const x of EACH)
    test(`${x.name}: rows are copied there and back, and edited`, async () => {
      const from = await connect({ kind: 'postgres', user: 'postgres', ...pg }),
        h = await connect(await x.over()),
        eye = await connect(x.own),
        N = (n: string) => (x.up ? n.toUpperCase() : n),
        // One table each, as they run beside each other.
        tag = x.schema.toLowerCase(),
        there = { schema: x.schema, name: N(`jt_${tag}`), kind: 'table' as const },
        a = `jt_a_${tag}`,
        back = `jt_b_${tag}`
      // Both databases in one worker.
      const id = async (s: Source, name: string) => {
        await from.m['ds.save']({
          source: { name, host: '127.0.0.1', ...s, id: name } as DataSource,
          secrets: { password: 'Odbt_Pass_123' }
        })
        return name
      }
      try {
        const to = await id(await x.over(), 'there')
        await eye.run(`drop table ${there.name}`).catch(() => {})
        ok(await from.run(`drop table if exists ${a}, ${back}; ${MAKE.replaceAll('jt_a', a)}`))
        // Its usual type for a text ends at 4000 bytes.
        const columns = ['id', 'n', 'b', 's', 't', 'x', 'd', 'ts', 'z'].map((n) => ({
          from: n,
          to: n,
          ...(n === 't' ? { type: 'CLOB' } : {})
        }))
        const here = (name: string) => ({ ds: from.ds, ref: { schema: 'public', name, kind: 'table' as const } })
        await done(from, from.m['copy.start']({ from: here(a), to: { ds: to, ref: there }, create: true, ...(x.up ? { columns } : {}) }))
        await done(from, from.m['copy.start']({ from: { ds: to, ref: there }, to: here(back), create: true }))
        const want = await from.rows(ALL.replace('{}', a)),
          got = await from.rows(ALL.replace('{}', back))
        assert.deepEqual(got, want)
        // The grid, with values that need the type of their column.
        const q = (n: string) => (x.schema === 'dbo' ? `[${n}]` : `"${n}"`)
        await h.m['data.changes']({
          ds: h.ds,
          ref: there,
          changes: [
            { type: 'insert', values: { id: 4, s: '新增', b: true, n: 7.25, ts: '2025-01-02 03:04:05', x: '0x0a' } },
            { type: 'update', key: { id: 2 }, values: { s: '改了', d: '2025-06-07', b: null } },
            { type: 'delete', key: { id: 3 } }
          ]
        })
        const [t, day] = [
          `${q(there.schema)}.${q(there.name)}`,
          x.schema === 'dbo' ? 'convert(char(10), [d], 23)' : `to_char("d", 'YYYY-MM-DD')`
        ]
        assert.deepEqual(
          (await eye.rows(`select ${q('id')}, ${q('s')}, ${day} from ${t} where ${q('id')} > 1 order by 1`)).map((r) =>
            r.map((v) => v && String(v))
          ),
          [
            ['2', '改了', '2025-06-07'],
            ['4', '新增', null]
          ]
        )
        // It goes on where the copied numbers end, and what is refused changes nothing.
        await assert.rejects(
          h.m['data.changes']({
            ds: h.ds,
            ref: there,
            changes: [
              { type: 'insert', values: { id: 5 } },
              { type: 'insert', values: { id: 1 } }
            ]
          }),
          /Nothing was saved/
        )
        assert.equal((await eye.rows(`select ${q('id')} from ${t}`)).length, 3)
      } finally {
        await eye.run(`drop table ${there.name}`).catch(() => {})
        await from.run(`drop table if exists ${a}, ${back}`).catch(() => {})
        for (const y of [from, h, eye]) await y.service.stop()
      }
    })
  // Every type that is written in a way of its own, and what a table numbers or works out by itself.
  const KINDS: Record<string, [string, string]> = {
    'SQL Server': [
      `id int identity primary key, a nvarchar(5) default 'x' not null, n decimal(10,2), u uniqueidentifier, m nvarchar(max), b bit, x varbinary(10), z datetimeoffset, d datetime2, k int unique, y money, r rowversion, twice as k * 2`,
      `(a, n, u, m, b, x, z, d, k, y) values (N'中''文', 1.50, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', N'長', 1, 0x00ff, '2024-01-02 03:04:05 +08:00', '2024-01-02 03:04:05.123', 5, 7.25)`
    ],
    Oracle: [
      `id number generated by default as identity primary key, a varchar2(20) default 'x' not null, n number(10,2), m clob, x raw(10), z timestamp with time zone, d date, t timestamp(6), l timestamp with local time zone, k number(9) unique, twice number generated always as (k * 2) virtual`,
      `(a, n, m, x, z, d, t, l, k) values ('中''文', 1.50, '長', hextoraw('00ff'), timestamp '2024-01-02 03:04:05 +08:00', date '2024-01-02', timestamp '2024-01-02 03:04:05.123456', timestamp '2024-06-02 03:04:05.5 +00:00', 5)`
    ],
    PostgreSQL: [
      `id serial primary key, a varchar(5) default 'x' not null, n numeric(10,2), u uuid, j jsonb, e int4[], b bool, x bytea, z timestamptz, c char(3), k int unique, twice int generated always as (k * 2) stored`,
      `(a, n, u, j, e, b, x, z, c, k) values ('中''文', 1.50, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '{"a":1}', '{1,2}', true, '\\x00ff', '2024-01-02 03:04:05+08', 'ab', 5)`
    ]
  }
  for (const x of EACH)
    test(
      `${x.name}: a copy beside it, and a dump that is read again, hold the same`,
      SLOW,
      calm(async () => {
        const h = await connect(await x.over()),
          eye = await connect(x.own),
          N = (n: string) => (x.up ? n.toUpperCase() : n),
          ref = (n: string) => ({ schema: x.schema, name: N(n), kind: 'table' as const }),
          [columns, values] = KINDS[x.name]!,
          // Without the number SQL Server gives each row.
          rows = async (t: string) =>
            (await eye.rows(`select * from ${t} order by id`)).map((r) => (x.schema === 'dbo' ? r.toSpliced(11, 1) : r)),
          drop = async () => {
            for (const t of ['jt_k', 'jt_l']) await eye.run(`drop table ${t}`)
          }
        try {
          await drop()
          ok(await eye.run(`create table jt_k(${columns})`))
          ok(await eye.run(`insert into jt_k ${values}`))
          ok(await eye.run('insert into jt_k(k) values (6)'))
          const want = await rows('jt_k')
          // What is seen in a cell finds its row, in every way a column can be asked.
          const kind = spoken((await h.m.hello()).sources[0]!).kind,
            page = await h.m['data.page']({ ds: h.ds, ref: ref('jt_k'), offset: 0, limit: 9 }),
            first = page.rows.find((r) => String(r[1]).includes('文'))!
          for (const [i, c] of page.columns.entries())
            for (const op of opsOf(kind, c)) {
              if (!/^(=|>=|<=|in|contains|starts|ends)$/.test(op) || first[i] === null) continue
              const where = condition(kind, c, op, [first[i]!]),
                found = await h.m['data.page']({ ds: h.ds, ref: ref('jt_k'), offset: 0, limit: 9, where })
              assert.ok(
                found.rows.some((r) => String(r[1]).includes('文')),
                `${c.name} ${c.type}: ${where}`
              )
            }
          await done(
            h,
            h.m['copy.start']({
              from: { ds: h.ds, ref: ref('jt_k') },
              to: { ds: h.ds, ref: ref('jt_l') },
              create: true,
              parts: ['indexes']
            })
          )
          assert.deepEqual(await rows('jt_l'), want)
          const dump = async (y: H, ddl: boolean) => {
              const { value } = await done(
                y,
                y.m['export.start']({
                  ds: y.ds,
                  name: 'x.sql',
                  from: { type: 'dump', schema: x.schema, tables: [N('jt_k')], ddl, data: true, empty: false },
                  options: { format: 'sql-insert' }
                })
              )
              return (await y.m['file.read']({ id: (value as { file: string }).file, offset: 0, length: 600_000 })).data
            },
            data = await dump(h, true)
          ok(await eye.run('drop table jt_k'))
          await done(h, h.m['script.start']({ ds: h.ds, file: await h.m['file.put']({ data }) }))
          assert.deepEqual(await rows('jt_k'), want)
          // Its structure is changed in the words of the database.
          const t = (await h.m['tree.table']({ ds: h.ds, ref: ref('jt_l') }))!,
            long = { 'SQL Server': 'nvarchar(9)', Oracle: 'VARCHAR2(30)', PostgreSQL: 'varchar(9)' }[x.name]!
          const steps = alterTable(kind, t, {
            ...t,
            columns: [
              ...t.columns.map((c) => ({
                ...c,
                was: c.name,
                ...(c.name === N('a') ? { type: long } : c.name === N('n') ? { name: N('num') } : {})
              })),
              { name: N('more'), type: long, nullable: true, default: "'y'" }
            ]
          })
          for (const text of steps) assert.equal((await one(h, text)).error, undefined, text)
          const now = (await h.m['tree.table']({ ds: h.ds, ref: ref('jt_l') }))!.columns.map((c) => c.name)
          assert.ok(now.includes(N('num')) && now.includes(N('more')) && !now.includes(N('n')), String(now))
          // The numbers go on after those of the rows.
          for (const t of ['jt_k', 'jt_l']) {
            ok(await eye.run(`insert into ${t}(k) values (7)`))
            assert.deepEqual(
              (await eye.rows(`select id from ${t} order by id`)).map((r) => Number(r[0])),
              [1, 2, 3],
              t
            )
          }
          // Rows alone go into a table that is there: its numbers go on after them, and never back.
          ok(await eye.run('delete from jt_k where id > 2'))
          for (const [w, y] of [
            ['JDBC', h],
            ['built-in', eye]
          ] as const) {
            const alone = await dump(y, false)
            for (const given of [0, 30]) {
              ok(await eye.run('drop table jt_k'))
              ok(await eye.run(`create table jt_k(${columns})`))
              for (let i = 0; i < given; i++) ok(await eye.run(`insert into jt_k(k) values (${100 + i})`))
              ok(await eye.run('delete from jt_k where id > 0'))
              await done(y, y.m['script.start']({ ds: y.ds, file: await y.m['file.put']({ data: alone }) }))
              assert.deepEqual(await rows('jt_k'), want)
              ok(await eye.run('insert into jt_k(k) values (7)'))
              assert.equal(
                Number((await eye.rows('select max(id) from jt_k'))[0]![0]),
                given ? given + 1 : 3,
                `${w}, ${given} given before`
              )
              ok(await eye.run('delete from jt_k where k = 7'))
            }
          }
          assert.deepEqual(
            whole.filter((s) => /\bdump\.ts\b/.test(s)),
            [],
            'a dump asked for the whole schema'
          )
        } finally {
          await drop().catch(() => {})
          for (const y of [h, eye]) await y.service.stop()
        }
      })
    )
  test('SQL Server: characters that a column cannot hold are refused, and numbers are kept', async () => {
    const x = EACH[0]!,
      h = await connect(await x.over()),
      eye = await connect(x.own),
      ref = { schema: 'dbo', name: 'jt_ids', kind: 'table' as const }
    try {
      ok(
        await eye.run(
          'drop table if exists jt_ids; create table jt_ids(id int identity primary key, a varchar(20) collate Latin1_General_CI_AS)'
        )
      )
      assert.deepEqual(
        (await h.m['tree.table']({ ds: h.ds, ref }))!.columns.map((c) => [c.name, c.type, !!c.auto]),
        [
          ['id', 'int', true],
          ['a', 'varchar(20)', false]
        ]
      )
      await h.m['data.changes']({
        ds: h.ds,
        ref,
        changes: [
          { type: 'insert', values: { id: 70, a: 'x' } },
          { type: 'insert', values: { a: 'y' } }
        ]
      })
      assert.deepEqual(await eye.rows('select id, a from jt_ids order by id'), [
        [70, 'x'],
        [71, 'y']
      ])
      await assert.rejects(h.m['data.changes']({ ds: h.ds, ref, changes: [{ type: 'insert', values: { a: '中' } }] }), /cannot hold/)
      const { id } = await h.m['import.open']({ ds: h.ds, ref, columns: ['id', 'a'] })
      await h.m['import.rows']({ id, rows: [['90', 'z']] })
      await assert.rejects(h.m['import.rows']({ id, rows: [['91', '中']] }), /cannot hold/)
    } finally {
      await eye.run('drop table if exists jt_ids').catch(() => {})
      for (const y of [h, eye]) await y.service.stop()
    }
  })
  const file = async (h: H, sql: string) =>
    h.wait(await h.m['script.start']({ ds: h.ds, file: await h.m['file.put']({ data: Buffer.from(sql).toString('base64') }) }))
  test('SQL Server: a commit ends every level of BEGIN TRAN, with both drivers', async () => {
    const x = EACH[0]!,
      over = await connect(await x.over()),
      own = await connect(x.own),
      eye = await connect(x.own),
      count = async (hint = '') => Number((await eye.rows(`select count(*) from jt_deep ${hint}`))[0]![0])
    try {
      ok(await eye.run('drop table if exists jt_deep; create table jt_deep(a int)'))
      let want = 0
      for (const h of [over, own])
        for (const mode of ['auto', 'manual'] as const) {
          const at = { ds: h.ds, session: mode },
            state = async () => (await h.m['session.state'](at)).inTx,
            run = async (...l: string[]) => {
              for (const text of l) assert.equal((await one(h, text, undefined, mode)).error, undefined, text)
            }
          await h.m['tx.mode']({ ...at, mode })
          for (const how of ['commit', 'rollback'] as const) {
            // One that is typed ends its own level only.
            await run('begin tran', 'begin tran', 'insert into jt_deep values (1)', 'commit')
            assert.equal(await state(), true)
            assert.equal(await count('with (readpast)'), want)
            await run('begin tran', 'begin tran')
            await h.m['tx.finish']({ ...at, how })
            if (how === 'commit') want++
            assert.equal(await state(), false)
            // With its locks still there this would wait.
            assert.equal(await count(), want, `${mode}, ${how}`)
          }
        }
    } finally {
      for (const y of [over, own]) await y.service.stop()
      await eye.run('drop table if exists jt_deep').catch(() => {})
      await eye.service.stop()
    }
  })
  test('SQL Server: a transaction is only over where the server says so', async () => {
    const x = EACH[0]!,
      h = await connect(await x.over()),
      eye = await connect(x.own),
      state = async () => (await h.m['session.state']({ ds: h.ds, session: 's' })).inTx,
      finish = (how: 'commit' | 'rollback') => h.m['tx.finish']({ ds: h.ds, session: 's', how })
    try {
      ok(await eye.run('drop table if exists jt_say; create table jt_say(a int)'))
      ok(await h.run('begin tran'))
      ok(await h.run('insert into jt_say values (1)'))
      // Read, and not run: neither the commit nor the question. A plan is no answer, either.
      for (const mode of ['noexec', 'showplan_all']) {
        assert.equal((await one(h, `set ${mode} on`)).error, undefined)
        for (const how of ['commit', 'rollback'] as const) {
          await finish(how).catch(() => {})
          assert.equal(await state(), true, `${mode}, ${how}`)
        }
        assert.equal((await one(h, `set ${mode} off`)).error, undefined)
      }
      // The question itself fails, and the rollback too.
      const conn = [...(h.service.sessions as any).map.values()].find((s: any) => s.opened?.conn.tx).opened.conn,
        call = conn.call
      const failing = (which: RegExp) =>
        (conn.call = function (op: string, f: string[], ...more: unknown[]) {
          return which.test(`${op} ${f[0]}`) ? Promise.reject(new Error('no answer')) : call.call(this, op, f, ...more)
        })
      failing(/^ROLLBACK/)
      await assert.rejects(finish('rollback'), /no answer/)
      assert.equal(await state(), true)
      failing(/TRANCOUNT$/)
      await finish('rollback')
      assert.equal(await state(), true)
      conn.call = call
      await finish('rollback')
      assert.equal(await state(), false)
      assert.deepEqual(await eye.rows('select * from jt_say'), [])
    } finally {
      await h.service.stop()
      await eye.run('drop table if exists jt_say').catch(() => {})
      await eye.service.stop()
    }
  })
  for (const x of EACH.slice(1))
    for (const [way, rule, first] of [
      ['up', 'maxvalue 100', 1],
      ['down', 'start with -1 increment by -1 minvalue -100 maxvalue -1', -1]
    ] as const)
      test(`${x.name}: numbers that go ${way} go on after the rows of a file, whatever happens to the table meanwhile`, async () => {
        const h = await connect(await x.over()),
          eye = await connect(x.own),
          t = x.up ? `JT_${way.toUpperCase()}` : `jt_${way}`,
          low = `jt_low_${way}`,
          fresh = async (given: number) => {
            await eye.run(`drop table ${t}`)
            ok(
              await eye.run(
                `create table ${t}(id ${x.up ? 'number' : 'int'} generated by default as identity (${rule}) primary key, k int)`
              )
            )
            for (let i = 0; i < given; i++) ok(await eye.run(`insert into ${t}(k) values (0)`))
            ok(await eye.run(`delete from ${t} where k = 0`))
          },
          ids = async () => (await eye.rows(`select id from ${t} where k < 9 order by k`)).map((r) => Number(r[0]))
        try {
          await fresh(0)
          for (const k of [1, 2]) ok(await eye.run(`insert into ${t}(k) values (${k})`))
          // Typed by somebody, and past the limits on both sides.
          for (const id of [1000, -1000]) ok(await eye.run(`insert into ${t}(id, k) values (${id}, 9)`))
          const files: string[] = [],
            file = async (y: H) => {
              const { value } = await done(
                y,
                y.m['export.start']({
                  ds: y.ds,
                  name: 'x.sql',
                  from: { type: 'dump', schema: x.schema, tables: [t], ddl: false, data: true, empty: false },
                  options: { format: 'sql-insert' }
                })
              )
              return (await y.m['file.read']({ id: (value as { file: string }).file, offset: 0, length: 600_000 })).data
            }
          files.push(await file(eye))
          // As soon as the rows are read somebody else takes the last one away.
          taken.set(t, async () => {
            ok(await eye.run(`delete from ${t} where k = 2`))
          })
          files.push(await file(h))
          taken.delete(t)
          assert.deepEqual(await ids(), [first])
          for (const data of files)
            for (const given of [0, 30]) {
              await fresh(given)
              await done(eye, eye.m['script.start']({ ds: eye.ds, file: await eye.m['file.put']({ data }) }))
              ok(await eye.run(`insert into ${t}(k) values (3)`))
              assert.deepEqual(await ids(), [first, 2 * first, (given ? 31 : 3) * first])
            }
          if (x.up) return
          // Who may only add rows can do so all the same.
          await fresh(0)
          ok(await eye.run(`drop role if exists ${low}; create role ${low} login password 'Odbt_Pass_123'; grant insert on ${t} to ${low}`))
          const poor = await connect({ ...x.own, user: low, database: 'postgres' })
          try {
            for (const right of ['', 'update', 'select']) {
              if (right) ok(await eye.run(`grant ${right} on sequence ${t}_id_seq to ${low}`))
              ok(await eye.run(`delete from ${t} where k > 0`))
              await done(poor, poor.m['script.start']({ ds: poor.ds, file: await poor.m['file.put']({ data: files[0]! }) }))
              assert.deepEqual(await ids(), [first, 2 * first], right)
            }
            ok(await eye.run(`insert into ${t}(k) values (3)`))
            assert.deepEqual(await ids(), [first, 2 * first, 3 * first])
          } finally {
            await poor.service.stop()
          }
        } finally {
          await eye.run(`drop table ${t}`).catch(() => {})
          if (!x.up) await eye.run(`drop role if exists ${low}`).catch(() => {})
          for (const y of [h, eye]) await y.service.stop()
        }
      })
  for (const x of EACH.slice(1))
    test(`${x.name}: numbers go on where their limits are others, and say so where none is left`, async () => {
      const eye = await connect(x.own),
        t = x.up ? 'JT_ENDS' : 'jt_ends',
        make = async (rule: string) => {
          await eye.run(`drop table ${t}`)
          ok(
            await eye.run(`create table ${t}(id ${x.up ? 'number' : 'int'} generated by default as identity (${rule}) primary key, k int)`)
          )
        }
      try {
        for (const down of [false, true])
          for (const [here, rows, there, next, given = 0] of [
            // At its end already.
            [100, [1, 2, 100], 100, /maximum|minimum|MAXVALUE|MINVALUE/],
            // It could have given that one, too, there.
            [2, [1, 2, 3], 100, 4],
            [100, [1, 2], 10, 3],
            // What is past its end is none it comes to: it goes on after the others.
            [100, [1, 2, 50], 10, 3],
            [100, [1, 2, 9, 50, 51], 10, 10],
            // One behind its beginning it never meets.
            [100, [1, 2, -5], 10, 3],
            [100, [1, 2, -5], 100, 3],
            // Nothing that it gave: what is typed is none of its business, but where it could be.
            [100, [101], 100, 1],
            [100, [101], 200, 102],
            // Used up there, it stays so.
            [10, [5], 10, /maximum|minimum|MAXVALUE|MINVALUE/, 10]
          ] as [number, number[], number, number | RegExp, number?][]) {
            const sign = down ? -1 : 1,
              what = `${rows} of ${here} to ${there}, ${down ? 'down' : 'up'}`,
              rule = (n: number) =>
                (down ? `start with -1 increment by -1 minvalue -${n} maxvalue -1` : `maxvalue ${n}`) + (x.up ? ' nocache' : '')
            await make(rule(here))
            for (const id of rows) ok(await eye.run(`insert into ${t}(id, k) values (${sign * id}, 9)`))
            const { value } = await done(
                eye,
                eye.m['export.start']({
                  ds: eye.ds,
                  name: 'x.sql',
                  from: { type: 'dump', schema: x.schema, tables: [t], ddl: false, data: true, empty: false },
                  options: { format: 'sql-insert' }
                })
              ),
              { data } = await eye.m['file.read']({ id: (value as { file: string }).file, offset: 0, length: 600_000 })
            await make(rule(there))
            for (let n = 0; n < given; n++) ok(await eye.run(`insert into ${t}(k) values (0)`))
            ok(await eye.run(`delete from ${t} where k = 0`))
            await done(eye, eye.m['script.start']({ ds: eye.ds, file: await eye.m['file.put']({ data }) }))
            const s = await one(eye, `insert into ${t}(k) values (3)`)
            if (typeof next === 'number') {
              assert.equal(s.error, undefined, what)
              assert.equal(Number((await eye.rows(`select id from ${t} where k = 3`))[0]![0]), sign * next, what)
            } else assert.match(s.error ?? '', next, what)
          }
      } finally {
        await eye.run(`drop table ${t}`).catch(() => {})
        await eye.service.stop()
      }
    })
  test('SQL Server: a transaction that a stopped batch leaves open is seen, and can be ended', async () => {
    const x = EACH[0]!,
      h = await connect(await x.over()),
      eye = await connect(x.own),
      state = async () => (await h.m['session.state']({ ds: h.ds, session: 's' })).inTx
    try {
      ok(await eye.run('drop table if exists jt_open; create table jt_open(a int)'))
      ok(await h.run('select 1'))
      const s = await one(h, "begin tran; insert into jt_open values (1); waitfor delay '00:00:20'", 1500)
      assert.match(s.error!, /not known whether/)
      assert.equal(await state(), true)
      await h.m['tx.finish']({ ds: h.ds, session: 's', how: 'rollback' })
      assert.equal(await state(), false)
      assert.deepEqual(await eye.rows('select * from jt_open'), [])
      // One that a procedure opens and leaves is no secret, either.
      assert.equal((await one(h, "exec('begin tran')")).error?.match(/mismatch|not known/i)?.length, 1)
      assert.equal(await state(), true)
      assert.equal((await one(h, 'insert into jt_open values (2)')).error, undefined)
      await h.m['tx.finish']({ ds: h.ds, session: 's', how: 'commit' })
      assert.deepEqual([await state(), await eye.rows('select * from jt_open')], [false, [[2]]])
    } finally {
      await h.service.stop()
      await eye.run('drop table if exists jt_open').catch(() => {})
      await eye.service.stop()
    }
  })
  test('PostgreSQL: a body in $$ is one statement of a file', async () => {
    const h = await connect(await EACH[2]!.over())
    try {
      const s = await file(
        h,
        'drop table if exists jt_do; create table jt_do(a int);\ndo $$ begin insert into jt_do values (1); insert into jt_do values (2); end $$;\ndo $x$ begin insert into jt_do values (3); end $x$;'
      )
      assert.equal(s.error, undefined)
      assert.deepEqual((await one(h, 'select count(*) from jt_do')).error, undefined)
      assert.deepEqual(await h.rows('select count(*) from jt_do'), [[3]])
    } finally {
      await h.run('drop table if exists jt_do').catch(() => {})
      await h.service.stop()
    }
  })
  test('PostgreSQL: rows of a column that is always numbered come back from a file, and bits are edited', async () => {
    for (const src of [await EACH[2]!.over(), EACH[2]!.own]) {
      const h = await connect(src),
        drop = 'drop table if exists jt_al',
        make = 'create table jt_al(id int generated always as identity primary key, k int, b bit(3), v bit varying(5), o bit(1))',
        ref = { schema: 'public', name: 'jt_al', kind: 'table' as const },
        see = () => h.rows('select id, k, b::text, v::text, o::text from jt_al order by k'),
        save = (change: object) => h.m['data.changes']({ ds: h.ds, ref, changes: [change as never] })
      try {
        for (const x of [drop, make, "insert into jt_al(k, b, v, o) values (1, b'101', b'1', b'1'), (2, b'010', b'11', b'0')"])
          ok(await h.run(x))
        // Emptying as well is only for the built-in driver.
        for (const empty of src.kind === 'jdbc' ? [false] : [false, true]) {
          const { file: id } = (
            await done(
              h,
              h.m['export.start']({
                ds: h.ds,
                name: 'd.sql',
                from: { type: 'dump', schema: 'public', tables: ['jt_al'], ddl: false, data: true, empty },
                options: { format: 'sql-insert' }
              })
            )
          ).value as { file: string }
          const { data } = await h.m['file.read']({ id, offset: 0, length: 640000 })
          if (!empty) for (const x of [drop, make]) ok(await h.run(x))
          await done(h, h.m['script.start']({ ds: h.ds, file: await h.m['file.put']({ data }) }))
          ok(await h.run('insert into jt_al(k) values (3)'))
          assert.deepEqual(await see(), [
            [1, 1, '101', '1', '1'],
            [2, 2, '010', '11', '0'],
            // The table that is only emptied has given 3 already.
            [empty ? 4 : 3, 3, null, null, null]
          ])
          ok(await h.run('delete from jt_al where k = 3'))
        }
        const seen = await h.rows('select b, v, o from jt_al where k = 1')
        assert.deepEqual(seen, [['101', '1', '1']], src.kind)
        await save({ type: 'update', key: { id: 1 }, values: { b: '011', v: '10101', o: '0' } })
        for (const b of ['01', '0111']) await assert.rejects(save({ type: 'update', key: { id: 1 }, values: { b } }), /Nothing was saved/)
        await save({ type: 'insert', values: { k: 4, b: '111', v: '0', o: '1' } })
        assert.deepEqual(
          (await see()).map((x) => x.slice(1)),
          [
            [1, '011', '10101', '0'],
            [2, '010', '11', '0'],
            [4, '111', '0', '1']
          ]
        )
      } finally {
        await h.run(drop).catch(() => {})
        await h.service.stop()
      }
    }
  })
  test('PostgreSQL: a sequence of its own is moved on, over JDBC as well, and stays the default', async () => {
    for (const src of [await EACH[2]!.over(), EACH[2]!.own]) {
      const h = await connect(src),
        drop = 'drop table if exists jt_fs; drop sequence if exists jt_fq',
        seq = 'create sequence jt_fq start 10 increment 5',
        make = "create table jt_fs(id bigint default nextval('jt_fq') primary key, c text default 'A' || nextval('jt_fq'), s serial, k int)"
      try {
        ok(await h.run([drop, seq, make, "insert into jt_fs(c, k) values ('x', 1), ('y', 2)"].join(';\n')))
        for (const ddl of [false, true]) {
          const { file: id } = (
            await done(
              h,
              h.m['export.start']({
                ds: h.ds,
                name: 'd.sql',
                from: { type: 'dump', schema: 'public', tables: ['jt_fs'], ddl, data: true, empty: false },
                options: { format: 'sql-insert' }
              })
            )
          ).value as { file: string }
          const { data } = await h.m['file.read']({ id, offset: 0, length: 640000 })
          ok(await h.run([drop, seq, ...(ddl ? [] : [make])].join(';\n')))
          await done(h, h.m['script.start']({ ds: h.ds, file: await h.m['file.put']({ data }) }))
          ok(await h.run('insert into jt_fs(k) values (3)'))
          assert.deepEqual(
            await h.rows('select id, c, s, k from jt_fs order by k'),
            [
              [10, 'x', 1, 1],
              [15, 'y', 2, 2],
              // Only the built-in driver knows that the serial has given 3 already.
              [20, 'A25', ddl && src.kind === 'postgres' ? 4 : 3, 3]
            ],
            ddl ? 'with its structure' : 'rows alone'
          )
          ok(await h.run('delete from jt_fs where k = 3'))
        }
        // A number given by hand moves it on as well.
        await h.m['data.changes']({
          ds: h.ds,
          ref: { schema: 'public', name: 'jt_fs', kind: 'table' },
          changes: [{ type: 'insert', values: { id: 100, c: 'z', k: 4 } } as never]
        })
        ok(await h.run("insert into jt_fs(c, k) values ('z', 5)"))
        assert.deepEqual(await h.rows('select id from jt_fs where k = 5'), [[105]])
      } finally {
        await h.run(drop).catch(() => {})
        await h.service.stop()
      }
    }
  })
  test('PostgreSQL: a column that takes from another sequence than its own moves that one', async () => {
    const eye = await connect(EACH[2]!.own),
      fresh = 'drop schema if exists jt_s cascade; create schema jt_s; create sequence jt_s.b start 500',
      clean = () => eye.run('drop schema if exists jt_s cascade; drop schema if exists jt_x cascade'),
      at = async (q: string) => (await eye.rows(`select last_value, is_called from ${q}`))[0]
    try {
      for (const src of [await EACH[2]!.over(), EACH[2]!.own]) {
        const h = await connect(src),
          own = src.kind === 'postgres',
          write = async (o: { tables?: string[]; ddl: boolean; empty: boolean }) => {
            const { file: id } = (
              await done(
                h,
                h.m['export.start']({
                  ds: h.ds,
                  name: 'd.sql',
                  from: { type: 'dump', schema: 'jt_s', data: true, ...o },
                  options: { format: 'sql-insert' }
                })
              )
            ).value as { file: string }
            return (await h.m['file.read']({ id, offset: 0, length: 640000 })).data
          },
          play = async (data: string) => done(h, h.m['script.start']({ ds: h.ds, file: await h.m['file.put']({ data }) }))
        try {
          await clean()
          for (const s of [
            fresh,
            'create schema jt_x; create sequence jt_x.b start 50',
            "create table jt_s.t(id serial primary key, two text default 'n' || nextval('jt_x.b') || '-' || nextval('jt_s.b'), i int generated by default as identity (start 100 minvalue 1), k int)",
            "alter table jt_s.t alter id set default nextval('jt_x.b')",
            "insert into jt_s.t(id, two, i, k) values (3, 'a', 5, 1)"
          ])
            ok(await eye.run(s))
          await h.m['data.changes']({
            ds: h.ds,
            ref: { schema: 'jt_s', name: 't', kind: 'table' },
            changes: [{ type: 'insert', values: { id: 80, two: 'z', i: 6, k: 2 } } as never]
          })
          assert.deepEqual(await at('jt_x.b'), [80, true])
          assert.deepEqual(await at('jt_s.t_id_seq'), [1, false])
          const made = await write({ ...(own ? {} : { tables: ['t'] }), ddl: true, empty: false })
          ok(await eye.run(own ? 'drop schema jt_s cascade; create schema jt_s' : fresh))
          await play(made)
          ok(await eye.run('insert into jt_s.t(k) values (3)'))
          // Numbers given by hand before its beginning do not take the identity back.
          assert.deepEqual(await eye.rows('select * from jt_s.t where k = 3'), [[81, 'n82-500', 100, 3]])
          // The names in a definition mean the same in any session, and this one is as it was.
          const ddl = await h.m.ddl({ ds: h.ds, ref: { schema: 'jt_s', name: 't', kind: 'table' } })
          assert.match(
            ddl,
            /"id" \S+ DEFAULT \(nextval\('jt_x\.b'::regclass\)\)[\s\S]*nextval\('jt_x\.b'::regclass\)[\s\S]*nextval\('jt_s\.b'::regclass\)/
          )
          if (!own) continue
          const instead = await write({ tables: ['t'], ddl: false, empty: true })
          ok(await eye.run('alter sequence jt_s.t_i_seq rename to odd; create sequence jt_s.t_i_seq start 7'))
          await play(instead)
          ok(await eye.run('insert into jt_s.t(k) values (4)'))
          assert.deepEqual(await eye.rows('select i from jt_s.t where k = 4'), [[101]])
          assert.deepEqual(await at('jt_s.t_i_seq'), [7, false])
          // Another column, whose sequence was given up or told to begin elsewhere, and one of the same name in another schema.
          for (const s of [
            fresh,
            'drop schema jt_x cascade; create schema jt_x; create sequence jt_x.t_id_seq',
            "create table jt_s.t(id serial primary key, gone serial, r int generated by default as identity, c text default 'x GENERATED ALWAYS AS IDENTITY', a int generated always as identity, k int)",
            "alter table jt_s.t alter id set default nextval('jt_x.t_id_seq'), alter gone drop default, alter gone drop not null, alter r restart with 100",
            'alter sequence jt_s.t_gone_seq increment 2',
            'create sequence jt_s.late; alter sequence jt_s.late restart with 100',
            "create table jt_s.l(id int default nextval('jt_s.late'), k int); insert into jt_s.l values (5, 1)",
            'insert into jt_s.t(id, r, k) values (1, 5, 1)'
          ])
            ok(await eye.run(s))
          await h.m['data.changes']({
            ds: h.ds,
            ref: { schema: 'jt_s', name: 't', kind: 'table' },
            changes: [{ type: 'insert', values: { id: 2, gone: 9, r: 6, k: 2 } } as never]
          })
          assert.deepEqual(await at('jt_s.t_gone_seq'), [1, false])
          assert.deepEqual(await at('jt_x.t_id_seq'), [2, true])
          const [all, again] = [await write({ ddl: true, empty: false }), await write({ tables: ['t'], ddl: false, empty: true })]
          ok(await eye.run('drop schema jt_s cascade; create schema jt_s; alter sequence jt_x.t_id_seq restart'))
          await play(all)
          await play(again)
          ok(await eye.run('insert into jt_s.t(k) values (3)'))
          assert.deepEqual(await eye.rows('select * from jt_s.t where k = 3'), [[3, null, 100, 'x GENERATED ALWAYS AS IDENTITY', 3, 3]])
          assert.deepEqual(await at('jt_s.t_gone_seq'), [1, false])
          assert.deepEqual(await at('jt_s.late'), [100, false])
        } finally {
          await h.service.stop()
        }
      }
    } finally {
      await clean().catch(() => {})
      await eye.service.stop()
    }
  })
  for (const [x, make, says] of [
    [
      EACH[1]!,
      'create table jt_dd(id number(9) generated always as identity (start with 5 increment by 3 maxvalue 900 cache 7 order) primary key, k number unique, t clob)',
      /"ID" NUMBER\S* GENERATED ALWAYS AS IDENTITY .*INCREMENT BY 3 .*CACHE 7 .*ORDER/
    ],
    [EACH[0]!, 'create table jt_dd(id bigint identity(5, 3) primary key, k int)', /\[id\] bigint IDENTITY\(5,3\)/],
    [
      EACH[2]!,
      'create table jt_dd(id bigint generated always as identity (start with 5 increment by 3) primary key, s serial, k int)',
      /"id" (bigint|int8) GENERATED ALWAYS AS IDENTITY \(INCREMENT BY 3 [^)]* START WITH 5\)[\s\S]*INCREMENT BY 2 .* RESTART WITH 7/
    ]
  ] as const)
    test(`${x.name}: the definition of a table says how it numbers its rows, and makes the same`, SLOW, async () => {
      for (const src of [await x.over(), x.own]) {
        const h = await connect(src),
          serial = x.schema === 'public',
          oracle = x.schema === 'SYSTEM',
          drop = `drop table if exists jt_dd${serial ? '; drop sequence if exists "jt odd"' : ''}`
        try {
          for (const s of [
            drop,
            make,
            ...(oracle ? ['create index jt_ddi on jt_dd(k, id)', "comment on column jt_dd.k is 'it''s'"] : []),
            ...(serial ? ['alter sequence jt_dd_s_seq increment 2 start 7 restart', 'alter sequence jt_dd_s_seq rename to "jt odd"'] : [])
          ])
            ok(await h.run(s))
          const ref = { schema: x.schema, name: oracle ? 'JT_DD' : 'jt_dd', kind: 'table' as const },
            ddl = await h.m.ddl({ ds: h.ds, ref })
          assert.match(ddl, says)
          ok(await h.run(drop))
          // Another one that has the name of the old.
          if (serial) ok(await h.run('create sequence "jt odd" increment 4'))
          assert.equal((await file(h, ddl)).error, undefined)
          for (const k of [1, 2]) ok(await h.run(`insert into jt_dd(k) values (${k})`))
          assert.deepEqual((await h.rows('select id from jt_dd order by k')).map(Number), [5, 8])
          if (serial) {
            assert.deepEqual((await h.rows('select s from jt_dd order by k')).map(Number), [7, 9])
            assert.deepEqual(await h.rows("select increment_by, last_value from pg_sequences where sequencename = 'jt odd'"), [[4, null]])
          }
          // A serial column comes back as an identity from what a JDBC driver tells.
          if (src === x.own && !oracle)
            assert.equal(await h.m.ddl({ ds: h.ds, ref }).then((d) => d.replace(/PK__\w+/g, 'PK')), ddl.replace(/PK__\w+/g, 'PK'))
          // A file with the structure does the same.
          const { file: id } = (
            await done(
              h,
              h.m['export.start']({
                ds: h.ds,
                name: 'd.sql',
                from: { type: 'dump', schema: x.schema, tables: [ref.name], ddl: true, data: true, empty: false },
                options: { format: 'sql-insert' }
              })
            )
          ).value as { file: string }
          const { data } = await h.m['file.read']({ id, offset: 0, length: 640000 })
          ok(await h.run(drop))
          await done(h, h.m['script.start']({ ds: h.ds, file: await h.m['file.put']({ data }) }))
          for (const k of [3, 4]) ok(await h.run(`insert into jt_dd(k) values (${k})`))
          assert.deepEqual((await h.rows('select id from jt_dd order by k')).map(Number), [5, 8, 11, 14], src.kind)
          if (oracle)
            assert.deepEqual(
              await h.rows(
                "select (select count(*) from user_indexes where table_name = 'JT_DD' and index_name = 'JT_DDI'), (select count(*) from user_col_comments where table_name = 'JT_DD' and comments = 'it''s') from dual"
              ),
              // Its JDBC driver tells of no remarks.
              [[1, src === x.own ? 1 : 0]]
            )
          if (src.kind !== 'sqlserver' && x.schema !== 'dbo') assert.ok((await one(h, 'insert into jt_dd(id, k) values (99, 9)')).error)
        } finally {
          await h.run(drop).catch(() => {})
          await h.service.stop()
        }
      }
    })
  test('MySQL: a stop says that nothing was saved, but for what may commit on its way', async () => {
    const my = at('mysql', 3306),
      h = await connect({
        kind: 'jdbc',
        user: 'root',
        jdbc: (await custom(
          `jdbc:mysql://${my.host}:${my.port}/?allowPublicKeyRetrieval=true&useSSL=false`,
          'com/mysql/mysql-connector-j/9.1.0/mysql-connector-j-9.1.0.jar',
          '005fb1d513278e1a9767dfa80ea9d8d7ee909f1a'
        ))!
      })
    try {
      for (const sql of [
        'drop database if exists jt_my',
        'create database jt_my',
        'create table jt_my.a(a int)',
        'insert into jt_my.a values (1), (2)',
        'create procedure jt_my.p() begin insert into jt_my.a values (9); commit; update jt_my.a set a = a + sleep(9); end'
      ])
        assert.equal((await one(h, sql)).error, undefined)
      for (const sql of [
        'update jt_my.a set a = a + 1 + sleep(9)',
        'delete from jt_my.a where sleep(9) = 0',
        'insert into jt_my.a select a + sleep(9) from jt_my.a where sleep(9) = 0'
      ])
        assert.equal((await one(h, sql, 400)).error, 'Cancelled', sql)
      assert.deepEqual(await h.rows('select a from jt_my.a order by a'), [[1], [2]])
      const s = await file(h, 'insert into jt_my.a values (3);\nselect 1;')
      assert.equal(s.error, undefined)
      const p = await one(h, 'call jt_my.p()', 700)
      assert.match(p.error!, /not known whether/)
      assert.deepEqual(await h.rows('select a from jt_my.a order by a'), [[1], [2], [3], [9]])
    } finally {
      await h.run('drop database if exists jt_my').catch(() => {})
      await h.service.stop()
    }
  })
  // One that can be stopped at any moment, unlike a sleep.
  const long = (i: number) => `insert into jt_ora select count(*) + ${i} from (select level from dual connect by level < 1e8)`
  test('Oracle: what was cancelled in a transaction is not in it, and what was there stays', async () => {
    const x = EACH[1]!,
      eye = await connect(x.own),
      drop = () => eye.run('drop table jt_mt', { keepGoing: true })
    try {
      await drop()
      ok(await eye.run('create table jt_mt(k number, a number)'))
      for (const src of [x.own, await x.over()]) {
        const h = await connect(src),
          put = (k: number) => `insert into jt_mt select ${k}, level from dual connect by level <= 2000`,
          has = async () => (await eye.rows('select k, count(*) from jt_mt group by k order by k')).map((r) => r.map(Number)),
          seen = { done: 0, cancelled: 0 }
        try {
          assert.equal((await one(h, 'select 1 from dual')).error, undefined)
          await h.m['tx.mode']({ ds: h.ds, session: 's', mode: 'manual' })
          let wait = 4
          for (let i = 0; i < 120; i++) {
            assert.equal((await one(h, 'insert into jt_mt values (1, 0)')).error, undefined)
            const { error } = await one(h, put(2), wait)
            assert.ok(!error || error === 'Cancelled', error)
            seen[error ? 'cancelled' : 'done']++
            wait = error ? wait * 1.1 : wait * 0.9
            assert.equal((await one(h, 'insert into jt_mt values (3, 0)')).error, undefined)
            await h.m['tx.finish']({ ds: h.ds, session: 's', how: 'commit' })
            assert.deepEqual(await has(), [[1, 1], ...(error ? [] : [[2, 2000]]), [3, 1]], error ?? 'done')
            ok(await eye.run('delete from jt_mt where k > 0'))
          }
          assert.ok(seen.done > 5 && seen.cancelled > 5, JSON.stringify(seen))
          // One that commits on its way cannot be taken back.
          const { error } = await one(
            h,
            'begin insert into jt_mt values (7, 0); commit; insert into jt_mt select count(*), 0 from all_objects a, all_objects b, all_objects c; end;',
            1500
          )
          assert.match(error!, /not known whether/)
          await h.m['tx.finish']({ ds: h.ds, session: 's', how: 'rollback' })
          assert.deepEqual(await has(), [[7, 1]])
          ok(await eye.run('delete from jt_mt where k > 0'))
        } finally {
          await h.service.stop()
        }
      }
    } finally {
      await drop().catch(() => {})
      await eye.service.stop()
    }
  })
  test('a whole schema over JDBC holds the sequences that no column has for itself', async () => {
    const pg_ = EACH[2]!,
      ms_ = EACH[0]!,
      ora_ = EACH[1]!
    for (const [x, schema, clean, fresh, make, next] of [
      [
        pg_,
        'jt_w',
        ['drop schema if exists jt_w cascade'],
        'create schema jt_w',
        [
          'create table jt_w.t(id bigint default nextval(\'jt_w."Q 1"\') primary key, s serial, c serial, i int generated always as identity, k int)',
          "alter table jt_w.t alter c set default nextval('jt_w.t_c_seq') + 1000",
          'alter sequence jt_w.t_c_seq increment 2'
        ],
        10
      ],
      [
        ms_,
        'jt_w',
        [
          'drop table if exists jt_w.t',
          'drop table if exists jt_w.v',
          'drop sequence if exists jt_w.[Q 1], jt_w.free, jt_w.two',
          'drop schema if exists jt_w'
        ],
        'create schema jt_w',
        [
          'create table jt_w.t(id bigint default next value for jt_w.[Q 1] primary key, i int identity, k int)',
          'create table jt_w.v(id bigint default next value for jt_w.[Q 1] primary key, f bigint default next value for jt_w.two, k int)'
        ],
        10
      ],
      [
        ora_,
        'JT_W',
        ['drop user jt_w cascade'],
        'create user jt_w no authentication quota unlimited on users',
        [
          'create table jt_w.t(id number default jt_w."Q 1".nextval primary key, i number generated always as identity, k number)',
          'create index jt_w.fx on jt_w.t(upper(k), id desc)',
          'create table jt_w.u(id number generated by default on null as identity (increment by 2) primary key, k number)',
          'create sequence jt_w.done maxvalue 2 nocache'
        ],
        10
      ]
    ] as const) {
      const h = await connect(await x.over()),
        eye = await connect(x.own),
        drop = async () => {
          for (const s of clean) await eye.run(s, { keepGoing: true })
        },
        q = x === ms_ ? 'jt_w.[Q 1]' : 'jt_w."Q 1"'
      try {
        await drop()
        for (const s of [
          fresh,
          `create sequence ${q} start with 10 increment by 5${x === ora_ ? ' nocache' : ''}`,
          'create sequence jt_w.free start with 3',
          'create sequence jt_w.two start with 1',
          ...make
        ])
          ok(await eye.run(s))
        for (const k of [1, 2]) ok(await eye.run(`insert into jt_w.t(k) values (${k})`))
        if (x === ms_) ok(await eye.run('insert into jt_w.v(id, k) values (1, 1)'))
        if (x === ora_)
          for (const s of [
            'insert into jt_w.u values (null, 1)',
            'insert into jt_w.u values (null, 2)',
            'select jt_w.done.nextval from dual',
            'select jt_w.done.nextval from dual'
          ])
            ok(await eye.run(s))
        const { file: id } = (
          await done(
            h,
            h.m['export.start']({
              ds: h.ds,
              name: 'd.sql',
              from: { type: 'dump', schema, ddl: true, data: true, empty: false },
              options: { format: 'sql-insert' }
            })
          )
        ).value as { file: string }
        const { data } = await h.m['file.read']({ id, offset: 0, length: 640000 })
        assert.match(Buffer.from(data, 'base64').toString(), /^-- Not in this file: what the JDBC driver does not tell/m)
        await drop()
        ok(await eye.run(fresh))
        await done(h, h.m['script.start']({ ds: h.ds, file: await h.m['file.put']({ data }) }))
        ok(await eye.run('insert into jt_w.t(k) values (3)'))
        assert.deepEqual(
          (await eye.rows('select id, i, k from jt_w.t order by k')).map((r) => r.map(Number)),
          [
            [next, 1, 1],
            [next + 5, 2, 2],
            [next + 10, 3, 3]
          ],
          x.name
        )
        const free =
          x === pg_ ? "select nextval('jt_w.free')" : x === ms_ ? 'select next value for jt_w.free' : 'select jt_w.free.nextval from dual'
        assert.equal(Number((await eye.rows(free))[0]![0]), 3)
        if (x === ms_) {
          ok(await eye.run('insert into jt_w.v(k) values (2)'))
          assert.deepEqual(
            (await eye.rows('select id, f, k from jt_w.v order by k')).map((r) => r.map(Number)),
            [
              [1, 1, 1],
              [25, 2, 2]
            ]
          )
        }
        if (x === pg_) {
          assert.deepEqual(await eye.rows('select c from jt_w.t order by k'), [[1001], [1003], [1005]])
          assert.deepEqual(await eye.rows('select last_value, is_called from jt_w.t_c_seq'), [[5, true]])
        }
        if (x === ora_) {
          ok(await eye.run('insert into jt_w.u values (null, 3)'))
          assert.deepEqual((await eye.rows('select id from jt_w.u order by k')).map(Number), [1, 3, 5])
          assert.match((await eye.run('select jt_w.done.nextval from dual')).statements[0]!.error!, /ORA-08004/)
          const [fx] = (await eye.rows("select dbms_metadata.get_ddl('INDEX', 'FX', 'JT_W') from dual"))[0]!
          assert.match(String(fx), /\(UPPER\(.*"K".*\), "ID" DESC\)/)
        }
        if (x === ora_)
          assert.equal(Number((await eye.rows("select count(*) from all_ind_expressions where index_owner = 'JT_W'"))[0]![0]), 2)
      } finally {
        await drop()
        await h.service.stop()
        await eye.service.stop()
      }
    }
  })
  const MY: (typeof EACH)[number][] = (
    [
      ['MySQL', 'mysql', 'com/mysql/mysql-connector-j/9.1.0/mysql-connector-j-9.1.0.jar', '005fb1d513278e1a9767dfa80ea9d8d7ee909f1a'],
      [
        'MariaDB',
        'mariadb',
        'org/mariadb/jdbc/mariadb-java-client/3.5.1/mariadb-java-client-3.5.1.jar',
        '1151269d76927b782351eaa15e981c56abc7717f'
      ]
    ] as const
  ).map(([name, kind, path, sha1]) => ({
    name,
    schema: '',
    own: { kind, user: 'root', options: { allowPublicKeyRetrieval: 'true' }, ...at(kind, 3306) },
    over: async () => ({
      kind: 'jdbc',
      user: 'root',
      jdbc: (await custom(
        `jdbc:${kind}://${at(kind, 3306).host}:${at(kind, 3306).port}/${kind === 'mysql' ? '?allowPublicKeyRetrieval=true&useSSL=false' : ''}`,
        path,
        sha1
      ))!
    })
  }))
  const oracleAt = (s: string) => [
    `create table ${s}.T(id number constraint T_PK primary key, a number, b number, c varchar2(20), d number constraint T_U unique)`,
    `create index ${s}.I_DESC on ${s}.T(a desc, b)`,
    `create index ${s}.I_EXP on ${s}.T(lower(c), a)`,
    `create bitmap index ${s}.I_BIT on ${s}.T(b)`,
    `create index ${s}.I_REV on ${s}.T(c, b) reverse`,
    `create table ${s}.K(id number constraint K_FK references ${s}.T(id))`,
    `create index ${s}.K_IX on ${s}.K(id)`
  ]
  for (const [x, schema, make, drop, seen] of [
    [
      EACH[0]!,
      'jx',
      [
        'create schema jx',
        'create table jx.t(id int not null constraint jx_pk primary key nonclustered, a int, b int, c varchar(20), d int constraint jx_u unique)',
        'create table jx.two(a int, b int, constraint jx_two primary key (a, b desc))',
        'create index i_desc on jx.t(a desc, b)',
        'create clustered index i_clu on jx.t(b)',
        'create index i_inc on jx.t(a) include (c, d)',
        'create unique index i_flt on jx.t(b) where b is not null'
      ],
      ['drop table if exists jx.t, jx.two', 'drop schema if exists jx'],
      [/i_desc.*\[?a\]? DESC/i, /INCLUDE \(/, /WHERE /]
    ],
    [
      EACH[2]!,
      'jx',
      [
        'create schema jx',
        'create table jx.t(id int primary key, a int, b int, c varchar(20), d int unique, j jsonb, r int4range, constraint t_def unique (a, b) deferrable initially deferred, exclude using gist (r with &&))',
        'create index i_desc on jx.t(a desc nulls last, b)',
        'create index i_exp on jx.t(lower(c), a)',
        'create index i_inc on jx.t(a) include (c)',
        'create unique index i_flt on jx.t(b) where a > 3',
        'create index i_gin on jx.t using gin (j)',
        'create index i_ops on jx.t(c varchar_pattern_ops)'
      ],
      ['drop schema if exists jx cascade'],
      [/DESC NULLS LAST/, /lower\(/, /INCLUDE \(/, /WHERE /, /gin/, /varchar_pattern_ops/, /DEFERRABLE/, /EXCLUDE/]
    ],
    ...MY.map((x) => [
      x,
      'jx',
      [
        'create database jx',
        `create table jx.t(id int primary key, a int, b int, c varchar(200), d int unique, e text)`,
        'create table jx.two(a int, b int, primary key (a, b desc))',
        'create index i_desc on jx.t(a desc, b)',
        'create index i_cut on jx.t(c(10))',
        'create fulltext index i_full on jx.t(e)'
      ],
      ['drop database if exists jx'],
      [/i_desc.*DESC/, /\(10\)/, /FULLTEXT/]
    ]),
    [
      EACH[1]!,
      'JX_S',
      [
        // For the driver _ stands for any character, so one is taken for the other.
        ...['JX_S', 'JXXS'].flatMap((s) => [`create user ${s} no authentication quota unlimited on users`, ...oracleAt(s)]),
        'create table JX_S."A/B"("I/D" number primary key, x number)',
        'create index JX_S."X/Y" on JX_S."A/B"(x)',
        'create table JX_S."A_B"(id number primary key)',
        'create table JX_S."AXB"(id2 number primary key)'
      ],
      ['drop user JX_S cascade', 'drop user JXXS cascade'],
      [/I_DESC.*DESC/, /LOWER\(/, /BITMAP/, /I_REV.*REVERSE/, /"X\/Y"/]
    ]
  ] as [(typeof EACH)[number], string, string[], string[], RegExp[]][])
    test(
      `${x.name}: keys and indexes are the same over JDBC`,
      calm(async () => {
        const eye = await connect(x.own),
          over = await x.over(),
          h = await connect(over),
          clear = async () => {
            for (const s of drop) await eye.run(s, { keepGoing: true })
          },
          all = async (at: H, kind: DbKind) =>
            Object.fromEntries(
              (await at.m['tree.model']({ ds: at.ds, schema }))
                .filter((t) => t.kind === 'table')
                .map((t) => [
                  t.name,
                  {
                    columns: t.columns.map((c) => c.name),
                    key: t.primaryKey?.columns,
                    down: t.primaryKey?.desc,
                    refers: t.foreignKeys.map((f) => [f.columns, f.refSchema ?? schema, f.refTable, f.refColumns]),
                    indexes: t.indexes.map((i) => indexDdl(written(kind), { schema, name: t.name }, i)).sort()
                  }
                ])
            )
        try {
          await clear()
          for (const s of make) ok(await eye.run(s))
          const own = await all(eye, x.own.kind),
            text = JSON.stringify(own).replaceAll('\\"', '"')
          for (const r of seen) assert.match(text, r)
          assert.deepEqual(await all(h, spoken(over as DataSource).kind), own)
        } finally {
          await clear()
          await h.service.stop()
          await eye.service.stop()
        }
      })
    )
  test('SQL Server over JDBC: what the catalog does not tell is not guessed, nor changed for that', async () => {
    const x = EACH[0]!,
      h = await connect(await x.over()),
      eye = await connect(x.own),
      drop = 'drop table if exists jt_dark'
    try {
      ok(await eye.run(`${drop}; create table jt_dark(a int, b int, c int, constraint jt_dark_pk primary key (a, b desc))`))
      ok(await eye.run('create unique index jt_dark_i on jt_dark(c) where c > 0'))
      const ref = { schema: 'dbo', name: 'jt_dark', kind: 'table' as const },
        read = async (y: H) => [(await y.m['tree.table']({ ds: y.ds, ref }))!],
        bright = await read(eye)
      assert.deepEqual([bright[0]!.primaryKey!.desc, bright[0]!.indexes.length, bright[0]!.unknown], [['b'], 1, undefined])
      dark = 'ALL_THE_SAME'
      assert.equal((await read(h))[0]!.unknown, undefined)
      dark = 'FROM sys.indexes'
      const dim = await read(h)
      assert.deepEqual([dim[0]!.primaryKey!.columns, dim[0]!.indexes, dim[0]!.unknown], [['a', 'b'], [], ['indexes', 'direction']])
      for (const [p, q] of [
        [bright, dim],
        [dim, bright]
      ] as const)
        assert.deepEqual(
          diffSchemas('jdbcms', p, q).map((d) => [d.status, d.sql, d.after]),
          [['same', [], []]]
        )
      assert.match(
        await h.m.ddl({ ds: h.ds, ref }),
        /^-- Could not be read: its indexes, which columns of its primary key run downwards\.\n/
      )
    } finally {
      dark = ''
      await eye.run(drop)
      await h.service.stop()
      await eye.service.stop()
    }
  })
  test('another database over JDBC: what has no word for one thing may still have failed to tell another', async () => {
    const x = EACH[2]!,
      { connect: open } = jdbc,
      fails: Record<string, string> = {}
    let h: H | undefined
    const eye = await connect(x.own)
    try {
      ok(
        await eye.run(
          'drop schema if exists jt_else cascade; create schema jt_else; create table jt_else.t(a int primary key, b int unique)'
        )
      )
      jdbc.connect = async (cfg) => {
        const c = await open(cfg),
          j = c as unknown as { meta(what: string, ...more: unknown[]): Promise<unknown>; version: string },
          meta = j.meta.bind(c),
          run = c.run.bind(c)
        if (cfg.source.jdbc?.url.includes('ApplicationName=else')) {
          // Its catalog is none that is known here.
          j.version = 'Elsewhere 1'
          j.meta = async (what, ...more) => {
            if (fails[what]) throw Object.assign(new Error('no'), { code: fails[what] })
            return meta(what, ...more)
          }
          c.run = async (sql, ...more) => {
            if (sql.includes('i.indisunique AS uq')) throw new Error('no such catalog')
            return run(sql, ...more)
          }
        }
        return c
      }
      const src = await x.over()
      h = await connect({
        ...src,
        jdbc: { ...src.jdbc!, url: `${src.jdbc!.url}${src.jdbc!.url.includes('?') ? '&' : '?'}ApplicationName=else` }
      })
      const read = async () => (await h!.m['tree.table']({ ds: h!.ds, ref: { schema: 'jt_else', name: 't', kind: 'table' } }))!
      assert.deepEqual([(await read()).unknown, (await read()).indexes.length], [undefined, 1])
      fails['fk'] = '0A000'
      let t = await read()
      assert.deepEqual([t.unknown, t.spare], [['foreign keys'], true])
      fails['index'] = '42501'
      t = await read()
      assert.deepEqual([t.unknown, t.spare], [['foreign keys', 'indexes'], undefined])
      assert.match(diffSchemas('jdbcpg', [t], [])[0]!.sql[0]!, /^-- Could not be read: its foreign keys, its indexes\.\nCREATE TABLE /)
    } finally {
      jdbc.connect = open
      await h?.service.stop()
      await eye.run('drop schema if exists jt_else cascade')
      await eye.service.stop()
    }
  })
  test('SQL Server over JDBC: a name is not a pattern', async () => {
    const x = EACH[0]!,
      h = await connect(await x.over()),
      eye = await connect(x.own),
      names = ['jt_[a]', 'jt_a', 'jt_%', 'jt__'],
      q = (n: string) => `[${n.replaceAll(']', ']]')}]`,
      drop = async () => {
        for (const n of names) for (const s of [`drop table ${q(n)}.${q(n)}`, `drop schema ${q(n)}`]) await eye.run(s, { keepGoing: true })
      }
    try {
      await drop()
      for (const [i, n] of names.entries())
        for (const s of [
          `create schema ${q(n)}`,
          `create table ${q(n)}.${q(n)}(c${i} int primary key)`,
          `insert into ${q(n)}.${q(n)} values (${i})`
        ])
          ok(await eye.run(s))
      for (const [i, n] of names.entries()) {
        const l = await h.m['tree.model']({ ds: h.ds, schema: n })
        assert.deepEqual(
          l.map((t) => [t.name, t.columns.map((c) => c.name), t.primaryKey?.columns]),
          [[n, [`c${i}`], [`c${i}`]]],
          n
        )
        assert.deepEqual(
          (await h.m['tree.objects']({ ds: h.ds, schema: n })).filter((o) => o.kind === 'table').map((o) => o.name),
          [n]
        )
      }
    } finally {
      await drop()
      await h.service.stop()
      await eye.service.stop()
    }
  })
  test('Oracle: blocks run, a stop has a certain answer, and cursors do not pile up', async () => {
    const x = EACH[1]!,
      over = await connect(await x.over()),
      own = await connect(x.own),
      eye = await connect(x.own),
      drop = () => eye.run('drop table jt_ora; drop function jt_nap; drop package jt_keep', { keepGoing: true })
    try {
      await drop()
      ok(await eye.run('create table jt_ora(a number)'))
      ok(await eye.run('create function jt_nap(n number) return number is begin dbms_session.sleep(n); return 1; end;'))
      for (const x of [
        'create package jt_keep as cursor k is select level + 10 n from dual connect by level < 9; d integer; procedure o; function s return number; function f return number; end;',
        "create package body jt_keep as procedure o is x integer; begin open k; d := dbms_sql.open_cursor; dbms_sql.parse(d, 'select 7 from dual', dbms_sql.native); x := dbms_sql.execute(d); end; function s return number is begin o; return 0; end; function f return number is x number; begin if dbms_sql.fetch_rows(d) <> 1 then return 0; end if; fetch k into x; return x; end; end;"
      ])
        assert.equal((await one(eye, x)).error, undefined)
      for (const h of [over, own]) {
        const s = await file(
          h,
          'insert into jt_ora values (1);\nbegin insert into jt_ora values (2); insert into jt_ora values (3); end;\n/\ninsert into jt_ora values (4);'
        )
        assert.equal(s.error, undefined)
        assert.equal((await one(h, 'begin insert into jt_ora values (5); end;', undefined, 'b')).error, undefined)
        assert.equal(Number((await eye.rows('select count(*) from jt_ora'))[0]![0]), 5)
        // In a transaction of its own a block is part of it.
        await h.m['tx.mode']({ ds: h.ds, session: 'm', mode: 'manual' })
        assert.equal((await one(h, 'begin insert into jt_ora values (6); end;', undefined, 'm')).error, undefined)
        await h.m['tx.finish']({ ds: h.ds, session: 'm', how: 'rollback' })
        assert.equal(Number((await eye.rows('select count(*) from jt_ora'))[0]![0]), 5)
        ok(await eye.run('delete from jt_ora where a > 0'))
        assert.equal(
          (await one(h, 'insert into jt_ora select count(*) from all_objects a, all_objects b, all_objects c', 1500)).error,
          'Cancelled'
        )
        const sid = String((await h.rows("select sys_context('userenv', 'sid') from dual"))[0]![0]),
          open = async () =>
            Number(
              (
                await eye.rows(
                  `select value from v$sesstat t join v$statname n on n.statistic# = t.statistic# where n.name = 'opened cursors current' and sid = ${sid}`
                )
              )[0]![0]
            ),
          before = await open()
        let saved = 0
        for (let i = 0; i < 420; i++)
          if (!(await one(h, i % 6 ? long(i) : 'insert into jt_ora select jt_nap(0.05) from dual', 15)).error) saved++
        const after = await open()
        assert.ok(after < 300, `${h === over ? 'JDBC' : 'own'}: ${before} cursors, then ${after}`)
        assert.equal(Number((await eye.rows('select count(*) from jt_ora'))[0]![0]), saved)
        // What a package keeps open is not closed with them, whatever opened it.
        const kept = async () => (await h.run('select jt_keep.f from dual', { session: 'b' })).statements[0]!
        assert.equal((await one(h, 'select jt_keep.s from dual', undefined, 'b')).error, undefined)
        let halted = 0
        for (let i = 0; i < 110; i++) if ((await one(h, long(i), 25, 'b')).error === 'Cancelled') halted++
        assert.ok(halted > 90, `${halted} were stopped`)
        for (let i = 0; i < 40; i++) assert.equal((await one(h, `select ${i} from dual`, undefined, 'b')).error, undefined)
        // An error that only speaks of the limit is none of it.
        assert.match(
          (await one(h, "begin raise_application_error(-20001, 'see' || chr(10) || 'ORA-01000: maximum'); end;", undefined, 'b')).error!,
          /ORA-20001/
        )
        const next = await kept()
        assert.equal(next.error, undefined)
        assert.deepEqual((await h.m['result.page']({ id: next.result!.id, offset: 0, limit: 5 })).rows, [[11]])
        // Where there are too many all the same, the session goes on, as it was.
        ok(await h.run('alter session set nls_date_format = \'YYYY"x"\''))
        const as = () => h.rows("select sys_context('userenv', 'sid') || ' ' || to_char(sysdate) from dual"),
          was = await as(),
          leak = (n: number) =>
            one(
              h,
              `declare c integer; begin for i in 1..${n} loop c := dbms_sql.open_cursor; dbms_sql.parse(c, 'select 1 from dual', dbms_sql.native); end loop; exception when others then if sqlcode <> -1000 then raise; end if; end;`
            ),
          two = 'declare x number; begin select 1 into x from dual; end;'
        await leak(250)
        await h.rows('select 250 from dual')
        await leak(300)
        // It may have saved a part of what it does, so it is not done again.
        const full = (await one(h, two)).error
        if (full) assert.match(full, /ORA-01000/)
        for (let i = 0; i < 40; i++) assert.deepEqual(await h.rows(`select ${i} from dual`), [[i]])
        assert.equal((await one(h, two)).error, undefined)
        assert.deepEqual(await as(), was)
        ok(await eye.run('delete from jt_ora where a > 0'))
      }
    } finally {
      for (const y of [over, own]) await y.service.stop()
      await drop().catch(() => {})
      await eye.service.stop()
    }
  })
})
