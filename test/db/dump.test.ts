// Two kinds of dump. One makes the tables where there are none, as they were. The other replaces the rows of tables that are there and touches nothing else.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { splitStatements } from '../../src/shared/split.ts'
import type { DataSource, DbKind } from '../../src/shared/types.ts'
import { start } from '../host.ts'
import { at, connect, each } from './env.ts'

type Src = Partial<DataSource> & { kind: DbKind }
type H = Awaited<ReturnType<typeof connect>>
const pg: Src = { kind: 'postgres', ...at('postgres', 5432), user: 'postgres' },
  my: Src = { kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } },
  maria: Src = { ...my, kind: 'mariadb', ...at('mariadb', 3306) }
const ms: Src = { kind: 'sqlserver', ...at('mssql', 1433), user: 'sa', ssl: { mode: 'require' } },
  ora: Src = { kind: 'oracle', ...at('oracle', 1521), user: 'system', database: 'FREEPDB1' },
  crdb: Src = { kind: 'cockroachdb', ...at('cockroach', 26257), user: 'root' }
const all = each
const start_ = (h: Pick<H, 'm'> & { ds: string }, schema: string, tables: string[] | undefined, empty: boolean) =>
  h.m['export.start']({
    ds: h.ds,
    name: 'd.sql',
    from: { type: 'dump', schema, ...(tables ? { tables } : {}), ddl: !empty, data: true, empty },
    options: { format: 'sql-insert' }
  })
async function dump(h: H, schema: string, tables: string[] | undefined, empty: boolean): Promise<string> {
  const e = await h.wait(await start_(h, schema, tables, empty))
  assert.equal(e.error, undefined)
  const sql = Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 640000 })).data, 'base64').toString()
  assert.doesNotMatch(sql, /^\s*(DROP (TABLE|VIEW)|TRUNCATE\b.*\bCASCADE)/im)
  return sql
}
const refused = async (h: H, schema: string, tables: string[] | undefined, why: RegExp) =>
  assert.match((await h.wait(await start_(h, schema, tables, true))).error ?? 'it was written', why)
/** Runs a script the way a client does that does not stop at errors. */
const replay = async (h: H, sql: string) => {
  const session = `r${Math.random()}`,
    // One by one, so that what CockroachDB asks to be told again is, as in a file that the plugin runs: others change structures at the same time.
    again = (await h.m.hello()).sources[0]!.kind === 'cockroachdb'
  const statements = again ? [] : (await h.run(sql, { session, keepGoing: true })).statements
  if (again) for (const x of splitStatements(sql, 'cockroachdb')) statements.push(...(await h.run(x.text, { session })).statements)
  return statements.filter((x) => x.error).map((x) => `${x.error} :: ${x.sql.slice(0, 200)}`)
}

