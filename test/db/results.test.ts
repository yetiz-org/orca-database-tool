import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { DataSource } from '../../src/shared/types.ts'
import { at, connect, ok } from './env.ts'

const dir = mkdtempSync(join(tmpdir(), 'odbt-results-'))
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
const KINDS = {
  postgres: { source: { ...at('postgres', 5432), user: 'postgres' }, schema: 'public' },
  cockroachdb: { source: { ...at('cockroach', 26257), user: 'root', database: 'defaultdb' }, schema: 'public' },
  mysql: { source: { ...at('mysql', 3306), user: 'root', database: 'test' }, schema: 'test' },
  sqlserver: { source: { ...at('mssql', 1433), user: 'sa', database: 'tempdb', ssl: { mode: 'require' as const } }, schema: 'dbo' },
  mariadb: { source: { ...at('mariadb', 3306), user: 'root', database: 'odbt_results' }, schema: 'odbt_results' },
  oracle: { source: { ...at('oracle', 1521), user: 'system', database: 'FREEPDB1' }, schema: 'SYSTEM' },
  sqlite: { source: { file: join(dir, 'a.db'), options: { create: 'true' } }, schema: 'main' }
}
for (const [kind, { source, schema }] of Object.entries(KINDS) as [keyof typeof KINDS, { source: Partial<DataSource>; schema: string }][])
  test(`rows of a query are edited where it ran: ${kind}`, async () => {
    if (kind === 'mariadb') {
      const first = await connect({ kind, ...source, database: '' })
      ok(await first.run('create database if not exists odbt_results'))
      await first.service.stop()
    }
    const db = await connect({ kind, ...source }),
      T = 'odbt_result_edit',
      drop = `drop table if exists ${T}`,
      text = kind === 'sqlserver' ? 'nvarchar(50)' : 'varchar(50)',
      twice = kind === 'sqlserver' ? 'as (a * 2)' : `int generated always as (a * 2) ${kind === 'oracle' ? '' : 'stored'}`,
      // As the server keeps a name that is not quoted.
      N = (name: string) => (kind === 'oracle' ? name.toUpperCase() : name),
      see = (sql: string, columns: string[]) => db.m['result.table']({ ds: db.ds, session: 's', sql, columns })
    try {
      ok(await db.run(drop))
      ok(await db.run(`create table ${T} (a int not null, b int not null, name ${text}, twice ${twice}, primary key (a, b))`))
      ok(await db.run(`insert into ${T} (a, b, name) values (1, 1, 'one'), (1, 2, 'two')`))
      const all = await see(`select * from ${T} where a = 1 order by b`, ['a', 'b', 'name', 'twice'].map(N))
      assert.deepEqual([all?.ref.schema, all?.ref.name, all?.key, all?.keyAt], [schema, N(T), ['a', 'b'].map(N), [0, 1]])
      assert.deepEqual(
        all?.columns.map((c) => c && [c.name, c.nullable]),
        [[N('a'), false], [N('b'), false], [N('name'), true], null]
      )
      const some = await see(`select upper(t.name) as x, t.name as n, t.b, a from ${T} t`, ['x', 'n', 'b', 'a'].map(N))
      assert.deepEqual(
        [some?.columns.map((c) => c?.name), some?.keyAt],
        [
          [undefined, N('name'), N('b'), N('a')],
          [3, 2]
        ]
      )
      // Without all of the key, twice the same, or not what came back.
      assert.equal(await see(`select a, name from ${T}`, ['a', 'name'].map(N)), null)
      assert.equal(await see(`select * from ${T}`, [N('a')]), null)
      assert.deepEqual(
        (await see(`select a, b, name, name as n2 from ${T}`, ['a', 'b', 'name', 'n2'].map(N)))?.columns.map((c) => c?.name),
        [N('a'), N('b'), N('name'), undefined]
      )
      assert.equal(await see('select * from odbt_not_there', [N('a')]), null)

      // In the transaction of the console, and gone with it.
      await db.m['tx.mode']({ ds: db.ds, session: 's', mode: 'manual' })
      const change = (name: string) =>
        db.m['data.changes']({
          ds: db.ds,
          session: 's',
          ref: all!.ref,
          changes: [{ type: 'update', key: { [N('a')]: 1, [N('b')]: 2 }, values: { [N('name')]: name } }]
        })
      assert.match(
        (
          await db.m['data.changes']({
            ds: db.ds,
            ref: all!.ref,
            dryRun: true,
            changes: [{ type: 'delete', key: { [N('a')]: 1, [N('b')]: 2 } }]
          })
        )[0]!,
        /DELETE FROM/
      )
      await change('changed')
      assert.deepEqual(await db.rows(`select name from ${T} order by b`), [['one'], ['changed']])
      assert.equal((await db.m['session.state']({ ds: db.ds, session: 's' })).inTx, true)
      await db.m['tx.finish']({ ds: db.ds, session: 's', how: 'rollback' })
      assert.deepEqual(await db.rows(`select name from ${T} order by b`), [['one'], ['two']])
      await db.m['tx.finish']({ ds: db.ds, session: 's', how: 'rollback' })
      await db.m['tx.mode']({ ds: db.ds, session: 's', mode: 'auto' })
      await change('kept')
      assert.deepEqual(await db.rows(`select name from ${T} order by b`), [['one'], ['kept']])
      await assert.rejects(
        db.m['data.changes']({
          ds: db.ds,
          session: 's',
          ref: all!.ref,
          changes: [{ type: 'update', key: { [N('a')]: 1 }, values: { [N('name')]: 'x' } }]
        }),
        /no key that names a single row/
      )
    } finally {
      await db.m['tx.finish']({ ds: db.ds, session: 's', how: 'rollback' }).catch(() => {})
      await db.run(kind === 'mariadb' ? 'drop database odbt_results' : drop)
      await db.service.stop()
    }
  })
test('a name stands for the table the session sees', async () => {
  const db = await connect({ kind: 'postgres', ...KINDS.postgres.source }),
    see = async (session = 's') =>
      (await db.m['result.table']({ ds: db.ds, session, sql: 'select * from odbt_twin', columns: ['id'] }))?.ref.schema
  try {
    ok(
      await db.run(
        'drop schema if exists odbt_a cascade; drop schema if exists odbt_b cascade; create schema odbt_a; create schema odbt_b; create table odbt_a.odbt_twin (id int primary key); create table odbt_b.odbt_twin (id int primary key)'
      )
    )
    ok(await db.run('set search_path to odbt_a'))
    ok(await db.run('set search_path to odbt_b', { session: 'other' }))
    assert.deepEqual([await see(), await see('other'), await see('third')], ['odbt_a', 'odbt_b', undefined])
    ok(await db.run('create view odbt_a.odbt_twin2 as select * from odbt_a.odbt_twin'))
    assert.equal(await db.m['result.table']({ ds: db.ds, session: 's', sql: 'select * from odbt_twin2', columns: ['id'] }), null)
  } finally {
    await db.run('drop schema if exists odbt_a cascade; drop schema if exists odbt_b cascade')
    await db.service.stop()
  }
})
