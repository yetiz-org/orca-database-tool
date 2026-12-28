import assert from 'node:assert/strict'
import { test } from 'node:test'
import { diffSchemas, diffScript } from '../../src/shared/diff.ts'
import { PW, at, connect, each } from './env.ts'
import { relational } from './relational.ts'
relational({
  title: 'ClickHouse 24.8',
  source: { kind: 'clickhouse', ...at('clickhouse', 8123), user: 'default' },
  password: PW,
  schema: 'odbt',
  version: /ClickHouse 24\.8/,
  transactional: false,
  editable: false,
  makeSchema: (s) => [`CREATE DATABASE \`${s}\``],
  dropSchema: (s) => [`DROP DATABASE IF EXISTS \`${s}\` SYNC`],
  idType: 'Int32',
  textType: 'String',
  slow: 'SELECT count() FROM numbers(1000000000000) WHERE sipHash64(number) = 1',
  types: [
    ['big', 'Nullable(UInt64)', '18446744073709551615', '18446744073709551615'],
    ['num', 'Nullable(Decimal(38,10))', '12345678901234567890.0123456789', '12345678901234567890.0123456789'],
    ['b', 'Nullable(Bool)', true, true],
    ['ts', "Nullable(DateTime64(3, 'UTC'))", '2024-02-29 12:34:56.123', '2024-02-29 12:34:56.123']
  ]
})
test('ClickHouse: who may not see the skipping indexes proposes no change of them', async () => {
  const source = { kind: 'clickhouse' as const, user: 'default', ...at('clickhouse', 8123) },
    h = await connect(source, PW),
    low = await connect({ ...source, user: 'cl_low' }, PW)
  try {
    await each(h, [
      'create database cl_a',
      'create database cl_b',
      ...['cl_a', 'cl_b'].map(
        (d) => `create table ${d}.t(id Int32, a String, index i_a a type bloom_filter granularity 1) engine = MergeTree order by id`
      ),
      `create user cl_low identified by '${PW}'`,
      'grant select on cl_a.* to cl_low',
      'grant select on cl_b.* to cl_low'
    ])
    const read = (x: typeof h, schema: string) => x.m['tree.model']({ ds: x.ds, schema }),
      all = await read(h, 'cl_a'),
      none = await read(low, 'cl_b')
    assert.equal(all[0]!.indexes.length, 1)
    assert.equal(all[0]!.unknown, undefined)
    assert.deepEqual([none[0]!.indexes, none[0]!.unknown, none[0]!.columns.length], [[], ['indexes'], 2])
    for (const [x, y, to] of [
      [all, none, 'cl_b'],
      [none, all, 'cl_a'],
      [none, none, 'cl_b']
    ] as const) {
      const d = diffSchemas('clickhouse', x, y, to)
      assert.deepEqual([d[0]!.status, d[0]!.sql, d[0]!.unknown], ['same', [], ['indexes']])
    }
    await each(h, ['alter table cl_b.t drop index i_a'])
    assert.match(diffSchemas('clickhouse', await read(h, 'cl_a'), await read(h, 'cl_b'), 'cl_b')[0]!.sql.join(), /ADD INDEX/)
    // A new table gets them, also one of several columns or of what is made of them.
    await each(h, [
      'drop table cl_b.t',
      'alter table cl_a.t add index two (id, a) type minmax granularity 1',
      'alter table cl_a.t add index made (id * 2, lower(a)) type minmax granularity 1',
      'alter table cl_a.t add index one id * 2 type minmax granularity 1'
    ])
    await each(h, diffScript(diffSchemas('clickhouse', await read(h, 'cl_a'), await read(h, 'cl_b'), 'cl_b')))
    assert.equal((await read(h, 'cl_b'))[0]!.indexes.length, 4)
    assert.equal(diffSchemas('clickhouse', await read(h, 'cl_a'), await read(h, 'cl_b'), 'cl_b')[0]!.status, 'same')
  } finally {
    await low.service.stop()
    for (const s of ['drop user if exists cl_low', 'drop database if exists cl_a', 'drop database if exists cl_b']) await h.run(s)
    await h.service.stop()
  }
})
