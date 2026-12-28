import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { DataSource, DbKind } from '../../src/shared/types.ts'
import { at, connect, ok } from './env.ts'
import { jar } from './jars.ts'

const SHOWN = 10,
  ALL = 3000
type Source = Partial<DataSource> & { kind: DbKind }
const ms = at('mssql', 1433),
  /** From a table to one that has none of its rows: what makes both, what is run, and what it leaves. */
  proc = (body: string, call = 'exec zw_p', name = 'zw_p') => [
    `drop procedure if exists ${name}`,
    `create procedure ${name} as begin set nocount on; ${body} end`,
    call
  ],
  T = {
    make: [
      'drop procedure if exists zw_p',
      'drop table if exists zw_a, zw_b, zw_c',
      'create table zw_a(x int)',
      'create table zw_b(x int)',
      `insert into zw_a select top ${ALL} row_number() over (order by a.object_id) from sys.all_columns a cross join sys.all_columns b`
    ],
    more: [
      ['insert into zw_b output inserted.x select x from zw_a'],
      ['select x into zw_c from zw_a', 'insert into zw_b select x from zw_c'],
      ['with n as (select x from zw_a) insert into zw_b select x from n'],
      ['select x from zw_a; insert into zw_b select x from zw_a'],
      ['select x from zw_a insert into zw_b select x from zw_a'],
      ['select x from zw_a begin tran insert into zw_b select x from zw_a select x from zw_a commit'],
      ['merge zw_b using zw_a on 1 = 0 when not matched then insert values (x);'],
      proc('select x from zw_a; insert into zw_b select x from zw_a;'),
      // At the start of a batch, its name alone calls it.
      proc('select x from zw_a; insert into zw_b select x from zw_a;', 'zw_p\nselect 1 as y'),
      proc('select x from zw_a; insert into zw_b select x from zw_a;', 'SelectOrders\nselect 1 as y', 'SelectOrders'),
      proc('select x from zw_a; insert into zw_b select x from zw_a;', 'Set@Orders\nselect 1 as y', 'Set@Orders')
    ]
  },
  series = (sql: string) => [
    'drop table if exists zw_a',
    'drop table if exists zw_b',
    'create table zw_a(x int)',
    'create table zw_b(x int)',
    sql
  ]
