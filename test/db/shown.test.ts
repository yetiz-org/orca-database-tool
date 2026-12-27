import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { condition, countedBy, opsOf } from '../../src/shared/filters.ts'
import type { Cell, Column } from '../../src/shared/types.ts'
import { PW, at, connect, ok } from './env.ts'

const file = join(tmpdir(), `odbt-shown-${process.pid}.db`),
  num = ['7', '8'],
  words = ["'Abc'", "'xyz'"],
  json = [`'{"a": 1}'`, `'{"b": 2}'`]
/** Two values for each type; the second one has to stay out. */
const KINDS: Record<string, { source: object; schema: string; types: Record<string, string[]> }> = {
  postgres: {
    source: { ...at('postgres', 5432), user: 'postgres' },
    schema: 'public',
    types: {
      real: ['0.1', '0.2'],
      'double precision': ['0.1', '0.2'],
      'numeric(10,3)': ['0.100', '0.2'],
      bigint: ['9007199254740993', '9007199254740994'],
      boolean: ['true', 'false'],
      'char(5)': words,
      text: ["E'it''s\\\\%_['", "'xyz'"],
      json,
      jsonb: json,
      xml: ["'<a>1</a>'", "'<b/>'"],
      point: ["'(1,2)'", "'(3,4)'"],
      box: ["'(2,2),(1,1)'", "'(5,5),(4,4)'"],
      bytea: ["'\\x00ff10'", "'\\xaa'"],
      'bit(3)': ["B'101'", "B'010'"],
      date: ["'2024-02-29'", "'2023-01-01'"],
      'timestamp(3)': ["'2024-02-29 12:34:56.123'", "'2023-01-01'"],
      timestamptz: ["'2024-02-29 12:34:56.123456+00'", "'2023-01-01'"],
      time: ["'12:34:56'", "'01:00'"],
      interval: ["'1 day 02:00'", "'3 days'"],
      uuid: ["'0d0b8ab0-26ec-4d2a-9f0e-2bdb0ec7a9f1'", "'1d0b8ab0-26ec-4d2a-9f0e-2bdb0ec7a9f1'"],
      inet: ["'10.0.0.1'", "'10.0.0.2'"],
      money: ["'12.50'", "'1'"],
      'int[]': ["'{1,2}'", "'{3}'"],
      'text[]': [`'{"a b",c}'`, "'{d}'"],
      int4range: ["'[1,5)'", "'[7,9)'"]
    }
  },
  mysql: {
    source: { ...at('mysql', 3306), user: 'root', database: 'test' },
    schema: 'test',
    types: {
      float: ['0.1', '0.2'],
      double: ['0.1', '0.2'],
      'decimal(10,3)': ['0.1', '0.2'],
      bigint: ['9007199254740993', '9007199254740994'],
      boolean: ['1', '0'],
      'bit(1)': ["b'1'", "b'0'"],
      'bit(9)': ["b'100000001'", "b'1'"],
      'char(5)': words,
      text: ["'it''s\\\\%_['", "'xyz'"],
      json,
      'binary(3)': ['0x00ff10', '0xaa'],
      'varbinary(9)': ['0x00ff10', '0xaa'],
      blob: ['0x00ff10', '0xaa'],
      date: ["'2024-02-29'", "'2023-01-01'"],
      'datetime(3)': ["'2024-02-29 12:34:56.123'", "'2023-01-01'"],
      'timestamp null': ["'2024-02-29 12:34:56'", "'2023-01-01'"],
      time: ["'12:34:56'", "'01:00'"],
      year: ['2024', '2023'],
      "enum('a','b')": ["'a'", "'b'"],
      "set('a','b')": ["'a,b'", "'b'"],
      point: ["st_geomfromtext('point(1 2)')", "st_geomfromtext('point(3 4)')"]
    }
  },
  sqlserver: {
    source: { ...at('mssql', 1433), user: 'sa', database: 'tempdb', ssl: { mode: 'require' } },
    schema: 'dbo',
    types: {
      real: ['0.1', '0.2'],
      float: ['0.1', '0.2'],
      'decimal(10,3)': ['0.1', '0.2'],
      money: ['12.5', '1'],
      bigint: ['9007199254740993', '9007199254740994'],
      bit: ['1', '0'],
      'char(5)': words,
      'nvarchar(50)': ["N'it''s%_[中'", "'xyz'"],
      text: words,
      ntext: words,
      xml: ["'<a>1</a>'", "'<b/>'"],
      'binary(3)': ['0x00ff10', '0xaa'],
      'varbinary(max)': ['0x00ff10', '0xaa'],
      image: ['0x00ff10', '0xaa'],
      date: ["'2024-02-29'", "'2023-01-01'"],
      datetime: ["'2024-02-29T12:34:56.123'", "'2023-01-01'"],
      'datetime2(7)': ["'2024-02-29T12:34:56.1234567'", "'2023-01-01'"],
      datetimeoffset: ["'2024-02-29T12:34:56.123+02:00'", "'2023-01-01'"],
      time: ["'12:34:56'", "'01:00'"],
      uniqueidentifier: ["'0d0b8ab0-26ec-4d2a-9f0e-2bdb0ec7a9f1'", "'1d0b8ab0-26ec-4d2a-9f0e-2bdb0ec7a9f1'"],
      geography: ['geography::Point(1, 2, 4326)', 'geography::Point(3, 4, 4326)']
    }
  },
  oracle: {
    source: { ...at('oracle', 1521), user: 'system', database: 'FREEPDB1' },
    schema: 'SYSTEM',
    types: {
      binary_float: ['0.1f', '0.2f'],
      binary_double: ['0.1d', '0.2d'],
      'number(10,3)': ['0.1', '0.2'],
      'char(5)': words,
      'varchar2(50)': ["'it''s%_['", "'xyz'"],
      clob: words,
      'raw(9)': ["hextoraw('00ff10')", "hextoraw('aa')"],
      blob: ["hextoraw('00ff10')", "hextoraw('aa')"],
      date: ["to_date('2024-02-29 12:34:56', 'yyyy-mm-dd hh24:mi:ss')", "date '2023-01-01'"],
      'timestamp(6)': ["timestamp '2024-02-29 12:34:56.123'", "timestamp '2023-01-01 00:00:00'"],
      'timestamp with time zone': ["timestamp '2024-02-29 12:34:56.123 +02:00'", "timestamp '2023-01-01 00:00:00 +00:00'"],
      'interval day to second': ["interval '1' day", "interval '2' day"],
      xmltype: ["xmltype('<a>1</a>')", "xmltype('<b/>')"]
    }
  },
  clickhouse: {
    source: { ...at('clickhouse', 8123), user: 'default' },
    schema: 'default',
    types: {
      Float32: ['0.1', '0.2'],
      'Nullable(Float32)': ['0.1', '0.2'],
      Float64: ['0.1', '0.2'],
      'Decimal(10, 3)': ['0.1', '0.2'],
      UInt64: ['9007199254740993', '9007199254740994'],
      Bool: ['true', 'false'],
      String: ["'it\\'s\\\\%_['", "'xyz'"],
      'FixedString(5)': words,
      'LowCardinality(String)': words,
      Date: ["'2024-02-29'", "'2023-01-01'"],
      DateTime: ["'2024-02-29 12:34:56'", "'2023-01-01 00:00:00'"],
      'DateTime64(3)': ["'2024-02-29 12:34:56.123'", "'2023-01-01 00:00:00'"],
      UUID: ["'0d0b8ab0-26ec-4d2a-9f0e-2bdb0ec7a9f1'", "'1d0b8ab0-26ec-4d2a-9f0e-2bdb0ec7a9f1'"],
      IPv4: ["'10.0.0.1'", "'10.0.0.2'"],
      "Enum8('a' = 1, 'b' = 2)": ["'a'", "'b'"],
      'Array(String)': ["['a', 'b']", "['c']"],
      'Tuple(Int8, String)': ["(1, 'a')", "(2, 'b')"],
      'Map(String, Int8)': ["map('a', 1)", "map('b', 2)"]
    }
  },
  sqlite: {
    source: { file, options: { create: 'true' } },
    schema: 'main',
    types: {
      real: ['0.1', '0.2'],
      integer: num,
      text: words,
      blob: ["x'00ff10'", "x'aa'"],
      json,
      '"char(5)"': words,
      numeric: ['1.50', '2']
    }
  }
}
KINDS['mariadb'] = {
  source: { ...at('mariadb', 3306), user: 'root', database: 'mysql' },
  schema: 'mysql',
  types: KINDS['mysql']!.types
}
KINDS['cockroachdb'] = {
  source: { ...at('cockroach', 26257), user: 'root', database: 'defaultdb' },
  schema: 'public',
  types: Object.fromEntries(Object.entries(KINDS['postgres']!.types).filter(([x]) => !/^(xml|point|box|money|int4range|json)$/.test(x)))
}
for (const [kind, { source, schema, types }] of Object.entries(KINDS) as [any, (typeof KINDS)[string]][])
  test(`what is shown can be filtered by: ${kind}`, async () => {
    const db = await connect({ kind, ...source }, kind === 'sqlite' ? undefined : PW),
      up = (s: string) => (kind === 'oracle' ? s.toUpperCase() : s),
      ref = { schema, name: up('odbt_shown'), kind: 'table' as const },
      l = Object.entries(types),
      drop = 'drop table if exists odbt_shown',
      bad: string[] = []
    try {
      await db.run(drop, { schema })
      ok(
        await db.run(
          `create table odbt_shown (n int ${kind === 'clickhouse' ? '' : 'primary key'}, ${l.map(([t], i) => `c${i} ${t}`).join(', ')}) ${{ clickhouse: 'engine = MergeTree order by n', oracle: 'tablespace users' }[kind as string] ?? ''}`,
          { schema }
        )
      )
      for (const r of [0, 1])
        ok(
          await db.run(
            `insert into odbt_shown ${kind === 'clickhouse' ? 'select' : 'values ('} ${[r + 1, ...l.map(([, v]) => v[r])].join(', ')} ${kind === 'clickhouse' ? '' : ')'}`,
            { schema }
          )
        )
      const all = await db.m['data.page']({ ds: db.ds, ref, offset: 0, limit: 9, orderBy: 'n' }),
        found = async (where: string) =>
          (await db.m['data.page']({ ds: db.ds, ref, offset: 0, limit: 9, where })).rows.map((r) => Number(r[0])).sort()
      const look = async (i: number) => {
        const [t] = l[i]!,
          c = all.columns[i + 1] as Column,
          v = all.rows[0]![i + 1] as Cell,
          s = String(v),
          ops = opsOf(kind, c)
        const see = async (op: (typeof ops)[number], x: Cell[], want: number[]) => {
          const w = condition(kind, c, op, x)
          const got = await found(w).catch((e: Error) => e.message.split('\n')[0]!)
          if (JSON.stringify(got) !== JSON.stringify(want))
            bad.push(`${t} (${c.type}, ${c.kind}) shown as ${s}: ${w} -> ${JSON.stringify(got)}`)
        }
        for (const op of ops)
          if (op === '=' || op === 'in') await see(op, [v], [1])
          else if (op === '<>' || op === 'notin') await see(op, [v], [2])
          else if (op === '>=' || op === '<=') {
            const got = await found(condition(kind, c, op, [v])).catch((e: Error) => [e.message.split('\n')[0]!])
            if (!(got as unknown[]).includes(1)) bad.push(`${t} (${c.type}) ${op} ${s} -> ${JSON.stringify(got)}`)
          } else if (op === 'contains' || op === 'starts' || op === 'ends') {
            const parts = {
              contains: [s.slice(1) || s, s.slice(1, -1) || s],
              starts: [s.slice(0, -1) || s, s],
              ends: [s.slice(-3), s.trimEnd().slice(-3)]
            }[op]
            for (const x of parts) {
              const w = condition(kind, c, op, [x]),
                got = await found(w).catch((e: Error) => [e.message.split('\n')[0]!])
              if (!(got as unknown[]).includes(1)) bad.push(`${t} (${c.type}) shown as ${s}: ${w} -> ${JSON.stringify(got)}`)
            }
            const none = await found(condition(kind, c, op, ['~zz~'])).catch((e: Error) => e.message)
            if (none.length) bad.push(`${t} ${op} finds too much: ${none}`)
          } else if (op === 'null') await see(op, [], [])
          else if (op === 'notnull') await see(op, [], [1, 2])
        if (countedBy(kind, c)) {
          const got = await db.m['data.values']({ ds: db.ds, ref, column: c }).catch((e: Error) => e.message.split('\n')[0]!)
          if (typeof got === 'string' || !got.values.some((x) => x.value === v && x.count === 1))
            bad.push(`${t} (${c.type}) ${s} counted: ${JSON.stringify(got)}`)
        }
      }
      for (let i = 0; i < l.length; i++) await look(i)
      assert.deepEqual(bad, [])
      // To look through a whole table goes on where a filter by text is not offered.
      const text = { sqlserver: '12.5', cockroachdb: '10.0.0.1' }[kind as string] ?? 'xyz',
        job = await db.wait(await db.m['search.start']({ ds: db.ds, schema, text, tables: [ref.name] })),
        { hits, skipped } = job.value as { hits: { ref: { name: string }; rows: unknown[] }[]; skipped: string[] }
      assert.deepEqual([job.error, hits.map((x) => [x.ref.name, x.rows.length]), skipped], [undefined, [[ref.name, 1]], []], text)
    } finally {
      await db.run(drop, { schema })
      await db.service.stop()
      if (kind === 'sqlite') await rm(file, { force: true })
    }
  })
