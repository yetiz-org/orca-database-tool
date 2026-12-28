import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spoken } from '../../src/shared/dialects.ts'
import { classify, endsEarly, findParams, hasComment, holds, splitStatements, statementAt } from '../../src/shared/split.ts'
import type { DataSource, DbKind } from '../../src/shared/types.ts'
import { agentGuard } from '../../src/worker/mcp/rules.ts'
import { guard } from '../../src/worker/sessions.ts'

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
    ['explain analyze select * into x from t', 'postgres'],
    ['explain (analyze, verbose) select a from t for update', 'postgres'],
    ["explain analyze select set_config('a.b', 'c', false)", 'postgres'],
    ["explain analyze select * from t into outfile '/tmp/x'", 'mysql'],
    ['EXPLAIN PLAN FOR select 1 from dual', 'oracle'],
    ['/*! delete from t */', 'mysql'],
    ['/*!50000 drop table t */', 'mysql'],
    ['/*M! insert into t */ select 1', 'mariadb'],
    ["select 1 --1 into outfile '/tmp/x'", 'mysql'],
    ["select 1 /*M!100100 into outfile '/tmp/x' */", 'mariadb'],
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
test('a number that touches a word hides no statement', () => {
  for (const [k, l] of [
    [
      'sqlserver',
      [
        'select 1drop table t',
        'select 1commit select 1drop table t',
        'select 1.5drop table t',
        'select .5drop table t',
        'select 0x1 delete from t',
        'select 0xabinto t',
        'select 1e5drop table t',
        'select 1exec p',
        'select 1execute p',
        'select $1drop table t',
        'select 11e--1.drop table t',
        'select \\-- 0drop table t',
        'select $ --0drop table t',
        'select 1into t'
      ]
    ],
    ['postgres', ['select 1into t from u', 'with x as (delete from t returning 1)select 1from x']]
  ] as [DbKind, string[]][])
    for (const s of l) assert.equal(classify(s, k).read, false, s)
  assert.equal(classify('select 1delete from t where a = 1', 'sqlserver').danger, 'delete')
  // Nothing of the kind where it is in quotes, or the remark began before.
  for (const s of [
    "select 'C:\\--test'",
    "select '$--'",
    'select 1 -- $--',
    'select [1e--] from t -- 1e--',
    'select 1 /* $ */ -- x',
    'select t1e -- x\nfrom t'
  ])
    assert.equal(classify(s, 'sqlserver').read, true, s)
  // A remark ends at a carriage return, too.
  for (const k of ['sqlserver', 'postgres'] as DbKind[]) {
    assert.equal(classify('select 1 -- x\rinto t from u', k).read, false)
    assert.equal(classify('select 1 -- into t\r\nfrom u', k).read, true)
  }
  for (const [k, s] of [
    ['sqlserver', "select 1e5, 0x1F, t1.a1, 1.5 as b, 'x1drop' from t1 where a=1and b=2"],
    ['mysql', 'select 1drop from 2delete'],
    ['postgres', 'select 1, a1b2 from t2']
  ] as [DbKind, string][])
    assert.equal(classify(s, k).read, true, s)
})
test('dangerous statements are flagged', () => {
  const f = (s: string, k: DbKind = 'postgres') => classify(s, k).danger
  assert.equal(f('delete from t'), 'delete-all')
  assert.equal(f('delete from t where a = 1'), 'delete')
  assert.equal(f("update t set a = 'where'"), 'update-all')
  assert.equal(f('drop table t'), 'drop')
  assert.equal(f('truncate t'), 'truncate')
  assert.equal(f('db.a.deleteMany({})', 'mongodb'), 'delete-all')
  assert.equal(f('FLUSHALL', 'redis'), 'flush')
  // A column goes with what is in it; a rule about it does not.
  for (const [s, k] of [
    ['alter table t drop column a'],
    ['alter table t add b int, drop a', 'mysql'],
    ['ALTER TABLE t DROP (a, b)', 'oracle'],
    ['alter table t drop if exists a']
  ] as [string, DbKind?][])
    assert.equal(f(s, k), 'delete', s)
  for (const s of ['alter table t drop constraint c', 'alter table t alter column a drop not null', 'alter table t add dropped int'])
    assert.equal(f(s), undefined, s)
})
test('what changes rows is told from what does not, and what may delete from what only adds or changes', () => {
  const f = (s: string, k: DbKind) => classify(s, k).danger
  const writes: [string, DbKind][] = [
    ['insert into t values (1)', 'postgres'],
    ['-- a note\nupdate t set a = 1 where b = 2', 'mysql'],
    ['replace into t values (1)', 'mysql'],
    ['insert into t values (1) on duplicate key update a = 1', 'mysql'],
    ["load data infile 'x' into table t", 'mysql'],
    ['copy t (a) from program $$x$$', 'postgres'],
    ['merge into t using s on (t.a = s.a) when matched then update set b = 1', 'oracle'],
    ['with a as (insert into t values (1) returning *) select * from a', 'postgres'],
    ['set nocount on\nupdate t set a = 1 where b = 2', 'sqlserver'],
    ['grant select on t to u with grant option insert into t values (1)', 'sqlserver'],
    ['db.runCommand({ insert: "a", documents: [{ a: 1 }] })', 'mongodb'],
    ['db.runCommand({ "update": "a", updates: [] })', 'mongodb'],
    ['db.a.renameCollection("b")', 'mongodb'],
    ['with s as (select id from acl where grant) insert into t select * from s', 'postgres'],
    ['XADD a * f 1', 'redis'],
    ['HSET a deleted 1', 'redis'],
    ['update t set removed = 1, is_deleted = 0 where b = 2', 'postgres'],
    ['explain analyze insert into t values (1)', 'postgres'],
    ['if exists (select 1 from t) update t set a = 1 where b = 2', 'sqlserver'],
    ['create table #t (a int) insert into #t values (1)', 'sqlserver'],
    ['create table t (id int, [rule] int) insert into t values (1, 1)', 'sqlserver'],
    ['create table t (id int, rule int) insert into t values (1, 1)', 'sqlserver'],
    ['alter table t add policy int update t set a = 1 where b = 2', 'sqlserver'],
    ['BEGIN BATCH INSERT INTO t (a) VALUES (1); APPLY BATCH', 'cassandra'],
    ['UPSERT INTO b (KEY, VALUE) VALUES ("a", {})', 'couchbase'],
    ["INSERT INTO t VALUE {'id': 1}", 'dynamodb'],
    ['db.a.insertOne({ a: 1 })', 'mongodb'],
    ['db.a.findOneAndUpdate({ a: 1 }, { $set: { a: 2 } })', 'mongodb'],
    ['db.a.aggregate([{ $out: "b" }])', 'mongodb'],
    ['SET a 1', 'redis']
  ]
  for (const [s, k] of writes) assert.equal(f(s, k), 'write', s)
  const deletes: [string, DbKind][] = [
    ['set nocount on\ndelete from t where id = 1', 'sqlserver'],
    ['set nocount on delete from t', 'sqlserver'],
    ['set nocount on\ndrop table t', 'sqlserver'],
    // A column or a variable may have the name of a statement.
    ['with s as (select id from acl where deny) delete from t using s where t.id = s.id', 'postgres'],
    ['with s as (select id from acl where revoke) delete from t using s where t.id = s.id', 'postgres'],
    ['with s as (select deny, id from acl) delete from t where id in (select id from s)', 'mysql'],
    ['do $$ declare deny int := 4; begin delete from t where id = deny; end $$', 'postgres'],
    ['declare grant_ int := 1; deny int; begin delete from t where id = deny; end;', 'oracle'],
    ['explain analyze with s as (select 1 from acl where deny) delete from t where a = 1', 'postgres'],
    ['grant select, insert (a, b) on t to u delete from t where a = 1', 'sqlserver'],
    ['grant view any definition to u delete from t where a = 1', 'sqlserver'],
    ['select deny delete from t where a in (select 1 from b join c on 1 = 1)', 'sqlserver'],
    ['db.a.renameCollection("b", true)', 'mongodb'],
    ['XADD a MAXLEN 1 * f 1', 'redis'],
    ['select 1 truncate table t', 'sqlserver'],
    ['do $$ begin delete from t where a = 1; end $$', 'postgres'],
    ["begin execute immediate 'delete from t where a = 1'; end;", 'oracle'],
    ['with a as (delete from t where a = 1 returning *) select * from a', 'postgres'],
    ['merge into t using s on t.a = s.a when matched then delete', 'sqlserver'],
    ['alter table event delete where a = 1', 'clickhouse'],
    ['alter table t delete where a = 1', 'clickhouse'],
    ['alter table event drop partition tuple()', 'clickhouse'],
    ['alter table t truncate partition p', 'oracle'],
    ['db.a.deleteOne({ a: 1 })', 'mongodb'],
    ['db.a.findOneAndDelete({ a: 1 })', 'mongodb'],
    ['db.a.bulkWrite([{ deleteOne: { filter: { a: 1 } } }])', 'mongodb'],
    ['db.runCommand({ delete: "a", deletes: [] })', 'mongodb'],
    ...['del a', 'HDEL a b', 'UNLINK a', 'SREM a b', 'ZREM a b', 'LPOP a', 'GETDEL a', 'LTRIM a 0 1', 'EXPIRE a 1', 'EVAL "x" 0'].map(
      (x): [string, DbKind] => [x, 'redis']
    )
  ]
  for (const [s, k] of deletes) assert.match(f(s, k) ?? '', /^delete/, s)
  const others: [string, DbKind][] = [
    ["select 'delete from t'", 'postgres'],
    ['select * from t for update', 'postgres'],
    ['select * from t for no key update', 'postgres'],
    ["select insert('abc', 1, 2, 'x')", 'mysql'],
    ['explain delete from t where a = 1', 'postgres'],
    ['explain plan for delete from t where a = 1', 'oracle'],
    ['create table t (a int references s on delete cascade on update cascade)', 'postgres'],
    ['create trigger g after insert or update on t for each row execute function f()', 'postgres'],
    ['create or replace procedure p as begin delete from t; end;', 'oracle'],
    ['create or replace noneditionable package body p as procedure q is begin delete from t; end; end;', 'oracle'],
    ['create or replace type body p as member procedure q is begin delete from t; end; end;', 'oracle'],
    ['create or alter proc p as delete from t', 'sqlserver'],
    ['create definer = `root`@`localhost` procedure p() delete from t', 'mysql'],
    ['create definer=root@localhost event e on schedule every 1 day do delete from t', 'mysql'],
    ['create temp trigger g after insert on t begin delete from s; end', 'sqlite'],
    ['create constraint trigger g after update on t for each row execute function f()', 'postgres'],
    ['create policy p on t for delete using (true)', 'postgres'],
    ['grant insert, update on t to u', 'postgres'],
    ['alter default privileges grant delete on tables to u', 'postgres'],
    ['revoke grant option for delete on t from u', 'postgres'],
    ['grant create temporary tables, delete, insert on shop.* to u', 'mysql'],
    ['grant delete any table to u', 'oracle'],
    ['grant alter delete on t to u', 'clickhouse'],
    ['grant control, update on t to u', 'sqlserver'],
    ['deny view any definition, delete on t to u', 'sqlserver'],
    ['grant take ownership, insert on t to u', 'sqlserver'],
    ['revoke insert (a), update (a, b), delete on t from u', 'postgres'],
    ['deny delete on t to u', 'sqlserver'],
    ['create temp table t (a int) on commit delete rows', 'postgres'],
    ['GEOSEARCH a FROMMEMBER b BYRADIUS 1 km', 'redis'],
    ['begin', 'postgres'],
    ['set search_path to a', 'postgres'],
    ['db.a.createIndex({ update: 1 })', 'mongodb'],
    ['db.runCommand({ ping: 1 })', 'mongodb'],
    ['create table t (a timestamp default now() on update current_timestamp)', 'mysql'],
    ['create table t (a int references s on delete set null)', 'postgres'],
    ['XREAD STREAMS a 0', 'redis'],
    ['db.a.find({ a: "x.deleteOne(" })', 'mongodb'],
    ['GET a', 'redis'],
    ['MULTI', 'redis']
  ]
  for (const [s, k] of others) assert.equal(f(s, k), undefined, s)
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

test('what is behind JDBC may read a text otherwise: only what reads in every way passes as a read', () => {
  const of = (url: string, readOnly = true) => ({ ...spoken({ id: 'x', name: 'x', kind: 'jdbc', jdbc: { url } } as DataSource), readOnly }),
    passes = (url: string, sql: string, f = (s: DataSource, q: string) => guard(s, q)) => {
      try {
        f(of(url), sql)
        return true
      } catch {
        return false
      }
    }
  for (const url of [
    'jdbc:sqlserver://h:1433;x=y',
    'jdbc:jtds:sqlserver://h/d',
    'jdbc:p6spy:sqlserver://h',
    'jdbc:sybase:Tds:h:5000/d',
    'jdbc:datadirect:sqlserver://h'
  ])
    assert.equal(of(url).kind, 'jdbcms', url)
  for (const url of ['jdbc:h2:mem:sqlserver', 'jdbc:db2://h/d:user=mssql;', 'jdbc:redshift://h/d']) assert.equal(of(url).kind, 'jdbc', url)
  assert.equal(of('jdbc:postgresql://sqlserver/d').kind, 'jdbcpg')
  assert.equal(of('jdbc:oracle:thin:@sqlserver').kind, 'jdbcora')
  const bad: [string, string][] = [
    ...[
      'select 1 drop table x',
      'select 1 delete from t where a = 1',
      'select 1 exec p',
      'select 1 commit',
      'select 1 rollback',
      'select_orders',
      'select$x',
      'SelectOrders\nselect 1',
      'with_all'
    ].map((q): [string, string] => ['jdbc:sqlserver://h', q]),
    ['jdbc:postgresql://h/d', "select $$ ' $$; drop table x; select ' '"],
    ['jdbc:postgresql://h/d', "select $a$ ' $a$; drop table x --'"],
    ['jdbc:postgresql://h/d', "select E'\\' ; drop table x; --'"],
    ['jdbc:postgresql://h/d', "select '\\'; drop table x; select ''"],
    ['jdbc:postgresql://h/d', "select set_config('transaction_read_only', 'off', false)"],
    ['jdbc:postgresql://h/d', '/* /* */ select 1; */ drop table x'],
    ['jdbc:h2:mem:x', "select $$'$$; drop table x; --'"],
    ['jdbc:snowflake://x', "select 1 // ' \n ; drop table x --'"],
    ['jdbc:snowflake://x', 'select $$ ; drop table x; $$'],
    ['jdbc:oracle:thin:@h', "select q'[ ' ]' from dual; drop table x --'"],
    ['jdbc:oracle:thin:@h', 'begin delete from x; end;'],
    ['jdbc:oracle:thin:@h', "select 'a\\' ; drop table x; --' from dual"],
    ['jdbc:mysql://x', "select '\\'; drop table x; -- '"],
    ['jdbc:hive2://x', "select '\\'; drop table x; -- '"],
    ['jdbc:db2://x', 'select 1; drop table x'],
    ['jdbc:unheardof:sqlserver://h', 'select 1 drop table x']
  ]
  for (const [url, q] of bad) {
    assert.ok(!passes(url, q), `${url} ${q}`)
    assert.ok(!passes(url, q, agentGuard), `for agents: ${url} ${q}`)
  }
  for (const url of [
    'jdbc:sqlserver://h',
    'jdbc:postgresql://h/d',
    'jdbc:oracle:thin:@h',
    'jdbc:h2:mem:x',
    'jdbc:mysql://x',
    'jdbc:db2://x',
    'jdbc:hive2://x'
  ])
    for (const q of [
      'select 1',
      "select 'http://a.b/c', 'it''s', a -- drop\nfrom t where b = 'drop table x; --'",
      'with n as (select 1 as a) select a from n /* delete */',
      'select count(*) from "order" where x > 1 order by 1',
      'select(1)',
      '(select 1)'
    ])
      assert.ok(passes(url, q), `${url} ${q}`)
})
test('a statement is ended early only where nothing after its rows is lost', () => {
  for (const s of [
    'select 1',
    'declare @a int = 1; set @a = 2 select * from t where a > @a',
    "select * from t option (use hint ('X'))",
    'with n as (select 1 a) select * from n'
  ])
    assert.ok(endsEarly(s, 'sqlserver'), s)
  for (const s of [
    'insert into a output inserted.x select x from b',
    'select * from a insert into b select 1',
    'select * from a commit',
    'select * from a; rollback',
    'select * from a set identity_insert b on',
    'select * from a use other',
    'select x into b from a',
    'exec p',
    'p',
    'p\nselect 1',
    'p select 1',
    'SelectOrders\nselect 1',
    'select_orders select 1',
    'with#x select 1',
    'Set@Orders\nselect 1',
    'declare_all\nselect 1'
  ])
    for (const k of ['sqlserver', 'jdbcms'] as const) assert.ok(!endsEarly(s, k), s)
  assert.ok(endsEarly('select 1', 'jdbc') && !endsEarly('call p()', 'jdbc'))
  for (const s of ['insert into a values (1)', 'update a set x = 1', 'if 1 = 1 delete from a']) assert.ok(holds(s, 'sqlserver'), s)
  assert.ok(holds('create table a(x int)', 'postgres') && !holds('create table a(x int)', 'mysql') && !holds('call p()', 'mysql'))
  assert.ok(classify('select@@version', 'mysql').read && !classify('select@x', 'sqlserver').read)
  for (const s of ['p', 'select_orders', 'exec p', 'update a set x = 1 commit', "insert into a exec('x')"])
    assert.ok(!holds(s, 'sqlserver'), s)
  for (const s of ['begin insert into a values (1); commit; end;', 'create table a(x int)', 'call p()', 'begin p; end;'])
    assert.ok(!holds(s, 'oracle'), s)
})
