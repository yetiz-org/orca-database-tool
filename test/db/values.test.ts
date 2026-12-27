import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { type Op, both, condition, opsOf } from '../../src/shared/filters.ts'
import { PW, at, connect, ok } from './env.ts'

/** Every condition there is, as the database itself understands it. */
const KINDS = {
  postgres: { ...at('postgres', 5432), user: 'postgres' },
  mysql: { ...at('mysql', 3306), user: 'root', database: 'test' },
  clickhouse: { ...at('clickhouse', 8123), user: 'default' },
  sqlserver: { ...at('mssql', 1433), user: 'sa', database: 'tempdb', ssl: { mode: 'require' as const } },
  sqlite: { file: join(tmpdir(), `odbt-values-${process.pid}.db`), options: { create: 'true' } },
  oracle: { ...at('oracle', 1521), user: 'system', database: 'FREEPDB1' },
  mongodb: { ...at('mongo', 27017), user: 'root', database: 'odbt' }
}
for (const [kind, source] of Object.entries(KINDS) as [keyof typeof KINDS, (typeof KINDS)['postgres']][])
  test(`filters and the values of a column: ${kind}`, async () => {
    const db = await connect({ kind, ...source }, 'file' in source ? undefined : PW),
      schema = {
        postgres: 'public',
        mysql: 'test',
        clickhouse: 'default',
        sqlserver: 'dbo',
        sqlite: 'main',
        oracle: 'SYSTEM',
        mongodb: 'odbt'
      }[kind],
      ref = {
        schema,
        name: kind === 'oracle' ? 'ODBT_VALUES' : 'odbt_values',
        kind: kind === 'mongodb' ? ('collection' as const) : ('table' as const)
      },
      drop = kind === 'mongodb' ? 'db.odbt_values.drop()' : 'drop table if exists odbt_values',
      data: [number, string | null][] = [
        [1, 'Apple'],
        [2, "it's 50%"],
        [3, null],
        [4, 'apple pie'],
        [5, 'Apple'],
        [6, '![pic](a_b)'],
        [7, 'x[pic](aXb)']
      ]
    try {
      await db.run(drop, { schema })
      if (kind === 'mongodb') await db.run(`db.odbt_values.insertMany(${JSON.stringify(data.map(([n, s]) => ({ n, s })))})`, { schema })
      else {
        const text = { clickhouse: 'Nullable(String)', sqlserver: 'nvarchar(50)' }[kind as string] ?? 'varchar(50)'
        ok(
          await db.run(
            `create table odbt_values (n int ${kind === 'clickhouse' ? '' : 'primary key'}, s ${text}) ${kind === 'clickhouse' ? 'engine = MergeTree order by n' : ''}`,
            { schema }
          )
        )
        const l = data.map(([n, s]) => `(${n}, ${s === null ? 'null' : `'${s.replace("'", "''")}'`})`).join(', ')
        ok(await db.run(`insert into odbt_values values ${l}`, { schema }))
      }
      const page = async (where: string) => {
          const p = await db.m['data.page']({ ds: db.ds, ref, offset: 0, limit: 100, where }),
            i = p.columns.findIndex((c) => c.name.toLowerCase() === 'n')
          return p.rows.map((r) => Number(r[i])).sort()
        },
        all = await db.m['data.page']({ ds: db.ds, ref, offset: 0, limit: 100 }),
        [n, s] = ['n', 's'].map((x) => all.columns.find((c) => c.name.toLowerCase() === x)!) as [any, any],
        want: [any, Op, (string | null)[], number[]][] = [
          [n, '>=', ['4'], [4, 5, 6, 7]],
          [s, 'contains', ['![pic]'], [6]],
          [s, 'contains', ['[pic]'], [6, 7]],
          [s, 'contains', ['a_b'], [6]],
          [n, '<', ['2'], [1]],
          [n, 'in', ['1', '3'], [1, 3]],
          [s, 'in', ['Apple', null], [1, 3, 5]],
          [s, 'null', [], [3]],
          [s, 'notnull', [], [1, 2, 4, 5, 6, 7]],
          [s, '=', ["it's 50%"], [2]],
          [s, 'contains', ['50%'], [2]],
          [s, 'contains', ['PPL'], [1, 4, 5]],
          [s, 'starts', ['apple'], [1, 4, 5]],
          [s, 'ends', ['PIE'], [4]],
          [s, 'notin', ['Apple', 'apple pie', null], [2, 6, 7]]
        ]
      for (const [c, op, v, is] of want) {
        assert.ok(opsOf(kind, c).includes(op))
        assert.deepEqual(await page(condition(kind, c, op, v)), is, `${kind}: ${c.name} ${op} ${v}`)
      }
      assert.deepEqual(await page(both(kind, condition(kind, n, '>', ['1']), condition(kind, s, 'contains', ['apple']))), [4, 5])
      if (kind !== 'mongodb') assert.equal(await db.m['data.count']({ ds: db.ds, ref, where: 'n > 3' }), 4)
      if (kind === 'mongodb') return
      const { values, more } = await db.m['data.values']({ ds: db.ds, ref, column: s })
      assert.equal(more, false)
      assert.deepEqual([values[0], values.length], [{ value: 'Apple', count: 2 }, 6])
      assert.ok(values.some((x) => x.value === null && x.count === 1))
      assert.equal((await db.m['data.values']({ ds: db.ds, ref, column: s, where: 'n > 3' })).values.length, 4)
      await assert.rejects(
        async () => db.m['data.values']({ ds: db.ds, ref, column: s, where: '1=1; drop table odbt_values' }),
        /cannot contain ;/
      )
    } finally {
      await db.run(drop, { schema })
      await db.service.stop()
      if ('file' in source) await rm(source.file as string, { force: true })
    }
  })
test('how a table was left is kept for each connection, and goes with it', async () => {
  const db = await connect({ kind: 'postgres', ...KINDS.postgres }),
    ref = { schema: 'a', name: 't', kind: 'table' as const }
  try {
    await db.m['look.set']({ ds: db.ds, ref, look: { widths: { x: 90 }, past: ["name = 'secret'"] } })
    await db.m['look.set']({ ds: db.ds, ref, look: { hidden: ['y'] } })
    assert.deepEqual(await db.m['look.get']({ ds: db.ds, ref }), { widths: { x: 90 }, past: ["name = 'secret'"], hidden: ['y'] })
    assert.deepEqual(await db.m['look.get']({ ds: db.ds, ref: { ...ref, schema: 'b' } }), {})
    await db.m['history.clear']()
    assert.deepEqual(await db.m['look.get']({ ds: db.ds, ref }), { widths: { x: 90 }, hidden: ['y'] })
    await db.m['ds.delete']({ id: db.ds })
    assert.deepEqual(db.host.data.get('looks'), {})
  } finally {
    await db.service.stop()
  }
})