interface Case {
  src: Src
  pw?: string
  a: string
  /** Removes everything; what fails is not there. */ clean: string[]
  empty: string[]
  make: string[]
  /** Rows as they must not stay. */ spoil: string[]
  /** A table outside that refers to p. */ more: string[]
  held: RegExp | 'errors'
  /** Makes the last insert fail. */ block: string[]
  seen: string[]
}
const CASES: Record<string, Case> = {
  PostgreSQL: {
    src: pg,
    a: 'dm_a',
    clean: ['drop schema if exists dm_b cascade', 'drop schema if exists dm_a cascade', 'drop role if exists dm_r'],
    empty: ['drop schema dm_a cascade', 'create schema dm_a'],
    make: [
      'create schema dm_a',
      'create schema dm_b',
      'create role dm_r',
      "create type dm_a.mood as enum ('ok', 'bad')",
      'create sequence dm_a.lone start 5',
      'create function dm_a.z_low(t text) returns text language sql immutable as $$ select lower(t) $$',
      "create table dm_a.p(id int generated always as identity primary key, n text, m dm_a.mood default 'ok', low text generated always as (dm_a.z_low(n)) stored)",
      'create table dm_a.a_kid(id serial primary key, p int references dm_a.p(id) on delete cascade deferrable initially deferred)',
      "create table dm_a.s1(id int default nextval('dm_a.lone'))",
      "create table dm_a.s2(id int default nextval('dm_a.lone'))",
      'insert into dm_a.s1 default values',
      'insert into dm_a.s2 default values',
      'alter table dm_a.p add column last int references dm_a.a_kid(id), add column up int references dm_a.p(id)',
      "insert into dm_a.p(n) values ('A'), ('B'), ('gone')",
      "delete from dm_a.p where n = 'gone'",
      'insert into dm_a.a_kid(p) values (1), (2), (2)',
      'update dm_a.p set last = 3, up = 2 where id = 1',
      'alter table dm_a.s1 add constraint big check (id > 100) not valid',
      'create view dm_a.b_base with (security_invoker = true) as select id, n from dm_a.p',
      "create view dm_a.a_top with (security_barrier = true) as select b.id, dm_a.z_low('X') c from dm_a.b_base b",
      'create view dm_a.orders as select id as total from dm_a.p',
      'create view dm_a.total as select total from dm_a.orders',
      "create function dm_a.tg() returns trigger language plpgsql as $$ begin new.n := new.n || '!'; return new; end $$",
      'create trigger g before insert on dm_a.p for each row execute function dm_a.tg()',
      'create trigger idle before insert on dm_a.p for each row execute function dm_a.tg()',
      'alter table dm_a.p disable trigger idle',
      'create materialized view dm_a.mv as select id from dm_a.a_top',
      'create unique index mv_i on dm_a.mv(id)',
      "comment on column dm_a.p.n is 'it''s'",
      'grant select, insert on dm_a.p to dm_r',
      'grant update (n) on dm_a.p to dm_r',
      'grant usage on sequence dm_a.a_kid_id_seq to dm_r',
      'grant select on dm_a.a_top to public with grant option'.replace(' to public with grant option', ' to dm_r with grant option'),
      'alter table dm_a.p enable row level security',
      "create policy only_a on dm_a.p for select to dm_r using (n = 'A')"
    ],
    spoil: [
      "update dm_a.p set n = 'x' where id = 1",
      'delete from dm_a.a_kid where id = 1',
      'delete from dm_a.s1',
      "select nextval('dm_a.a_kid_id_seq')"
    ],
    more: [
      'create table dm_b.kid(id int primary key, p int references dm_a.p(id) on delete cascade)',
      'insert into dm_b.kid values (1, 1)'
    ],
    held: 'errors',
    block: ['alter table dm_a.s2 add constraint no check (id is null) not valid'],
    seen: [
      "select c.relname, c.relkind::text, c.relrowsecurity, c.reloptions::text, pg_get_viewdef(c.oid) from pg_class c where c.relnamespace = 'dm_a'::regnamespace and c.relkind in ('r','v','m','S','i') order by 1",
      "select c.relname, a.grantee::regrole::text, a.privilege_type, a.is_grantable from pg_class c, aclexplode(c.relacl) a where c.relnamespace = 'dm_a'::regnamespace and a.grantee <> c.relowner order by 1, 2, 3",
      "select conrelid::regclass::text, conname, pg_get_constraintdef(oid) from pg_constraint where connamespace = 'dm_a'::regnamespace and contype <> 'n' order by 1, 2",
      "select policyname, qual from pg_policies where schemaname = 'dm_a'",
      "select tgname, tgenabled::text, pg_get_triggerdef(oid) from pg_trigger where not tgisinternal and tgrelid = 'dm_a.p'::regclass order by 1",
      "select attrelid::regclass::text, attname, attidentity::text, attacl::text from pg_attribute where attrelid in ('dm_a.p'::regclass, 'dm_a.a_kid'::regclass) and attnum > 0 order by 1, 2",
      'select id, n, m::text, low, last, up from dm_a.p order by id',
      'select id, p from dm_a.a_kid order by id',
      'select id, (select id from dm_a.s2) from dm_a.s1',
      'select last_value from dm_a.lone',
      'select last_value from dm_a.p_id_seq'
    ]
  },
  CockroachDB: {
    src: crdb,
    pw: '',
    a: 'dm_a',
    clean: ['drop schema if exists dm_b cascade', 'drop schema if exists dm_a cascade', 'drop role if exists dm_r'],
    empty: ['drop schema dm_a cascade', 'create schema dm_a'],
    make: [
      'create schema dm_a',
      'create schema dm_b',
      'create role if not exists dm_r',
      "create type dm_a.mood as enum ('ok', 'bad')",
      'create sequence dm_a.inv',
      "create table dm_a.p(id int primary key, n text collate de, m dm_a.mood default 'ok', family a (id), family b (n, m))",
      'create table dm_a.a_kid(id int primary key, p int references dm_a.p(id) on delete cascade)',
      "insert into dm_a.p(id, n) values (1, 'A' collate de), (2, 'B' collate de)",
      'insert into dm_a.a_kid values (1, 1), (2, 2)',
      "create table dm_a.nokey(n int default nextval('dm_a.inv'), v int)",
      "create table dm_a.n2(n int default nextval('dm_a.inv'), v int)",
      'insert into dm_a.nokey(v) values (1), (2)',
      'create view dm_a.b_base as select id, n from dm_a.p',
      'create view dm_a.a_top as select id from dm_a.b_base',
      'grant select on dm_a.p to dm_r with grant option'
    ],
    spoil: [
      "update dm_a.p set n = 'x' collate de where id = 1",
      'delete from dm_a.a_kid where id = 1',
      'insert into dm_a.nokey(v) values (3)'
    ],
    more: [
      'create table dm_b.kid(id int primary key, p int references dm_a.p(id) on delete cascade)',
      'insert into dm_b.kid values (1, 1)'
    ],
    held: 'errors',
    block: ['alter table dm_a.a_kid add constraint no check (id < 2) not valid'],
    seen: [
      'select create_statement from [show create table dm_a.p]',
      'select create_statement from [show create table dm_a.a_kid]',
      'select create_statement from [show create table dm_a.nokey]',
      'select create_statement from [show create view dm_a.a_top]',
      "select grantee, privilege_type, is_grantable from information_schema.table_privileges where table_schema = 'dm_a' and table_name = 'p' and grantee = 'dm_r' order by 2",
      'select id, n from dm_a.p order by id',
      'select id, p from dm_a.a_kid order by id',
      'select n, v from dm_a.nokey order by n'
    ]
  },
  'SQL Server': {
    src: ms,
    a: 'dm_a',
    clean: [
      'drop table if exists dm_b.kid',
      'drop view if exists dm_a.a_top',
      'drop view if exists dm_a.b_base',
      'alter table dm_a.p drop constraint fk_last',
      'drop table if exists dm_a.a_kid',
      'drop table if exists dm_a.p',
      'drop table if exists dm_a.nokey',
      'drop synonym if exists dm_a.syn',
      'drop function if exists dm_a.z_low',
      'drop schema if exists dm_a',
      'drop schema if exists dm_b',
      'drop role if exists dm_r'
    ],
    empty: [
      'drop view dm_a.a_top',
      'drop view dm_a.b_base',
      'alter table dm_a.p drop constraint fk_last',
      'drop table dm_a.a_kid',
      'drop table dm_a.p',
      'drop table dm_a.nokey',
      'drop synonym dm_a.syn',
      'drop function dm_a.z_low'
    ],
    make: [
      'create schema dm_a',
      'create schema dm_b',
      'create role dm_r',
      'create function dm_a.z_low(@t int) returns int with schemabinding as begin return @t * 2 end',
      'create table dm_a.p(id int identity(5,3) constraint pk_p primary key, n nvarchar(20) collate Latin1_General_BIN2, s int sparse null, d int constraint df_d default (dm_a.z_low(4)), last int)',
      'create table dm_a.a_kid(id int identity constraint pk_k primary key, p int constraint fk_p references dm_a.p(id) on delete cascade)',
      'alter table dm_a.p add constraint fk_last foreign key (last) references dm_a.a_kid(id)',
      'create table dm_a.nokey(v int)',
      'insert into dm_a.nokey values (1), (1)',
      "insert into dm_a.p(n) values ('A'), ('B')",
      'insert into dm_a.a_kid(p) values (5), (8), (8)',
      'alter table dm_a.p nocheck constraint fk_last',
      'update dm_a.p set last = 77 where id = 5',
      'create view dm_a.b_base as select id, n from dm_a.p',
      '/* top */ create view dm_a.a_top as select id from dm_a.b_base',
      'create trigger dm_a.g on dm_a.p after insert, delete as begin set nocount on; insert into dm_a.nokey values (99) end',
      'create trigger dm_a.idle on dm_a.p after insert as set nocount on',
      'disable trigger dm_a.idle on dm_a.p',
      'create synonym dm_a.syn for dm_a.p',
      "exec sp_addextendedproperty N'MS_Description', N'it''s', N'SCHEMA', N'dm_a', N'TABLE', N'p', N'COLUMN', N'n'",
      'grant select, insert on dm_a.p to dm_r',
      'deny delete on dm_a.p to dm_r',
      'grant select on dm_a.a_top to dm_r'
    ],
    spoil: ["update dm_a.p set n = 'x' where id = 5", 'delete from dm_a.a_kid where id = 1', 'insert into dm_a.nokey values (7)'],
    more: [
      'create table dm_b.kid(id int primary key, p int references dm_a.p(id) on delete cascade)',
      'insert into dm_b.kid values (1, 5)'
    ],
    held: /kid refers to p/,
    block: ['alter table dm_a.p with nocheck add constraint no check (id < 6)'],
    seen: [
      "select schema_name(schema_id), name, type from sys.objects where schema_name(schema_id) = 'dm_a' and type <> 'D' order by 1, 2",
      "select object_name(major_id), permission_name, state_desc from sys.database_permissions where class = 1 and grantee_principal_id = database_principal_id('dm_r') order by 1, 2",
      "select cast(value as nvarchar(50)) from sys.extended_properties where major_id = object_id('dm_a.p')",
      "select name, collation_name, is_sparse, is_nullable from sys.columns where object_id = object_id('dm_a.p') order by 1",
      "select cast(seed_value as int), cast(increment_value as int), cast(last_value as int) from sys.identity_columns where object_id = object_id('dm_a.p')",
      "select name, is_disabled from sys.triggers where parent_id = object_id('dm_a.p') order by 1",
      "select name, is_disabled, is_not_trusted, delete_referential_action_desc from sys.foreign_keys where schema_name(schema_id) = 'dm_a' order by 1",
      'select id, n, d, last from dm_a.p order by id',
      'select id, p from dm_a.a_kid order by id',
      'select v from dm_a.nokey'
    ]
  },
  Oracle: {
    src: ora,
    a: 'DM_A',
    clean: ['drop user DM_B cascade', 'drop user DM_A cascade', 'drop role DM_R'],
    empty: ['drop user DM_A cascade', 'create user DM_A identified by "Odbt_Pass_123" quota unlimited on users'],
    make: [
      'create user DM_A identified by "Odbt_Pass_123" quota unlimited on users',
      'create user DM_B identified by "Odbt_Pass_123" quota unlimited on users',
      'grant create session to DM_A',
      'create role DM_R',
      'create sequence DM_A.LONE',
      'create table DM_A.P(ID number(10) constraint DM_PK primary key, N varchar2(20) constraint DM_UQ unique deferrable initially deferred)',
      'create table DM_A.A_KID(ID number(10) constraint DM_PK2 primary key, P number(10) constraint DM_FK references DM_A.P(ID) on delete cascade, X number constraint DM_FX references DM_A.P(ID) disable)',
      "insert into DM_A.P(ID, N) values (1, 'A')",
      "insert into DM_A.P(ID, N) values (2, 'B')",
      'insert into DM_A.A_KID values (1, 1, 77)',
      'create view DM_A.B_BASE as select ID, N from DM_A.P',
      'create view DM_A.A_TOP as select ID from DM_A.B_BASE',
      'create trigger DM_A.G before insert on DM_A.P for each row begin null; end;',
      'alter trigger DM_A.G disable',
      "comment on column DM_A.P.N is 'it''s'",
      'grant select, insert on DM_A.P to DM_R',
      'grant update (N) on DM_A.P to DM_R',
      'grant select on DM_A.A_TOP to DM_B'
    ],
    spoil: ["update DM_A.P set N = 'x' where ID = 1", 'delete from DM_A.A_KID'],
    more: [
      'grant references, select on DM_A.P to DM_B',
      'create table DM_B.KID(ID number(10) primary key, P number(10) references DM_A.P(ID) on delete cascade)'
    ],
    held: /KID refers to P/,
    block: ['alter table DM_A.A_KID add constraint NO_ check (ID > 1) enable novalidate'],
    seen: [
      "select object_name, object_type, status from dba_objects where owner = 'DM_A' and object_type <> 'INDEX' order by 1, 2",
      "select table_name, grantee, privilege from dba_tab_privs where owner = 'DM_A' order by 1, 2, 3",
      "select column_name, grantee, privilege from dba_col_privs where owner = 'DM_A' order by 1, 2, 3",
      "select constraint_name, status, deferrable, delete_rule from dba_constraints where owner = 'DM_A' and constraint_name like 'DM%' order by 1",
      "select trigger_name, status from dba_triggers where owner = 'DM_A'",
      "select comments from dba_col_comments where owner = 'DM_A' and comments is not null",
      'select ID, N from DM_A.P order by ID',
      'select ID, P, X from DM_A.A_KID order by ID'
    ]
  },
  ...Object.fromEntries(
    (
      [
        ['MySQL', my],
        ['MariaDB', maria]
      ] as const
    ).map(([n, src]): [string, Case] => [
      n,
      {
        src,
        a: 'dm_a',
        clean: ['set foreign_key_checks = 0; drop database if exists dm_b; drop database if exists dm_a; set foreign_key_checks = 1'],
        empty: ['drop database dm_a', 'create database dm_a'],
        make: [
          'create database dm_a',
          'create database dm_b',
          'create table dm_a.p(id int primary key auto_increment, n varchar(20) collate utf8mb4_bin, last int)',
          'create table dm_a.a_kid(id int primary key, p int, constraint k1 foreign key (p) references dm_a.p(id) on delete cascade)',
          'alter table dm_a.p add constraint k2 foreign key (last) references dm_a.a_kid(id)',
          "insert into dm_a.p(id, n) values (1, '王é'), (2, 'B')",
          'insert into dm_a.a_kid values (1, 1), (2, 2)',
          'update dm_a.p set last = 2 where id = 1',
          'create function dm_a.f1(a int) returns int deterministic return a',
          'create view dm_a.b_base as select id, n from dm_a.p',
          'create view dm_a.a_top as select id, dm_a.f1(id) c from dm_a.b_base',
          'create procedure dm_a.pr(in a int) begin select 1; end'
        ],
        spoil: ["update dm_a.p set n = 'x' where id = 1", 'delete from dm_a.a_kid where id = 1'],
        more: ['create table dm_b.kid(id int primary key, p int, foreign key (p) references dm_a.p(id))'],
        held: /kid refers to p/,
        block: ['alter table dm_a.a_kid add constraint no_ check (id > 1)'],
        seen: [
          "select table_name, table_type from information_schema.tables where table_schema = 'dm_a' order by 1, 2",
          "select constraint_name, delete_rule from information_schema.referential_constraints where constraint_schema = 'dm_a' order by 1, 2",
          "select routine_name, routine_type from information_schema.routines where routine_schema = 'dm_a' order by 1",
          "select column_name, collation_name, extra from information_schema.columns where table_schema = 'dm_a' and table_name = 'p' order by 1",
          'select id, n, last from dm_a.p order by id',
          'select id, p from dm_a.a_kid order by id',
          'select id, c from dm_a.a_top order by id'
        ]
      }
    ])
  )
}
for (const [name, c] of Object.entries(CASES))
  test(`${name}: a dump makes a schema again, and replaces rows without touching anything else`, async () => {
    const h = await connect(c.src, c.pw),
      see = async () => {
        const o: unknown[] = []
        for (const q of c.seen) o.push(await h.rows(q))
        return o
      }
    try {
      for (const x of c.clean) await h.run(x)
      await all(h, c.make)
      const made = await see()
      // Made again from nothing.
      const build = await dump(h, c.a, undefined, false)
      await all(h, c.empty)
      assert.deepEqual(await replay(h, build), [])
      assert.deepEqual(await see(), made, 'made again')
      // Over itself it fails, and where that is possible leaves no second copy of the rows.
      assert.ok((await replay(h, build)).length)
      if (/PostgreSQL|Cockroach|SQL Server/.test(name)) assert.deepEqual(await see(), made, 'over itself')
      // New rows for old, all or none.
      if (name === 'PostgreSQL') {
        await all(h, ['alter table dm_a.s1 drop constraint big'])
        made[2] = (made[2] as string[][]).filter((r) => r[1] !== 'big')
      }
      const refill = await dump(h, c.a, undefined, true)
      await all(h, c.spoil)
      assert.notDeepEqual(await see(), made)
      assert.deepEqual(await replay(h, refill), [])
      const back = await see()
      if (name === 'PostgreSQL') (back.pop(), assert.deepEqual(back, made.slice(0, -1)))
      else assert.deepEqual(back, made, 'refilled')
      await all(h, c.spoil)
      await all(h, c.block)
      const spoilt = await see(),
        stop = await h.run(refill, { session: 'stop' })
      assert.ok(stop.statements.at(-1)!.error, 'the block works')
      await h.m['tx.finish']({ ds: h.ds, session: 'stop', how: 'rollback' })
      if (/PostgreSQL|Cockroach|SQL Server|Oracle/.test(name)) assert.ok((await replay(h, refill)).length)
      assert.deepEqual(await see(), spoilt, 'none of it happened')
      // Rows outside the file are safe.
      for (const x of c.clean) await h.run(x)
      await all(h, [...c.make, ...c.more])
      const P = name === 'Oracle' ? 'P' : 'p',
        kept = await see()
      if (c.held === 'errors') {
        const f = await dump(h, c.a, undefined, true)
        assert.ok((await replay(h, f)).length)
      } else {
        await refused(h, c.a, undefined, c.held)
        await refused(h, c.a, [P], /refers to/i)
      }
      assert.deepEqual(await see(), kept)
    } finally {
      for (const x of c.clean) await h.run(x)
      await h.service.stop()
    }
  })