const cases: [string, (database: string) => Promise<Source>, string[], string[][]][] = [
  ['SQL Server', async (database) => ({ kind: 'sqlserver', user: 'sa', database, ssl: { mode: 'require' }, ...ms }), T.make, T.more],
  [
    'SQL Server over JDBC',
    async (database) => ({
      kind: 'jdbc',
      user: 'sa',
      jdbc: {
        preset: 'custom',
        url: `jdbc:sqlserver://${ms.host}:${ms.port};encrypt=false;databaseName=${database}`,
        jars: await jar(
          'com/microsoft/sqlserver/mssql-jdbc/12.8.1.jre11/mssql-jdbc-12.8.1.jre11.jar',
          '1f641274a8cc1ff71d05eb6d5c9f8e8a6d217c54'
        )
      }
    }),
    T.make,
    T.more
  ],
  [
    'PostgreSQL',
    async () => ({ kind: 'postgres', user: 'postgres', ...at('postgres', 5432) }),
    series(`insert into zw_a select generate_series(1, ${ALL})`),
    [['insert into zw_b select x from zw_a returning x'], ['with n as (insert into zw_b select x from zw_a returning x) select * from n']]
  ],
  [
    'CockroachDB',
    async () => ({ kind: 'cockroachdb', user: 'root', database: 'defaultdb', ...at('cockroach', 26257) }),
    series(`insert into zw_a select generate_series(1, ${ALL})`),
    [['insert into zw_b select x from zw_a returning x']]
  ],
  [
    'SQLite',
    async () => ({ kind: 'sqlite', file: join(await mkdtemp(join(tmpdir(), 'odbt-whole-')), 'a.db'), options: { create: 'true' } }),
    series(`insert into zw_a with recursive n(i) as (select 1 union all select i + 1 from n where i < ${ALL}) select i from n`),
    [['insert into zw_b select x from zw_a returning x']]
  ],
  [
    'MySQL',
    async () => ({ kind: 'mysql', user: 'root', database: 'mysql', ...at('mysql', 3306) }),
    series(
      `insert into zw_a with recursive n(i) as (select 1 union all select i + 1 from n where i < 1000) select i + k * 1000 from n, (select 0 k union select 1 union select 2) o`
    ),
    [
      ['insert into zw_b with n as (select x from zw_a) select x from n'],
      [
        'drop procedure if exists zw_p',
        'create procedure zw_p() begin select x from zw_a; insert into zw_b select x from zw_a; end',
        'call zw_p()',
        'drop procedure zw_p'
      ]
    ]
  ],
  [
    'MariaDB',
    async () => ({ kind: 'mariadb', user: 'root', database: 'mysql', ...at('mariadb', 3306) }),
    series(`insert into zw_a select seq from seq_1_to_${ALL}`),
    [['insert into zw_b select x from zw_a returning x']]
  ]
]
// What is shown has an end; what is written has none.
describe('a statement does all of its work, however few rows are shown', { concurrency: true }, () => {
  for (const [name, source, make, more] of cases)
    test(name, async () => {
      const check = async (h: Awaited<ReturnType<typeof connect>>) => {
        const run = async (l: string[]) => {
            const all = l.map((text) => ({ text }))
            // CockroachDB asks to do the last one again when another suite changes structures at the same time.
            for (const statements of name === 'CockroachDB' ? all.map((x) => [x]) : [all])
              for (let n = 0; ; n++) {
                const s = await h.wait(await h.m['exec.start']({ ds: h.ds, session: 's', maxRows: SHOWN, statements }))
                if (n < 9 && /^restart transaction/.test(s.statements.at(-1)?.error ?? '')) continue
                for (const x of ok(s).statements) if (x.result) assert.ok(x.result.rowCount <= SHOWN)
                break
              }
          },
          count = async (where = '') => Number((await h.rows(`select count(*) from zw_b ${where}`))[0]![0])
        await run(make)
        const wrong: string[] = []
        for (const l of [['insert into zw_b select x from zw_a'], ...more]) {
          await run(l)
          const n = await count()
          if (n !== ALL) wrong.push(`${l.join('; ')}: ${n}`)
          await run(['delete from zw_b where 1 = 1'])
        }
        await run(['insert into zw_b select x from zw_a', 'update zw_b set x = -1'])
        const changed = await count('where x = -1')
        if (changed !== ALL) wrong.push(`update: ${changed}`)
        await run(['delete from zw_b'])
        const left = await count()
        if (left) wrong.push(`delete: ${left} left`)
        assert.deepEqual(wrong, [])
      }
      // One of its own, as what is left in one that others are made from would be in all of them.
      const own = /^SQL Server/.test(name) ? `odbt_whole_${randomUUID().slice(0, 8)}` : undefined,
        master = own && (await connect({ kind: 'sqlserver', user: 'sa', database: 'master', ssl: { mode: 'require' }, ...ms }))
      let made = false,
        h: Awaited<ReturnType<typeof connect>> | undefined
      try {
        if (master) {
          ok(await master.run(`create database ${own}`))
          made = true
        }
        h = await connect(await source(own ?? ''))
        await check(h)
      } finally {
        try {
          if (!own) for (const t of ['a', 'b']) await h?.run(`drop table if exists zw_${t}`)
          await h?.service.stop()
        } finally {
          try {
            if (made)
              ok(await (master as typeof h)!.run(`alter database ${own} set single_user with rollback immediate; drop database ${own}`))
          } finally {
            if (master) await master.service.stop()
          }
        }
      }
    })
})
