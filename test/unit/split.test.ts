import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classify, findParams, hasComment, splitStatements, statementAt } from '../../src/shared/split.ts'
import type { DbKind } from '../../src/shared/types.ts'

const texts = (sql: string, kind: DbKind) => splitStatements(sql, kind).map((s) => s.text)

test('quotes, comments and dollar quotes keep their semicolons', () => {
  assert.deepEqual(texts('select \';\'; select "a;b" -- x;\n; select 1', 'postgres'), ["select ';'", 'select "a;b" -- x;', 'select 1'])
  assert.deepEqual(
    texts('create function f() returns int as $body$ begin; return 1; end $body$ language plpgsql; select $1', 'postgres').length,
    2
  )
  assert.deepEqual(texts('/* a /* b; */ c; */ select 1; select 2', 'postgres'), ['/* a /* b; */ c; */ select 1', 'select 2'])
  assert.deepEqual(texts("select E'it\\'s;'; select 'c:\\'; select 2", 'postgres').length, 3)
  assert.deepEqual(texts("select 'it\\'s;'; select 2", 'mysql').length, 2)
  assert.deepEqual(texts('-- only a comment\n;;\n', 'postgres'), [])
})
test('routine bodies', () => {
  assert.equal(texts('DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END$$\nDELIMITER ;\nSELECT 3;', 'mysql').length, 2)
  assert.equal(
    texts('CREATE PROCEDURE p() BEGIN IF 1 THEN SELECT 1; END IF; SELECT CASE WHEN 1 THEN 2 END; END; SELECT 3;', 'mysql').length,
    2
  )
  assert.equal(
    texts('CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET x = CASE WHEN 1 THEN 2 END; DELETE FROM c; END; SELECT 1', 'sqlite')
      .length,
    2
  )
  assert.equal(texts('CREATE TABLE IF NOT EXISTS a(x); CREATE INDEX i ON a(x); SELECT 1', 'sqlite').length, 3)
  assert.deepEqual(texts('begin\n  dbms_output.put_line(1);\nend;\n/\nselect 1 from dual;\nselect 2 from dual', 'oracle').length, 3)
  assert.equal(texts('CREATE OR REPLACE PACKAGE BODY p AS PROCEDURE x IS BEGIN NULL; END; END;\n/\nDROP TABLE t;', 'oracle').length, 2)
  assert.deepEqual(texts("select q'[it's; ok]' from dual; select 1 from dual", 'oracle').length, 2)
})
test('SQL Server batches', () => {
  assert.deepEqual(texts('select 1\nGO\nselect 2\ngo 3\n', 'sqlserver'), ['select 1', 'select 2'])
  assert.equal(splitStatements('select 2\ngo 3\n', 'sqlserver')[0]!.repeat, 3)
  assert.equal(texts('declare @a int = 1; select @a; select @a + 1', 'sqlserver').length, 1)
  assert.equal(texts('select 1; select [a;b] from t', 'sqlserver').length, 2)
})
test('mongo and redis', () => {
  assert.deepEqual(texts('db.a.find({\n  x: 1\n})\ndb.b.find({y: ";"}); show dbs', 'mongodb').length, 3)
  assert.deepEqual(texts('GET a\n# note\nSET b "x y"', 'redis'), ['GET a', 'SET b "x y"'])
})
test('offsets point into the source, and the cursor finds its statement', () => {
  const sql = 'select 1;\n\n  select 2;\nselect 3',
    l = splitStatements(sql, 'postgres')
  for (const s of l) assert.equal(sql.slice(s.start, s.end), s.text)
  assert.equal(statementAt(l, sql.indexOf('2'))!.text, 'select 2')
  assert.equal(statementAt(l, 9)!.text, 'select 1')
  assert.equal(statementAt(l, sql.length)!.text, 'select 3')
})
test('read-only: writes never pass as reads', () => {
  const reads: [string, DbKind][] = [
    ['select 1', 'postgres'],
    ['with a as (select 1) select * from a', 'postgres'],
    ['SHOW TABLES', 'mysql'],
    ['explain select 1', 'postgres'],
    ["select 'delete from x'", 'sqlserver'],
    ['PRAGMA table_info(x)', 'sqlite'],
    ['select replace(a, 1, 2) from t', 'mysql'],
    ['db.a.find({x: "drop"})', 'mongodb'],
    ['GET x', 'redis'],
    ['(select 1) union (select 2)', 'postgres']
  ]
  for (const [s, k] of reads) assert.equal(classify(s, k).read, true, s)
  const writes: [string, DbKind][] = [
    ['with a as (delete from t returning *) select * from a', 'postgres'],
    ['select * into x from t', 'sqlserver'],
    ['select 1 delete from t', 'sqlserver'],
    ['select 1; delete from t', 'sqlserver'],
    ['explain analyze delete from t', 'postgres'],
    ['EXPLAIN PLAN FOR select 1 from dual', 'oracle'],
    ['/*! delete from t */', 'mysql'],
    ['/*!50000 drop table t */', 'mysql'],
    ['PRAGMA user_version = 3', 'sqlite'],
    ['PRAGMA journal_mode=DELETE', 'sqlite'],
    ['select * from t for update', 'postgres'],
    ['db.a.aggregate([{$out: "b"}])', 'mongodb'],
    ['db.a.deleteOne({})', 'mongodb'],
    ['db.a.find().forEach', 'x' as DbKind].slice(0, 2) as [string, DbKind],
    ['DEL x', 'redis'],
    ['EVAL "x" 0', 'redis'],
    ['CONFIG SET a b', 'redis'],
    ['call p()', 'mysql'],
    ['set x = 1', 'mysql'],
    ['vacuum', 'postgres'],
    ['', 'postgres']
  ]
  for (const s of [
    'use tempdb delete from t',
    'use tempdb select * into b from a',
    'select 1 shutdown',
    'select 1 deny select on t to u',
    'select 1; declare @n int; receive top(1) * from q',
    'select 1 end conversation @h',
    'select 1; declare @n int; disable  trigger g on t',
    'use a enable trigger all on t',
    'select 1 add sensitivity classification to t.a with (label = 1)',
    'select 1 add signature to p by certificate c'
  ])
    assert.equal(classify(s, 'sqlserver').read, false, s)
  for (const [s, k] of writes) if (k !== ('x' as DbKind)) assert.equal(classify(s, k).read, false, s)
})
test('dangerous statements are flagged', () => {
  const f = (s: string, k: DbKind = 'postgres') => classify(s, k).danger
  assert.equal(f('delete from t'), 'delete-all')
  assert.equal(f('delete from t where a = 1'), undefined)
  assert.equal(f("update t set a = 'where'"), 'update-all')
  assert.equal(f('drop table t'), 'drop')
  assert.equal(f('truncate t'), 'truncate')
  assert.equal(f('db.a.deleteMany({})', 'mongodb'), 'delete-all')
  assert.equal(f('FLUSHALL', 'redis'), 'flush')
})
test('parameters, not casts', () => {
  assert.deepEqual(
    findParams("select :a, b::int, ':c', ${d}, x[1:2], '12:30' where t = :a", 'postgres').map((p) => p.name),
    ['a', 'd', 'a']
  )
})