for (const [name, c] of Object.entries(CASES))
  test(`${name}: a file runs, and a schema is copied with all there is in it`, async () => {
    const h = await connect(c.src, c.pw),
      my = /MySQL|MariaDB/.test(name),
      drop = my ? 'drop database if exists dm_c' : 'drop schema if exists dm_c cascade',
      see = async (o: { catalog?: string; schema?: string } = {}) => {
        const out: unknown[] = []
        for (const q of c.seen) {
          const s = await h.run(o.schema ? q.replaceAll(c.a, o.schema) : q, o.catalog ? { catalog: o.catalog, session: 'other' } : {}),
            l = s.statements[0]!
          assert.equal(l.error, undefined, q)
          out.push((await h.m['result.page']({ id: l.result!.id, offset: 0, limit: 500 })).rows)
        }
        // CockroachDB shows the database in the text of a view.
        if (o.catalog) return JSON.parse(JSON.stringify(out).replaceAll(`${o.catalog}.`, 'defaultdb.'))
        return o.schema ? JSON.parse(JSON.stringify(out).replaceAll(o.schema, c.a)) : out
      },
      copy = async (to: { catalog?: string; schema: string }, o: { make?: boolean; data?: boolean; tables?: string[] } = {}) => {
        const s = await h.wait(
          await h.m['copy.schema']({ from: { ds: h.ds, schema: c.a }, to: { ds: h.ds, ...to }, make: false, data: true, ...o })
        )
        return s.error ?? (s.value as { tables: number; left: string[]; failed: string[] })
      }
    try {
      for (const x of [...c.clean, drop]) await h.run(x)
      await all(h, c.make)
      const made = await see()
      // The file is taken in pieces, as the window sends it.
      const sql = Buffer.from(await dump(h, c.a, undefined, false))
      await all(h, c.empty)
      let file: string | undefined
      for (let i = 0; i < sql.length; i += 1000)
        file = await h.m['file.put']({ ...(file ? { id: file } : {}), data: sql.subarray(i, i + 1000).toString('base64') })
      const ran = await h.wait(await h.m['script.start']({ ds: h.ds, file: file! }))
      assert.equal(ran.error, undefined)
      assert.deepEqual((ran.value as any).failed, [])
      assert.deepEqual(await see(), made, 'from the file')
      assert.match(String(await copy({ schema: c.a })), /^Already in .*Nothing was copied\.$/)
      if (my || name === 'PostgreSQL') {
        assert.deepEqual(await copy({ schema: 'dm_c' }, { make: true }), { tables: my ? 2 : 4, left: [], failed: [] })
        assert.deepEqual(await see({ schema: 'dm_c' }), made, 'under another name')
        assert.match(String(await copy({ schema: 'dm_c' }, { make: true })), /exists/)
        await h.run(drop)
        assert.deepEqual(await copy({ schema: 'dm_c' }, { make: true, data: false }), { tables: my ? 2 : 4, left: [], failed: [] })
        assert.deepEqual(await h.rows('select * from dm_c.p'), [])
      }
      if (/PostgreSQL|SQL Server|Cockroach/.test(name)) {
        await h.run('drop database if exists dm_o')
        await all(h, ['create database dm_o'])
        const r = await copy({ catalog: 'dm_o', schema: c.a }, { make: true })
        assert.ok(typeof r === 'object', String(r))
        // Roles belong to one database of SQL Server.
        assert.equal(r.failed.length, name === 'SQL Server' ? 4 : 0, r.failed.join('\n'))
        const there = await see({ catalog: 'dm_o' })
        if (name === 'SQL Server') there[1] = made[1]
        assert.deepEqual(there, made, 'in another database')
      }
      assert.deepEqual(await see(), made, 'the first one is as it was')
    } finally {
      await h.m['ds.disconnect']({ id: h.ds, force: true })
      for (const x of [...c.clean, drop, 'drop database if exists dm_o']) await h.run(x)
      await h.service.stop()
    }
  })
