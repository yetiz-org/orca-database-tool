import assert from 'node:assert/strict'
import { test } from 'node:test'
import { indentJson } from '../../src/shared/json.ts'
import { formatRows } from '../../src/shared/formats.ts'
import type { Cell, Column, ExportFormat } from '../../src/shared/types.ts'

test('formats to paste elsewhere', () => {
  const columns: Column[] = [
      { name: 'id', type: 'integer', kind: 'number' },
      { name: 'na me', type: 'text', kind: 'text' },
      { name: 'ok', type: 'boolean', kind: 'bool' }
    ],
    rows: Cell[][] = [
      [1, "O'Neil", true],
      [22, '中文\nb', null],
      [22, null, false]
    ],
    as = (format: Exclude<ExportFormat, 'xlsx'>, o = {}) =>
      formatRows({ format, columns, sql: { kind: 'postgres', ref: { name: 't', kind: 'table' }, key: ['id'] }, ...o }, rows)
  assert.equal(as('table'), "id | na me  | ok\n---+--------+------\n 1 | O'Neil | true\n22 | 中文 b | NULL\n22 | NULL   | false\n")
  assert.equal(as('list'), "1, 'O''Neil', TRUE, 22, '中文\nb', NULL, 22, NULL, FALSE\n")
  assert.equal(
    as('sql-where'),
    `(id IN (1, 22)) AND ("na me" IN ('O''Neil', '中文\nb') OR "na me" IS NULL) AND (ok IN (TRUE, FALSE) OR ok IS NULL)`
  )
  assert.equal(as('sql-rows').match(/INSERT INTO "t"/g)!.length, 3)
  assert.equal(as('sql-insert').match(/INSERT INTO "t"/g)!.length, 1)
  assert.equal(
    as('pandas'),
    'import pandas as pd\n\ndf = pd.DataFrame({\n    "id": [1, 22, 22],\n    "na me": ["O\'Neil", "中文\\nb", None],\n    "ok": [True, None, False],\n})\n'
  )
  assert.equal(as('csv', { delimiter: '|' }).split('\n')[0], 'id|na me|ok')
})

test('JSON is laid out without a change to what it says', () => {
  assert.equal(
    indentJson('{"a": 1.0,"n":12345678901234567890, "s":"x \\" { , :", "e": {}, "l":[ ], "k":[1,{"b":null}]}'),
    `{
  "a": 1.0,
  "n": 12345678901234567890,
  "s": "x \\" { , :",
  "e": {},
  "l": [],
  "k": [
    1,
    {
      "b": null
    }
  ]
}`
  )
  assert.equal(indentJson(' "a" '), '"a"')
  assert.equal(indentJson('{a:1}'), undefined)
})