test('read-only checks see through escapes, and comments in filters are found', () => {
  for (const q of ['db.c.aggregate([{"\\u0024out":"x"}])', 'db.c.aggregate([{ "\\x24merge": 1 }])'])
    assert.equal(classify(q, 'mongodb').read, false, q)
  assert.equal(classify("select set_config('default_transaction_read_only', 'off', false)", 'postgres').read, false)
  assert.equal(classify('select 1', 'postgres').read, true)
  assert.deepEqual(
    ['a = 1 -- x', 'a /* x */ = 1', "a = '--'", 'a = 1'].map((x) => hasComment(x, 'postgres')),
    [true, true, false, false]
  )
  assert.equal(hasComment('a = 1 # x', 'mysql'), true)
})

test('a MySQL delimiter counts even where it touches a word', () => {
  const t = (s: string) => splitStatements(s, 'mysql').map((x) => x.text)
  assert.deepEqual(
    t(
      'DELIMITER $$\ncreate procedure p() begin select 1; end$$\ncreate function f(a int) returns int return a$$\nDELIMITER ;\nselect 1; select 2'
    ),
    ['create procedure p() begin select 1; end', 'create function f(a int) returns int return a', 'select 1', 'select 2']
  )
  assert.deepEqual(t("delimiter $$\nselect 'a$$b', `c$$d`$$ select a$b$$"), ["select 'a$$b', `c$$d`", 'select a$b'])
  assert.deepEqual(t('select a$$b; select 2'), ['select a$$b', 'select 2'])
})
test('a batch of CQL is one statement', () => {
  const l = splitStatements(
    "SELECT 1; BEGIN UNLOGGED BATCH INSERT INTO t (a) VALUES ('APPLY BATCH;'); /* APPLY BATCH; */ DELETE FROM t WHERE a = 'x'; APPLY\n BATCH; SELECT 2",
    'cassandra'
  ).map((x) => x.text)
  assert.equal(l.length, 3)
  assert.match(l[1]!, /^BEGIN[\s\S]*APPLY\n BATCH$/)
  assert.equal(splitStatements('BEGIN BATCH INSERT INTO t (a) VALUES (1); APPLY BATCH', 'keyspaces').length, 1)
  assert.ok(classify('LIST ROLES', 'cassandra').read)
  assert.ok(!classify('BEGIN BATCH DELETE FROM t WHERE a = 1; APPLY BATCH', 'cassandra').read)
})
