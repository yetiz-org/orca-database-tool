import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PW, at, connect, ok } from './env.ts'
import { relational } from './relational.ts'
relational({
  title: 'SQL Server 2022',
  source: { kind: 'sqlserver', ...at('mssql', 1433), user: 'sa', database: 'tempdb', ssl: { mode: 'require' } },
  password: PW,
  schema: 'odbt',
  version: /^16\./,
  makeSchema: (s) => [`CREATE SCHEMA [${s}]`],
  dropSchema: (s) => [
    `DECLARE @s nvarchar(max) = N''; SELECT @s += N'ALTER TABLE ' + QUOTENAME(SCHEMA_NAME(schema_id)) + N'.' + QUOTENAME(OBJECT_NAME(parent_object_id)) + N' DROP CONSTRAINT ' + QUOTENAME(name) + N';' FROM sys.foreign_keys WHERE schema_id = SCHEMA_ID('${s}'); SELECT @s += N'DROP TABLE ' + QUOTENAME('${s}') + N'.' + QUOTENAME(name) + N';' FROM sys.tables WHERE schema_id = SCHEMA_ID('${s}'); EXEC(@s); IF SCHEMA_ID('${s}') IS NOT NULL EXEC('DROP SCHEMA [${s}]')`
  ],
  idType: 'int',
  textType: 'nvarchar(255)',
  slow: "WAITFOR DELAY '00:00:30'",
  types: [
    ['big', 'bigint', '9007199254740993', '9007199254740993'],
    ['num', 'decimal(38,10)', '12345678901234567890.0123456789', '12345678901234567890.0123456789'],
    ['f', 'float', 0.1, 0.1],
    ['b', 'bit', true, true],
    ['d', 'date', '2024-02-29', '2024-02-29'],
    ['ts', 'datetime2', '2024-02-29 12:34:56.1234567', '2024-02-29 12:34:56.1234567'],
    ['u', 'uniqueidentifier', 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11', 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11'],
    ['bin', 'varbinary(20)', '0x00ff10', '0x00ff10']
  ]
})
test('SQL Server: MERGE runs from the console and from a file, whatever stands behind it', async () => {
  const h = await connect({ kind: 'sqlserver', ...at('mssql', 1433), user: 'sa', database: 'tempdb', ssl: { mode: 'require' } }),
    merge = (n: string) =>
      `merge ms_a as a using ms_b as b on a.id = b.id when matched then update set n = ${n} when not matched then insert (id, n) values (b.id, ${n})`,
    all = () => h.rows('select id, n from ms_a order by id')
  try {
    ok(await h.run('drop table if exists ms_a, ms_b; create table ms_a(id int primary key, n int); create table ms_b(id int primary key)'))
    ok(await h.run('insert into ms_a values (1, 0); insert into ms_b values (1), (2)'))
    for (const [i, end] of ['', ';', '; -- all of them', '\n-- merge;'].entries()) {
      ok(await h.run(merge(String(i + 1)) + end))
      assert.deepEqual(await all(), [
        [1, i + 1],
        [2, i + 1]
      ])
    }
    const file = await h.m['file.put']({
        data: Buffer.from(`${merge('9')};\nGO\nupdate ms_a set n = n + 1 where id = 1;\n`).toString('base64')
      }),
      s = await h.wait(await h.m['script.start']({ ds: h.ds, file }))
    assert.equal(s.error, undefined)
    assert.deepEqual(await all(), [
      [1, 10],
      [2, 9]
    ])
  } finally {
    await h.run('drop table if exists ms_a, ms_b')
    await h.service.stop()
  }
})
