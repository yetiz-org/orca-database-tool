import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type Op, both, condition, enumValues, likeSql, opsOf } from '../../src/shared/filters.ts'
import type { Cell, Column, DbKind } from '../../src/shared/types.ts'

const text: Column = { name: 'name', type: 'text', kind: 'text' },
  num: Column = { name: 'n', type: 'int', kind: 'number' }
test('conditions of a column', () => {
  const l: [DbKind, Column, Op, Cell[], string][] = [
    ['postgres', num, '>=', ['5'], 'n >= 5'],
    ['postgres', text, '=', ["O'Hara"], "name = 'O''Hara'"],
    ['postgres', text, '<>', [null], 'name IS NOT NULL'],
    ['postgres', text, 'in', ['a', null, 'b'], "(name IN ('a', 'b') OR name IS NULL)"],
    ['postgres', text, 'notin', ['a', null], "(name <> 'a' AND name IS NOT NULL)"],
    ['postgres', text, 'in', [null], 'name IS NULL'],
    ['postgres', text, 'contains', ['5%_!'], `"name"::text ILIKE '%5!%!_!!%' ESCAPE '!'`],
    ['mysql', text, 'starts', ['a'], "CAST(`name` AS CHAR) LIKE 'a%' ESCAPE '!'"],
    ['postgres', text, 'contains', ['a![b](c)'], `"name"::text ILIKE '%a!![b](c)%' ESCAPE '!'`],
    ['mysql', text, 'contains', ['!%\\'], "CAST(`name` AS CHAR) LIKE '%!!!%\\\\%' ESCAPE '!'"],
    ['sqlserver', { ...text, type: 'nvarchar(9)' }, 'contains', ['a![b'], "CAST([name] AS nvarchar(max)) LIKE '%a!!![b%' ESCAPE '!'"],
    ['sqlserver', { ...text, type: 'nvarchar(9)' }, 'ends', ['[x'], "CAST([name] AS nvarchar(max)) LIKE '%![x' ESCAPE '!'"],
    ['clickhouse', text, 'starts', ['a'], "positionCaseInsensitiveUTF8(toString(`name`), 'a') = 1"],
    ['couchbase', num, '<', ['5'], 'd.n < 5'],
    ['mongodb', text, 'contains', ['a.b"'], '{ "name": { $regex: "a\\\\.b\\"", $options: "i" } }'],
    ['mongodb', { name: 'at', type: 'date', kind: 'date' }, '>', ['2024-01-01'], '{ "at": { $gt: ISODate("2024-01-01") } }'],
    ['mongodb', { name: 'k', type: 'int', kind: 'number' }, 'in', ['1', null], '{ "k": { $in: [1, null] } }']
  ]
  for (const [kind, c, op, v, want] of l) assert.equal(condition(kind, c, op, v), want)
  assert.equal(likeSql('sqlite', { name: 'a', type: 'TEXT', kind: 'text' }, 'x'), `CAST("a" AS TEXT) LIKE '%x%' ESCAPE '!'`)
  // Blanks alone would else be found everywhere.
  assert.equal(
    condition('sqlserver', { name: 'c', type: 'char(5)', kind: 'text' }, 'ends', ['  ']),
    "RTRIM(CAST([c] AS nvarchar(max))) LIKE '%  ' ESCAPE '!'"
  )
  assert.equal(
    condition('clickhouse', { name: 'c', type: 'FixedString(5)', kind: 'text' }, 'contains', ['  ']),
    "positionCaseInsensitiveUTF8(toString(`c`), '  ') > 0"
  )
  // Seen as 10000000000, written as 1e+10: not offered, but still looked through with a whole table.
  for (const [k, type] of [
    ['postgres', 'real'],
    ['mysql', 'double'],
    ['sqlite', 'REAL'],
    ['clickhouse', 'Nullable(Float64)']
  ] as [DbKind, string][]) {
    const c: Column = { name: 'r', type, kind: 'number' }
    assert.deepEqual([opsOf(k, c).includes('contains'), opsOf(k, c).includes('=')], [false, true], k)
    assert.ok(likeSql(k, c, '1', 'contains', true), k)
  }
  assert.ok(!opsOf('cassandra', text).includes('<>'))
})
test('a condition is added to those there are', () => {
  assert.equal(both('postgres', ' ', 'a = 1'), 'a = 1')
  assert.equal(both('postgres', 'a = 1 OR b = 2', 'c = 3'), '(a = 1 OR b = 2) AND c = 3')
  assert.equal(both('cassandra', 'a = 1', 'b = 2'), 'a = 1 AND b = 2')
  assert.equal(both('mongodb', '{ a: 1 }', '{ b: 2 }'), '{ $and: [{ a: 1 }, { b: 2 }] }')
  assert.equal(both('postgres', 'a = 1', ''), 'a = 1')
  assert.equal(both('mongodb', '{}', '{ b: 2 }'), '{ b: 2 }')
})
test('values listed by a type', () => {
  assert.deepEqual(enumValues("enum('a','it''s','b,c')"), ['a', "it's", 'b,c'])
  assert.deepEqual(enumValues("Nullable(Enum8('x' = 1, 'y\\'z' = 2))"), ['x', "y'z"])
  assert.equal(enumValues('varchar(20)'), undefined)
})