test('PostgreSQL: the dump of a table asks nothing of the sequences of others', async () => {
  const h = await connect(pg),
    drop = ['drop schema if exists dm_z cascade', 'drop role if exists dm_low']
  try {
    await all(h, [
      ...drop,
      "create role dm_low login password 'Odbt_Pass_123'",
      'create schema dm_z',
      'create table dm_z.mine(id int generated by default as identity primary key, k int)',
      'create table dm_z.theirs(id serial primary key)',
      'insert into dm_z.mine(k) values (1), (2)',
      'grant usage on schema dm_z to dm_low',
      'grant select, insert, update, delete, truncate on dm_z.mine to dm_low',
      'grant select on sequence dm_z.mine_id_seq to dm_low'
    ])
    const low = await connect({ ...pg, user: 'dm_low' })
    try {
      for (const [ddl, empty] of [
        [true, false],
        [false, false],
        [false, true]
      ]) {
        const e = await low.wait(
          await low.m['export.start']({
            ds: low.ds,
            name: 'd.sql',
            from: { type: 'dump', schema: 'dm_z', tables: ['mine'], ddl: ddl!, data: true, empty: empty! },
            options: { format: 'sql-insert' }
          })
        )
        assert.equal(e.error, undefined, `${ddl} ${empty}`)
      }
    } finally {
      await low.service.stop()
    }
  } finally {
    for (const x of drop) await h.run(x)
    await h.service.stop()
  }
})
test('triggers that cannot be switched off keep a dump from replacing rows', async () => {
  for (const [src, mk, S, pw] of [
    [
      my,
      [
        'drop database if exists dm_t',
        'create database dm_t',
        'create table dm_t.p(id int primary key)',
        'create trigger dm_t.g before insert on dm_t.p for each row set new.id = new.id + 1'
      ],
      'dm_t',
      undefined
    ],
    [
      ora,
      [
        'create table SYSTEM.DM_T(ID number primary key)',
        'create trigger SYSTEM.DM_TG before insert on SYSTEM.DM_T for each row begin null; end;'
      ],
      'SYSTEM',
      undefined
    ]
  ] as [Src, string[], string, string | undefined][]) {
    const h = await connect(src, pw),
      gone = src === my ? 'drop database if exists dm_t' : 'drop table SYSTEM.DM_T'
    try {
      await h.run(gone)
      await all(h, mk)
      await refused(h, S, [src === my ? 'p' : 'DM_T'], /cannot switch off the trigger/)
    } finally {
      await h.run(gone)
      await h.service.stop()
    }
  }
})
test('SQLite: made again, refilled, and its triggers are back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'odbt-dm-')),
    x = await start(),
    run = async (ds: string, sql: string) => {
      const s = await x.wait(
          await x.m['exec.start']({
            ds,
            session: 's',
            maxRows: 50,
            statements: splitStatements(sql, 'sqlite').map(({ text }) => ({ text }))
          })
        ),
        l = s.statements.at(-1)!
      assert.equal(l.error ?? s.error, undefined, l.sql)
      return l.result ? (await x.m['result.page']({ id: l.result.id, offset: 0, limit: 50 })).rows : []
    }
  const file = async (empty: boolean) => {
    const e = await x.wait(await start_({ m: x.m, ds: 'a' }, 'main', undefined, empty))
    assert.equal(e.error, undefined)
    return Buffer.from((await x.m['file.read']({ id: (e.value as any).file, offset: 0, length: 600000 })).data, 'base64').toString()
  }
  const seen = (ds: string) =>
    Promise.all([]).then(async () => [
      await run(ds, "select type, name, sql from sqlite_master where name not like 'sqlite_%' order by 1, 2"),
      await run(ds, 'select * from p order by id'),
      await run(ds, 'select * from log')
    ])
  try {
    for (const ds of ['a', 'b'])
      await x.m['ds.save']({ source: { id: ds, name: ds, kind: 'sqlite', file: join(dir, ds), options: { create: 'true' } } })
    await run(
      'a',
      "create table p(id integer primary key autoincrement, n text, up int references p(id)); create table log(t text); create trigger g after insert on p begin insert into log values ('in'); end; create trigger d after delete on p begin insert into log values ('out'); end; create view a_top as select * from b_base; create view b_base as select id from p; insert into p values (1, 'a', 2), (2, 'b', null)"
    )
    const made = await seen('a')
    await run('b', await file(false))
    assert.deepEqual((await seen('b')).slice(0, 2), made.slice(0, 2))
    const f = await file(true)
    await run('a', "update p set n = 'x'")
    await run('a', f)
    assert.deepEqual(await seen('a'), made)
  } finally {
    await x.service.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
test('PostgreSQL: partitions and children come back as what they were, each row once', async () => {
  const h = await connect(pg),
    seen = async () => [
      await h.rows(
        "select c.relname, pg_get_partkeydef(c.oid), pg_get_expr(c.relpartbound, c.oid), (select string_agg(inhparent::regclass::text, ',') from pg_inherits where inhrelid = c.oid) from pg_class c where relnamespace = 'dm_p'::regnamespace and relkind in ('r', 'p', 'i', 'I') order by 1"
      ),
      await h.rows('select tableoid::regclass::text, id, at::text from dm_p.ev order by id'),
      await h.rows('select tableoid::regclass::text, id from dm_p.base order by id'),
      await h.rows(
        "select conrelid::regclass::text, pg_get_constraintdef(oid) from pg_constraint where connamespace = 'dm_p'::regnamespace and contype <> 'n' order by 1, 2"
      )
    ]
  try {
    await all(h, [
      'drop schema if exists dm_p cascade',
      'create schema dm_p',
      'create table dm_p.who(id int primary key)',
      'insert into dm_p.who values (1)',
      'create table dm_p.ev(id int, at date, w int references dm_p.who(id), primary key (id, at)) partition by range (at)',
      "create table dm_p.a_24 partition of dm_p.ev for values from ('2024-01-01') to ('2025-01-01')",
      "create table dm_p.a_25 partition of dm_p.ev for values from ('2025-01-01') to ('2026-01-01') partition by list (id)",
      'create table dm_p.a_25_1 partition of dm_p.a_25 for values in (3, 4)',
      'create table dm_p.a_rest partition of dm_p.ev default',
      'create index ev_at on dm_p.ev(at)',
      'create index only_24 on dm_p.a_24(w)',
      'alter table dm_p.a_24 add constraint pos check (id > 0)',
      "insert into dm_p.ev values (1, '2024-05-05', 1), (3, '2025-05-05', 1), (9, '2030-01-01', null)",
      'create table dm_p.base(id int)',
      'create table dm_p.a_more(x int) inherits (dm_p.base)',
      'insert into dm_p.base values (1)',
      'insert into dm_p.a_more values (2, 2)',
      'create extension if not exists file_fdw',
      'create server if not exists dm_f foreign data wrapper file_fdw',
      "create foreign table dm_p.far_away(x text) server dm_f options (filename '/etc/hostname')"
    ])
    const before = await seen()
    for (const t of [undefined, ['ev'], ['a_24'], ['base']]) {
      const f = await dump(h, 'dm_p', t, true)
      await all(h, ['update dm_p.ev set at = at + 1 where id = 1', 'insert into dm_p.base values (5)'].slice(0, t ? 1 : 2))
      if (t?.[0] === 'base') await all(h, ['insert into dm_p.base values (5)', 'update dm_p.ev set at = at - 1 where id = 1'])
      assert.deepEqual(await replay(h, f), [], String(t))
      assert.deepEqual(await seen(), before, String(t))
    }
    const sql = await dump(h, 'dm_p', undefined, false)
    assert.match(sql, /far_away is a foreign table/)
    await all(h, ['drop schema dm_p cascade', 'create schema dm_p'])
    assert.deepEqual(await replay(h, sql), [])
    assert.deepEqual(await seen(), before)
    // Rows of a partition in another schema would go with the others.
    await all(h, [
      'drop schema if exists dm_q cascade',
      'create schema dm_q',
      "create table dm_q.far partition of dm_p.ev for values from ('2040-01-01') to ('2041-01-01')"
    ])
    await refused(h, 'dm_p', ['ev'], /dm_q\.far is a partition/)
  } finally {
    for (const x of [
      'drop schema if exists dm_p cascade',
      'drop schema if exists dm_q cascade',
      'drop extension if exists file_fdw cascade'
    ])
      await h.run(x)
    await h.service.stop()
  }
})
test('rows alone let the numbers go on, also from partitions and in CockroachDB', async () => {
  for (const [src, make] of [
    [crdb, 'create table dm_n(id int generated by default as identity primary key, k int)'],
    [
      pg,
      'create table dm_n(id int generated by default as identity, k int, primary key (id, k)) partition by range (k); create table dm_n1 partition of dm_n for values from (0) to (9)'
    ]
  ] as const) {
    const h = await connect(src),
      drop = 'drop table if exists dm_n'
    try {
      await all(h, [drop, make, 'insert into dm_n(k) values (1)', 'insert into dm_n(k) values (2)'])
      const e = await h.wait(
        await h.m['export.start']({
          ds: h.ds,
          name: 'd.sql',
          from: { type: 'dump', schema: 'public', tables: ['dm_n'], ddl: false, data: true, empty: false },
          options: { format: 'sql-insert' }
        })
      )
      assert.equal(e.error, undefined)
      const { data } = await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 640000 })
      await all(h, [drop, make])
      const s = await h.wait(await h.m['script.start']({ ds: h.ds, file: await h.m['file.put']({ data }) }))
      assert.equal(s.error, undefined)
      await all(h, ['insert into dm_n(k) values (3)'])
      assert.deepEqual(
        (await h.rows('select id from dm_n order by k')).map((r) => Number(r[0])),
        [1, 2, 3],
        src.kind
      )
    } finally {
      await h.run(drop)
      await h.service.stop()
    }
  }
})
for (const [src, clean, fresh, own, make] of [
  [
    pg,
    ['drop schema if exists dm_q cascade'],
    'create schema dm_q',
    'bigint default nextval(\'dm_q."My q"\')',
    'int generated always as identity (start with 5 increment by 3)'
  ],
  [
    crdb,
    ['drop schema if exists dm_q cascade'],
    'create schema dm_q',
    'bigint default nextval(\'dm_q."My q"\')',
    'int generated always as identity (start 5 increment 3)'
  ],
  [
    ms,
    ['drop table if exists dm_q.a', 'drop table if exists dm_q.b', 'drop sequence if exists dm_q.[My q]', 'drop schema if exists dm_q'],
    'create schema dm_q',
    'bigint default next value for dm_q.[My q]',
    'int identity(5, 3)'
  ],
  [maria, ['drop database if exists dm_q'], 'create database dm_q', 'bigint default (nextval(dm_q.`My q`))', 'int auto_increment'],
  [
    ora,
    ['drop user dm_q cascade'],
    'create user dm_q no authentication quota unlimited on users',
    'number default dm_q."My q".nextval',
    'number generated always as identity (start with 5 increment by 3)'
  ]
] as [Src, string[], string, string, string][])
  test(`${src.kind}: numbers go on where they were after a dump, of whatever gives them`, async () => {
    const h = await connect(src),
      oracle = src.kind === 'oracle',
      schema = oracle ? 'DM_Q' : 'dm_q',
      q = src.kind === 'sqlserver' ? 'dm_q.[My q]' : src.kind === 'mariadb' ? 'dm_q.`My q`' : 'dm_q."My q"',
      drop = async () => {
        for (const x of clean) await h.run(x, { keepGoing: true })
      },
      add = (k: number) => all(h, [`insert into dm_q.a(k) values (${k})`, `insert into dm_q.b(k) values (${k})`]),
      see = async (t: string) => (await h.rows(`select id, k from dm_q.${t} order by k`)).map((r) => r.map(Number)),
      play = async (data: string) => {
        const s = await h.wait(
          await h.m['script.start']({ ds: h.ds, file: await h.m['file.put']({ data: Buffer.from(data).toString('base64') }) })
        )
        assert.equal(s.error, undefined)
      }
    try {
      await drop()
      await all(h, [
        fresh,
        `create sequence ${q} start with 10 increment by 5 minvalue 1 maxvalue 1000000`,
        `create table dm_q.a(id ${own} primary key, k int)`,
        `create table dm_q.b(id ${make} primary key, k int)`
      ])
      await add(1)
      await add(2)
      const a = await see('a'),
        b = await see('b')
      assert.deepEqual(a, [
        [10, 1],
        [15, 2]
      ])
      const whole = await dump(h, schema, undefined, false)
      await drop()
      await all(h, [fresh])
      await play(whole)
      await add(3)
      const [a3, b3] = [(await see('a'))[2]!, (await see('b'))[2]!]
      assert.deepEqual((await see('a')).slice(0, 2), a)
      assert.deepEqual((await see('b')).slice(0, 2), b)
      // Oracle and MariaDB only tell where the numbers go on that they keep ready.
      if (/oracle|mariadb/.test(src.kind)) assert.ok(a3[0]! > 15 && a3[0]! % 5 === 0, String(a3))
      else assert.equal(a3[0], 20)
      assert.equal(b3[0], src.kind === 'mariadb' ? 3 : 11)
      // One table says what it needs.
      assert.match(
        await dump(h, schema, [oracle ? 'A' : 'a'], false),
        /^-- \w+ takes numbers from the sequence My q, which is not in this file/m
      )
      assert.doesNotMatch(await dump(h, schema, [oracle ? 'B' : 'b'], false), /takes numbers from the sequence/)
      // Rows alone, for a table that is there and still takes no other numbers afterwards.
      const e = await h.wait(
        await h.m['export.start']({
          ds: h.ds,
          name: 'd.sql',
          from: { type: 'dump', schema, tables: [oracle ? 'B' : 'b'], ddl: false, data: true, empty: false },
          options: { format: 'sql-insert' }
        })
      )
      assert.equal(e.error, undefined)
      await all(h, ['drop table dm_q.b', `create table dm_q.b(id ${make} primary key, k int)`])
      await play(Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 640000 })).data, 'base64').toString())
      await all(h, ['insert into dm_q.b(k) values (4)'])
      assert.deepEqual(await see('b'), [...b, b3, [src.kind === 'mariadb' ? 4 : 14, 4]])
      if (src.kind !== 'mariadb') assert.ok((await h.run('insert into dm_q.b(id, k) values (99, 9)')).statements[0]!.error)
      // A sequence of its own goes on as well, up or down, and never back.
      const T = oracle ? 'A' : 'a',
        rows = async (empty: boolean) => {
          const e = await h.wait(
            await h.m['export.start']({
              ds: h.ds,
              name: 'd.sql',
              from: { type: 'dump', schema, tables: [T], ddl: false, data: true, empty },
              options: { format: 'sql-insert' }
            })
          )
          assert.equal(e.error, undefined)
          return Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 640000 })).data, 'base64').toString()
        },
        put = (k: number) => all(h, [`insert into dm_q.a(k) values (${k})`]),
        last = async () => (await see('a')).at(-1)![0]!
      for (const [start, step] of [
        [10, 5],
        [900, -5]
      ] as const) {
        const made = [
            `create sequence ${q} start with ${start} increment by ${step} minvalue 1 maxvalue 1000 ${src.kind === 'mariadb' ? 'nocache' : ''}`,
            `create table dm_q.a(id ${own} primary key, k int)`
          ],
          unmade = ['drop table dm_q.a', `drop sequence ${q}`],
          after = (n: number, m: number) => assert.ok(step > 0 ? n > m : n < m, `${n} after ${m}, by ${step}`)
        await all(h, [...unmade, ...made])
        for (const k of [1, 2, 3]) await put(k)
        const add = await rows(false),
          instead = await rows(true),
          one = await dump(h, schema, [T], false),
          end = await last()
        // The sequence is there, and behind.
        await all(h, [...unmade, made[0]!])
        await play(one)
        await put(4)
        assert.equal(await last(), end + step, `one table, by ${step}`)
        assert.equal(end, start + 2 * step)
        await all(h, [...unmade, ...made])
        await play(add)
        await put(4)
        assert.equal(await last(), end + step, `rows alone, by ${step}`)
        // The table is further than the file by now.
        for (const k of [5, 6]) await put(k)
        const far = await last()
        for (const file of [add, instead]) {
          if (file === add) await all(h, ['delete from dm_q.a where k > 0'])
          await play(file)
          await put(9)
          after(await last(), far)
          await all(h, ['delete from dm_q.a where k = 9'])
        }
      }
      // More numbers than are told one by one, far from each other, and an end in the middle of them. The other columns have names that are used beside them.
      const names = [
          'a',
          'b',
          'i',
          'm',
          's',
          'v',
          'c',
          'x',
          'odbt_s',
          'maximum_value',
          'minimum_value',
          'max_value',
          'min_value',
          'seqmax',
          'seqmin'
        ],
        most = names.map((n) => `, ${n} int`).join('')
      for (const [step, limits, next] of [
        [1, 'start with 1 increment by 1 minvalue 1 maxvalue 1005', 1001],
        [-1, 'start with 5000 increment by -1 minvalue 995 maxvalue 5000', 999]
      ] as const) {
        const made = (limits: string) => [
            `create sequence ${q} ${limits} ${src.kind === 'mariadb' ? 'nocache' : ''}`,
            `create table dm_q.a(id ${own} primary key, k int${most})`
          ],
          unmade = ['drop table dm_q.a', `drop sequence ${q}`]
        await all(h, [...unmade, ...made('start with 1 increment by 1 minvalue 1 maxvalue 100000')])
        await all(h, [`insert into dm_q.a(id, k) values ${Array.from({ length: 200 }, (_, n) => `(${10 * n + 10}, ${n})`).join(', ')}`])
        for (const file of [await rows(false), await rows(true)]) {
          await all(h, [...unmade, ...made(limits)])
          await play(file)
          await put(999)
          assert.equal(await last(), next, `by ${step}`)
        }
      }
      await all(h, [
        'drop table dm_q.a',
        `drop sequence ${q}`,
        `create sequence ${q} start with 1 increment by 1 minvalue 1 maxvalue 1000`,
        `create table dm_q.a(id ${own} primary key, k int)`
      ])
      // Some rows have numbers that the sequence there never comes to: it goes on after those that it does.
      for (const [start, step, hand, limits] of [
        [10, 5, 600, 'minvalue 1 maxvalue 300'],
        [900, -5, 50, 'minvalue 300 maxvalue 1000']
      ] as const) {
        const made = (limits: string) => [
            `create sequence ${q} start with ${start} increment by ${step} ${limits} ${src.kind === 'mariadb' ? 'nocache' : ''}`,
            `create table dm_q.a(id ${own} primary key, k int)`
          ],
          unmade = ['drop table dm_q.a', `drop sequence ${q}`]
        await all(h, [...unmade, ...made('minvalue 1 maxvalue 1000')])
        for (const k of [1, 2, 3]) await put(k)
        const end = await last()
        await all(h, [`insert into dm_q.a(id, k) values (${hand}, 4)`])
        for (const file of [await rows(false), await rows(true)]) {
          await all(h, [...unmade, ...made(limits)])
          await play(file)
          await put(9)
          assert.equal(await last(), end + step, `${hand} is beyond ${limits}`)
        }
        // A number given by hand counts where the sequence would come to it.
        await all(h, [...unmade, ...made('minvalue 1 maxvalue 1000')])
        await put(1)
        await all(h, [`insert into dm_q.a(id, k) values (${start + 3 * step}, 2)`])
        const file = await rows(false)
        await all(h, [...unmade, ...made(limits)])
        await play(file)
        await put(9)
        const next = await last()
        assert.ok(step > 0 ? next > start + 3 * step : next < start + 3 * step, `${next} after ${start + 3 * step}`)
      }
      if (src.kind === 'postgres') {
        await all(h, [
          'drop table dm_q.a',
          'create table dm_q.a(id int generated by default as identity (start 90 increment -1 minvalue 1 maxvalue 90) primary key, k int)'
        ])
        await put(1)
        const instead = await rows(true)
        for (const k of [2, 3, 4]) await put(k)
        await play(instead)
        await put(5)
        assert.deepEqual(await see('a'), [
          [90, 1],
          [86, 5]
        ])
        // One that was told to begin elsewhere and gave none since says nothing of the rows that are there.
        for (const [by, hand] of [
          [1, 500],
          [-1, 10]
        ] as const) {
          const made = `create table dm_q.a(id int generated by default as identity (start 90 increment ${by} minvalue 1 maxvalue 900) primary key, k int)`
          await all(h, ['drop table dm_q.a', made])
          for (const k of [1, 2, 3]) await put(k)
          await all(h, [`alter table dm_q.a alter id restart with ${hand}`])
          const instead = await rows(true)
          await all(h, ['drop table dm_q.a', made])
          await play(instead)
          await put(4)
          assert.equal(await last(), 90 + 3 * by)
          // One that ends before those rows never comes to them.
          await all(h, [
            'drop table dm_q.a',
            'create table dm_q.a(id int generated by default as identity (minvalue 1 maxvalue 50) primary key, k int)'
          ])
          await play(instead)
          await put(4)
          assert.deepEqual((await see('a')).at(-1), [1, 4])
        }
        // A number given by hand, before the sequence has given any, and beyond what it gave.
        for (const [by, hand, next] of [
          [1, 1, 2],
          [-1, 90, 89]
        ] as const)
          for (const first of [false, true]) {
            const made = `create table dm_q.a(id int generated by default as identity (start ${hand} increment ${by} minvalue 1 maxvalue 90) primary key, k int)`
            await all(h, ['drop table dm_q.a', made])
            if (first) await put(1)
            await all(h, [`insert into dm_q.a values (${first ? next : hand}, 2)`])
            const [whole, instead] = [await dump(h, schema, ['a'], false), await rows(true)]
            await play(instead)
            await put(3)
            assert.equal(await last(), first ? next + by : next, `refilled, by ${by}`)
            await all(h, ['drop table dm_q.a'])
            await play(whole)
            await put(3)
            assert.equal(await last(), first ? next + by : next, `made again, by ${by}`)
          }
      }
    } finally {
      await drop()
      await h.service.stop()
    }
  })