test('what is shown can be filtered by: mongodb', async () => {
  const db = await connect({ kind: 'mongodb', ...at('mongo', 27017), user: 'root', database: 'odbt' }),
    ref = { schema: 'odbt', name: 'odbt_shown', kind: 'collection' as const },
    run = (sql: string) => db.run(sql, { schema: 'odbt' }),
    types: Record<string, [string, string]> = {
      str: ['"a.b*c"', '"x"'],
      int: ['7', '8'],
      dbl: ['0.1', '0.2'],
      lng: ['NumberLong("9007199254740993")', 'NumberLong("9007199254740994")'],
      dec: ['NumberDecimal("1.50")', 'NumberDecimal("2")'],
      bool: ['true', 'false'],
      date: ['ISODate("2024-02-29T12:34:56.123Z")', 'ISODate("2023-01-01")'],
      oid: ['ObjectId("65e0a0a0a0a0a0a0a0a0a0a0")', 'ObjectId("65e0a0a0a0a0a0a0a0a0a0a1")'],
      obj: ['{ a: 1 }', '{ a: 2 }'],
      arr: ['["a", 1]', '["b"]'],
      nil: ['null', '1']
    },
    bad: string[] = []
  try {
    await run('db.odbt_shown.drop()')
    for (const r of [0, 1] as const)
      ok(
        await run(
          `db.odbt_shown.insertOne({ n: ${r + 1}, ${Object.entries(types)
            .map(([k, v]) => `${k}: ${v[r]}`)
            .join(', ')} })`
        )
      )
    const page = (where?: string) => db.m['data.page']({ ds: db.ds, ref, offset: 0, limit: 9, ...(where ? { where } : {}) }),
      all = await page(),
      n = all.columns.findIndex((c) => c.name === 'n')
    for (const [i, c] of all.columns.entries()) {
      if (!types[c.name]) continue
      const v = all.rows[0]![i]!
      for (const op of opsOf('mongodb', c)) {
        const x = op === 'starts' ? 'a.' : op === 'ends' ? '*c' : op === 'contains' ? '.b*' : v,
          w = condition('mongodb', c, op, [x]),
          got = await page(w).then(
            (p) => p.rows.map((r) => Number(r[n])).sort(),
            (e: Error) => [e.message]
          ),
          first = v === null ? op === 'null' || /^(=|in|>=|<=)$/.test(op) : !/^(<>|notin|null|<|>)$/.test(op)
        if (got.includes(1 as never) !== first) bad.push(`${c.name} (${c.type}) ${w} -> ${JSON.stringify(got)}`)
      }
    }
    assert.deepEqual(bad, [])
  } finally {
    await run('db.odbt_shown.drop()')
    await db.service.stop()
  }
})
