import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DIALECTS } from '../../src/shared/dialects.ts'
import { suggest } from '../../src/shared/suggest.ts'
import { lintPart } from '../../src/shared/lint.ts'
import type { DbKind } from '../../src/shared/types.ts'

const columns = ['id', 'log_name', 'category', 'cat_id', 'Vip', 'date', 'x7', '欄位']
/** What the text becomes with each of the names offered; `|` is where the cursor is. */
const offered = (text: string, o: { kind?: DbKind; part?: 'where' | 'order'; asked?: boolean } = {}) => {
  const at = text.indexOf('|'),
    s = text.replace('|', ''),
    r = suggest({ kind: o.kind ?? 'postgres', table: 'logs', columns, part: o.part ?? 'where', asked: !!o.asked }, s, at)
  return r?.list.map((x) => s.slice(0, r.from) + x.text + s.slice(r.to))
}
test('columns are offered while a filter or an order is typed', () => {
  for (const [text, want] of [
    ['lo|', ['log_name']],
    // What begins with it, then what has it somewhere.
    ['cat|', ['category', 'cat_id']],
    ['name|', ['log_name']],
    ['LO|', ['log_name']],
    ['欄|', ['"欄位"']],
    // Written so that the database finds it.
    ['vi|', ['"Vip"']],
    ['"vi|', ['"Vip"']],
    ['"vi|"', ['"Vip"']],
    // All of a name in quotes, but not the text up to the quote of another one.
    ['"lo| name" = 1', ['"log_name" = 1']],
    ['"lo| = 1 and "Vip" = 2', ['"log_name" = 1 and "Vip" = 2']],
    ['da|', ['"date"']],
    ["id = 1 and lo| = 'x'", ["id = 1 and log_name = 'x'"]],
    ['lower(lo|', ['lower(log_name']],
    ['id in (1, lo|', ['id in (1, log_name']],
    ['logs.lo|', ['logs.log_name']],
    ['exists (select 1 from logs l where lo|', ['exists (select 1 from logs l where log_name']],
    // A word, a value, a text or a remark is no name.
    ['|', undefined],
    ['id = 7|', undefined],
    ['id lo|', undefined],
    ['id is n|', undefined],
    ['id is not n|', undefined],
    ['not|', undefined],
    ["category = 'lo|", undefined],
    ["category = 'lo|'", undefined],
    ['"Vip"|', undefined],
    // Within a name that has a quote of its own.
    ['"we""|ird"', undefined],
    ['"we""i|rd" = 1', undefined],
    ['"a" = 1 and "lo|"', ['"a" = 1 and "log_name"']],
    ['id = 1 -- lo|', undefined],
    ['other.lo|', undefined],
    ['id::da|', undefined],
    ['zzz|', undefined]
  ] as [string, string[] | undefined][])
    assert.deepEqual(offered(text), want, text)
  assert.equal(offered('id = |', { asked: true })?.length, columns.length)
  assert.equal(offered('id |', { asked: true }), undefined)
})
test('columns are offered in an order', () => {
  assert.deepEqual(offered('lo|', { part: 'order' }), ['log_name'])
  assert.deepEqual(offered('id desc, lo|', { part: 'order' }), ['id desc, log_name'])
  assert.equal(offered('id d|', { part: 'order' }), undefined)
  assert.equal(offered('|', { part: 'order', asked: true })?.length, columns.length)
})
test('columns are offered the way each database writes them', () => {
  assert.deepEqual(offered('vi|', { kind: 'mysql' }), ['Vip'])
  assert.deepEqual(offered('`vi|', { kind: 'mysql' }), ['`Vip`'])
  assert.equal(offered('"lo|', { kind: 'mysql' }), undefined)
  assert.equal(offered('`we``|ird`', { kind: 'mysql' }), undefined)
  assert.deepEqual(offered('[lo|', { kind: 'sqlserver' }), ['[log_name]'])
  // It folds to lower case there as well.
  assert.deepEqual(suggest({ kind: 'jdbcpg', table: 'logs', columns: ['CODE', 'codes'], part: 'where', asked: false }, 'co', 2)?.list.map((x) => x.text), ['"CODE"', 'codes'])
  // The view reads the table under this name there.
  assert.deepEqual(offered('t.lo|', { kind: 'sqlserver' }), ['t.log_name'])
  assert.equal(offered('logs.lo|', { kind: 'sqlserver' }), undefined)
  assert.deepEqual(offered('lo|', { kind: 'couchbase' }), ['d.log_name'])
  assert.deepEqual(offered('d.lo|', { kind: 'couchbase' }), ['d.log_name'])
})
test('fields are offered in the filter and the sort of MongoDB', () => {
  for (const [text, want] of [
    ['{ lo|', ['{ log_name: ']],
    ['{ lo|: 1 }', ['{ log_name: 1 }']],
    ['{ "lo|" }', ['{ "log_name":  }']],
    ['{ id: 1, lo| }', ['{ id: 1, log_name:  }']],
    ['{ $and: [{ lo|', ['{ $and: [{ log_name: ']],
    ['{ 欄|', ['{ "欄位": ']],
    ['lo|', undefined],
    ['{ id: lo|', undefined],
    ['{ id: "{ lo|', undefined],
    ['{ id: { $in: [1, lo|', undefined]
  ] as [string, string[] | undefined][])
    assert.deepEqual(offered(text, { kind: 'mongodb' }), want, text)
})
test('a name that is all there is never taken for another column', () => {
  /** The first name offered; `|` is where the cursor is. */
  const first = (kind: DbKind, columns: string[], text: string) => {
    const at = text.indexOf('|')
    return suggest({ kind, table: 'logs', columns, part: 'order', asked: false }, text.replace('|', ''), at)?.list[0]?.name
  }
  // How each of them reads a name without quotes, where two columns differ only in case.
  const reads: [string, (name: string) => string][] = [
      ['postgres cockroachdb redshift greenplum jdbcpg cassandra keyspaces', (x) => x.toLowerCase()],
      // Here it would be a third column, that is not there: the one that looks like it.
      ['oracle jdbcora jdbc', (x) => x],
      ['mysql mariadb sqlserver sqlite clickhouse dynamodb couchbase jdbcms jdbcticks mongodb', (x) => x]
    ],
    quotes = (kind: DbKind) => (kind === 'mongodb' ? ['""', "''"] : [DIALECTS[kind].quote.join('')])
  for (const [kinds, read] of reads)
    for (const kind of kinds.split(' ') as DbKind[])
      for (const pair of [
        ['Id', 'id'],
        ['Date', 'date'],
        ['User', 'user'],
        ['Name', 'name']
      ])
        for (const columns of [pair, [...pair].reverse(), ['Dated', 'ident', 'Users', 'names', ...pair]])
          for (const name of pair) {
            const head = kind === 'mongodb' ? '{ ' : '',
              say = (text: string) => `${kind} ${columns} ${text}`
            for (const text of [`${name}|`, `${name.slice(0, 2)}|${name.slice(2)}`]) assert.equal(first(kind, columns, head + text), read(name), say(text))
            for (const [open, close] of quotes(kind) as Iterable<string>)
              for (const text of [`${open}${name}|`, `${open}${name}|${close}`, `${open}${name.slice(0, 1)}|${name.slice(1)}${close}`])
                assert.equal(first(kind, columns, head + text), name, say(text))
            if (kind === 'couchbase') assert.equal(first(kind, columns, `d.${name}|`), name)
          }
  // Where that column is there, it is the one.
  for (const kind of ['oracle', 'jdbcora', 'jdbc'] as const)
    for (const columns of [
      ['id', 'ID'],
      ['ID', 'id']
    ]) {
      for (const text of ['id|', 'Id|', 'ID|']) assert.equal(first(kind, columns, text), 'ID', `${kind} ${columns} ${text}`)
      assert.equal(first(kind, columns, '"id|'), 'id')
    }
  // A name with a quote of its own, and one of a database that cares for no case, with the cursor in the middle.
  for (const columns of [
    ['We"ird', 'we"ird'],
    ['we"ird', 'We"ird']
  ])
    assert.equal(first('postgres', columns, '"we|""ird"'), 'we"ird')
  assert.equal(first('mysql', ['dab', 'Date'], 'da|te'), 'Date')
})
test('a filter and an order are checked', () => {
  const found = (text: string, o: { kind?: DbKind; part?: 'where' | 'order'; columns?: string[] } = {}) =>
    lintPart(o.kind ?? 'postgres', 'logs', o.columns ?? columns, o.part ?? 'where', text).map((f) => `${f.rule} ${text.slice(f.from, f.to)}`)
  for (const [text, want] of [
    ['lo', ['unknown-column lo']],
    ["id = 1 and (nam = 'x' or category = 'y')", ['unknown-column nam']],
    ['category in (new, date)', ['unknown-column new']],
    ['category = "new"', ['unknown-column "new"']],
    // The database takes it for vip.
    ['Vip = 1', ['unknown-column Vip']],
    ['logs.nam = 1', ['unknown-column nam']],
    ["category = 'x", ["unclosed 'x"]],
    ['(id = 1', ['paren (']],
    ['id = 1)', ['paren )']],
    ['id = NULL', ['null-compare = NULL']]
  ] as [string, string[]][])
    assert.deepEqual(found(text), want, text)
  // Whatever it cannot be sure of.
  for (const text of [
    '',
    'ID = 1 and "Vip" is not null',
    'id is true and not (x7 is null)',
    "log_name like 'a%' escape '!' collate \"C\"",
    "date > current_date - interval '1 day' and date < date '2024-01-01'",
    'extract(year from date) = 2024 and cast(id as int) = 1 and id::int = 1',
    'ctid is not null and xmin = 1 and category = any(array[log_name])',
    'exists (select 1 from orders o where o.a = id and b = 2)',
    'id in (select log_id from orders, others where status = 1)',
    'id is distinct from x7',
    'case when id = 1 then x7 else date end = 1',
    'date at time zone \'UTC\' > now()',
    'id between 1 and x7 and id = $1'
  ])
    assert.deepEqual(found(text), [], text)
  assert.deepEqual(found('nam desc, id', { part: 'order' }), ['unknown-column nam'])
  assert.deepEqual(found('id desc nulls last, 2, lower(category), "Vip" asc', { part: 'order' }), [])
  assert.deepEqual(found('dateadd(day, 1, date) > getdate() and t.id = 1', { kind: 'sqlserver' }), [])
  assert.deepEqual(found('t.nam = 1', { kind: 'sqlserver' }), ['unknown-column nam'])
  assert.deepEqual(found('VIP = "x" and date > date_sub(date, interval 1 day)', { kind: 'mysql' }), [])
  assert.deepEqual(found('id = 1 and rownum < 5 and date < sysdate', { kind: 'oracle', columns: ['ID', 'DATE'] }), [])
  // What can be asked behind IS is no column, but what follows IS DISTINCT FROM is.
  for (const text of ['id is json', 'id is not json', 'id is not json and x7 is json', 'x7 is not infinite', 'x7 is not nan or x7 is infinite'])
    assert.deepEqual(found(text, { kind: 'oracle', columns: ['ID', 'X7'] }), [], text)
  assert.deepEqual(found('id is not json and nam = 1', { kind: 'oracle', columns: ['ID'] }), ['unknown-column nam'])
  assert.deepEqual(found('id is not distinct from nam'), ['unknown-column nam'])
  assert.deepEqual(found("_part = 'x'", { kind: 'clickhouse' }), [])
  assert.deepEqual(found('id = a50e8400-e29b-41d4-a716-446655440000', { kind: 'cassandra' }), [])
  // SQLite reads such a name as a text when there is none.
  assert.deepEqual(found('category = "new"', { kind: 'sqlite' }), [])
  // Before the rows are there nobody knows the columns, and some have none that are fixed.
  assert.deepEqual(found('nam = 1', { columns: [] }), [])
  for (const kind of ['mongodb', 'couchbase', 'dynamodb'] as const) assert.deepEqual(found('nam = 1', { kind }), [])
})
test('a long text is checked in no time', () => {
  const text = `id in (${Array.from({ length: 2500 }, (_, i) => `w${i}`).join(', ')})`,
    start = performance.now()
  assert.ok(lintPart('postgres', 'logs', columns, 'where', text).length > 0)
  const ms = performance.now() - start
  assert.ok(ms < 1000, `${Math.round(ms)} ms for ${text.length} characters`)
})
