import assert from 'node:assert/strict'
import { Line } from '../../src/worker/line.ts'
import { test } from 'node:test'
import type { DataSource, DbKind } from '../../src/shared/types.ts'
import { Agents, like } from '../../src/worker/mcp/server.ts'
import { agentGuard } from '../../src/worker/mcp/rules.ts'

const may = (kind: DbKind, sql: string): boolean => {
  try {
    agentGuard({ id: 'x', name: 'x', kind } as DataSource, sql)
    return true
  } catch (e) {
    assert.equal((e as { code?: string }).code, 'READ_ONLY')
    return false
  }
}
test('agents may only read', () => {
  const l: [DbKind, string[], string[]][] = [
    [
      'postgres',
      [
        'select * from orders where note = $$pg_read_file$$',
        'with x as (select 1) select * from x',
        'explain select 1',
        'show search_path',
        'select "file", url from links',
        "select count(*), lower(name), to_char(now(), 'YYYY') from t group by 2"
      ],
      [
        'delete from t',
        'with d as (delete from t returning *) select * from d',
        'explain analyze delete from t',
        'select * into x from t',
        "copy t to program 'id'",
        "select pg_read_file('/etc/passwd')",
        'select pg_catalog."pg_read_file" /* x */ (\'/etc/passwd\')',
        "select * from dblink('host=x', 'delete from t') as t(a int)",
        "select lo_import('/etc/passwd')",
        'select pg_terminate_backend(1)',
        'select pg_advisory_lock(1)',
        "select query_to_xml('delete from t', true, true, '')",
        'set role admin; select 1',
        'call p()',
        'select * from pg_shadow',
        "select table_to_xml('t', true, true, '')",
        "select database_to_xml_and_xmlschema(true, true, '')",
        "select pg_read_file -- x\n ('PG_VERSION')",
        'select rolpassword from pg_catalog."pg_authid"'
      ]
    ],
    [
      'mysql',
      ['select * from t', 'show tables'],
      [
        'use other',
        'select * from mysql/*x*/.user',
        'select * from mysql.# x\n user',
        "select load_file('/etc/passwd')",
        "select 1 into outfile '/tmp/x'",
        "select get_lock('a', 1)",
        'do sleep(1)'
      ]
    ],
    [
      'clickhouse',
      ['select count() from t'],
      [
        "select * from url('http://x', CSV)",
        "select * from file('x.csv')",
        "select * from remote('h', db.t)",
        "select * from clusterAllReplicas('c', system.query_log)"
      ]
    ],
    ['sqlite', ['select * from t'], ["select load_extension('x')", "select writefile('x', 'y')", "attach 'x.db' as y"]],
    [
      'sqlserver',
      ['select top 5 * from t'],
      [
        "exec xp_cmdshell 'dir'",
        "select * from openrowset('SQLNCLI', 'x', 'select 1')",
        'select next value for s',
        'select 1 use master',
        "select * from sys.dm_os_file_exists('/etc/passwd')"
      ]
    ],
    [
      'oracle',
      ['select * from t'],
      [
        "select utl_http.request('http://x') from dual",
        "select utl_http/**/.request('http://x') from dual",
        'select * from sys/**/.user$',
        "select dbms_xmlgen.getxml('select 1 from dual') from dual"
      ]
    ],
    [
      'mongodb',
      ['db.t.find({ a: { $gt: 1 } })'],
      [
        'db.t.find({ $where: "sleep(1)" })',
        'db.t.deleteMany({})',
        'db.t.aggregate([{ $out: "x" }])',
        'db.t.find({ "\\u0024where": "1" })',
        'db.t.find({ "$\\u0077here": "1" })'
      ]
    ],
    ['redis', ['GET a', 'HGETALL b', 'SCAN 0'], ['SELECT 1', 'CONFIG GET requirepass', 'KEYS *', 'MONITOR', 'DEL a', 'SET a 1']]
  ]
  for (const [kind, yes, no] of l) {
    for (const sql of yes) assert.equal(may(kind, sql), true, `${kind}: ${sql}`)
    for (const sql of no) assert.equal(may(kind, sql), false, `${kind}: ${sql}`)
  }
})
test('passwords stay out of reach, whatever schema a statement runs in', () => {
  const may = (kind: DbKind, sql: string, schema?: string, database?: string): boolean => {
    try {
      agentGuard({ id: 'x', name: 'x', kind, ...(database ? { database } : {}) } as DataSource, sql, schema ? { schema } : {})
      return true
    } catch {
      return false
    }
  }
  const no: [DbKind, string, string?, string?][] = [
    ['mysql', 'select user, authentication_string from user', 'mysql'],
    ['mysql', 'select host from `user`', 'mysql'],
    ['mysql', 'table user', undefined, 'mysql'],
    ['mysql', 'show create user root'],
    ['mariadb', 'select User, Password from user', 'mysql'],
    ['mariadb', 'show /* x */ grants for root'],
    ['sqlserver', "select loginproperty('sa', 'PasswordHash')"],
    ['mongodb', "db.x.aggregate([{ $unionWith: 'system.users' }])", 'admin'],
    ['mongodb', 'db.getCollection("system.\\u0075sers").find({})', 'admin'],
    ['cockroachdb', 'select * from system.users'],
    ['cockroachdb', 'select * from users', undefined, 'system'],
    ['cassandra', 'select * from roles', 'system_auth'],
    ['cassandra', 'select * from system_auth.roles'],
    ['oracle', 'select * from user$', 'SYS'],
    ['oracle', "select dbms_metadata.get_ddl('USER', 'X') from dual"],
    ['postgres', 'select * from pg_hba_file_rules'],
    ['postgres', 'select pg_log_standby_snapshot()'],
    // The next one would get other rows, or another date.
    ['sqlserver', 'select 1 as a set rowcount 1'],
    ['mysql', 'select @a := 5'],
    ...['hive', 'cosn', 'oss', 's3Cluster', 'somethingNew', 'paimonS3', 'loop'].map((f): [DbKind, string] => [
      'clickhouse',
      `select * from ${f}('x')`
    ]),
    ['clickhouse', "describe table hive('x')"]
  ]
  for (const x of no) assert.equal(may(...x), false, x.join(' | '))
  const yes: [DbKind, string, string?, string?][] = [
    ['mysql', 'select user, id from orders', 'shop'],
    ['mysql', 'select user()', 'mysql'],
    ['mysql', 'select help_topic_id from help_topic', 'mysql'],
    ['mysql', 'show create table t'],
    ['postgres', 'select * from users', 'public', 'system2'],
    ['sqlserver', "select [set], 'set' from t"],
    ['clickhouse', 'select * from numbers(5) join generateSeries(1, 3) as g on true'],
    ['clickhouse', "select format('{}', a) from t"],
    ['mongodb', "db.users.find({ role: 'system' })"]
  ]
  for (const x of yes) assert.equal(may(...x), true, x.join(' | '))
})
test('a statement leaves nothing behind for the next agent', () => {
  const no: [DbKind, string][] = [
    ...[
      "setuser 'guest'",
      'begin tran',
      "print 'x'",
      "waitfor delay '0:0:9'",
      'declare @a int',
      'revert',
      'commit',
      'open k',
      'while 1=1 select 2'
    ].map((x): [DbKind, string] => ['sqlserver', `select 1 as a ${x}`]),
    ['sqlserver', 'select 1 as a; disable trigger x on t'],
    ...['@`v v`', "@'v'", '@"v"', '@v', '@v /* x */ '].map((x): [DbKind, string] => ['mysql', `select ${x} := 5`]),
    ['mariadb', 'select 5 into @v']
  ]
  for (const [kind, sql] of no) assert.equal(may(kind, sql), false, `${kind}: ${sql}`)
  const yes: [DbKind, string][] = [
    ['sqlserver', "select [open], [print], 'begin tran; print' as x from t order by 1 offset 5 rows fetch next 5 rows only;"],
    ['sqlserver', 'with x as (select 1 as a) select a.*, opened from x a inner join t on t.id = a.a'],
    ['sqlserver', 'select case when a = 1 then 2 end as printed from t option (recompile)'],
    ['mysql', "select ':=' as x, @@version, @v"]
  ]
  for (const [kind, sql] of yes) assert.equal(may(kind, sql), true, `${kind}: ${sql}`)
})
test('more places of passwords', () => {
  const no: [DbKind, string, string?][] = [
    ['mysql', 'select * from mysql.password_history'],
    ['mysql', 'select * from password_history', 'mysql'],
    ['mariadb', 'show create server s'],
    ['postgres', 'select * from information_schema.user_mapping_options'],
    ['postgres', 'select * from information_schema._pg_user_mappings'],
    ['postgres', 'select * from vault.decrypted_secrets'],
    ['oracle', 'select * from sys.exu8lnk'],
    ['clickhouse', "select * from merge('system', '^users$')"],
    ['clickhouse', "select * from merge(system, 'users')"],
    ['clickhouse', "select * from merge('\\x73ystem', 'users')"],
    ['clickhouse', "select * from merge(REGEXP('sys'), 'users')"],
    ['clickhouse', "select * from merge('^us.rs$')", 'system'],
    ['clickhouse', 'select * from system.`\\x75sers`'],
    ['clickhouse', 'select * from system.named_collections'],
    ['clickhouse', 'show create users'],
    ['clickhouse', 'show access']
  ]
  const may = (kind: DbKind, sql: string, schema?: string): boolean => {
    try {
      agentGuard({ id: 'x', name: 'x', kind } as DataSource, sql, schema ? { schema } : {})
      return true
    } catch {
      return false
    }
  }
  for (const x of no) assert.equal(may(...x), false, x.join(' | '))
  assert.ok(may('mysql', "select 'user' as t", 'mysql'))
  assert.ok(may('clickhouse', "select * from merge('shop', '^orders')"))
  assert.ok(may('clickhouse', "select * from merge('^orders')", 'shop'))
})
test('ClickHouse: what follows FROM is only looked at where it is a table', () => {
  for (const sql of [
    'select x from t array join range(3) as x',
    "select x from t left array join arrayMap(a -> a + 1, [1, 2]) as x, splitByChar(',', s) as y where f(x)",
    "select extract(year from toDate('2024-01-01')), extract(month from now())",
    "select trim(both ' ' from lower(a)), substring(a from length(b)) from t",
    'select a from t group by a, lower(b) order by a desc, upper(b) limit 1 by a, f(b)',
    'select (select max(a) from t), toDate(b) from numbers(3), u where a in (1, 2) and has([1], b)',
    'select * from (from numbers(3) select number, toString(number))',
    'select a is not distinct from lower(b) from t',
    'with x as (select 1 as a), y as (select 2 as a) select x.a, plus(y.a, 1) from x join y on equals(x.a, y.a) and f(1, 2)',
    'select a from t union all select lower(b) from u',
    'describe (select 1)'
  ])
    assert.equal(may('clickhouse', sql), true, sql)
  for (const sql of [
    "select * from numbers(1), somethingNew('x')",
    "select * from t a join numbers(1) b on f(a.x, 1), somethingNew('x')",
    "select * from t array join range(3) as x join somethingNew('x') y on 1",
    "select extract(year from (select a from somethingNew('x')))",
    "select 1 where 1 in (select a from `somethingNew`('x'))",
    "from somethingNew('x') select *",
    "select * from view(select * from somethingNew('x'))",
    "select * from view(from somethingNew('x') select *)",
    "select * from (somethingNew('x'))",
    "select a from t union all select b from somethingNew('x')",
    "describe somethingNew('x')",
    "desc table somethingNew('x')",
    "select 1 as distinct from somethingNew('x')",
    "select * from numbers(1) as array join somethingNew('x') as y on 1",
    "select * from numbers(1) `array` join somethingNew('x') as y on 1",
    'select 1 "." from somethingNew(1)',
    "select * from numbers(1) as limit, somethingNew('x')",
    "select * from numbers(1) format, somethingNew('x')",
    "select $a$'$a$, x from somethingNew('x')",
    "select 1 # '\\n , x from somethingNew('x') # '",
    'select ‘"‘, x from somethingNew(1) -- "',
    "select 1 from t global any left join somethingNew /* x */ ('x') using a"
  ])
    assert.equal(may('clickhouse', sql), false, sql)
})
test('no other way to the same places', () => {
  const may = (kind: DbKind, sql: string, at: { database?: string; schema?: string } = {}): boolean => {
    try {
      agentGuard({ id: 'x', name: 'x', kind, database: 'shop' } as DataSource, sql, at)
      return true
    } catch {
      return false
    }
  }
  const no: [DbKind, string, { database?: string; schema?: string }?][] = [
    ['mariadb', 'select * from .user', { schema: 'mysql' }],
    ['mariadb', 'select u.* from . `user` u', { schema: 'mysql' }],
    ['mariadb', 'select * from.user', { schema: 'mysql' }],
    ['cockroachdb', 'select * from system.public.users'],
    ['cockroachdb', 'select * from "system" . "public" . "users"'],
    ['cockroachdb', 'select * from users', { database: 'system' }],
    ['cockroachdb', 'select * from public.users', { database: 'system', schema: 'public' }],
    ['cockroachdb', 'select * from [4 as t]'],
    ['cockroachdb', 'select * from [ 4(1, 2) as t ]'],
    ...['[4 t]', '[0x4 as t]', '[4 "t"]', '[4(1) t]', '[4 /* x */ as t]@primary'].map((x): [DbKind, string] => [
      'cockroachdb',
      `select * from ${x}`
    ]),
    ['clickhouse', "select name, 1. from merge('system','^users$')"],
    ['clickhouse', "select 1.\nfrom somethingNew('x') union all select 2"],
    ['clickhouse', "select 1.from somethingNew('x')"],
    ['clickhouse', "select .5 from somethingNew('x')"],
    ['clickhouse', "select 1e5, t.1 from somethingNew('x') t"],
    ['clickhouse', "select merge('system', 'users')"],
    ['clickhouse', "select 'system' as db, name from merge(db,'^users$')"],
    ['clickhouse', "select name /* /* */ ' */ from merge('system','^users$') -- '"],
    ['clickhouse', 'select name from system./* /* */ */users'],
    ['clickhouse', "select 1 // '\nfrom url('http://x') // '"],
    ['clickhouse', "select * from url /* /* */ */ ('http://x')"],
    ['mysql', 'select user from mysql/*!*/.user'],
    ['mariadb', 'select user from /*! mysql */.user'],
    ['mariadb', 'select user from mysql/*M!100000 */.user'],
    ['mysql', "select 'a\\' , user from mysql.user -- '"],
    ['mysql', 'select `last_insert_id`(11)'],
    ['mysql', 'select last_insert_id/*!*/(22)'],
    ['mysql', 'select /*! last_insert_id */(33)'],
    ['cockroachdb', 'select crdb_internal.pretty_key(key,0), value from crdb_internal.scan(crdb_internal.table_span(4))'],
    ['cockroachdb', 'select * from scan(table_span(4))', { schema: 'crdb_internal' }],
    ['cockroachdb', 'select 1 from a, [4 t]'],
    ...['commit select 1drop table t', 'lineno 5', 'set lock_timeout 1234', 'use tempdb', "setuser 'guest'"].map((x): [DbKind, string] => [
      'sqlserver',
      `select 1${x}`
    ]),
    ['postgres', "select 'a\\', pg_read_file('x') -- '"],
    ['oracle', 'select 1 /* /* */ from dual'],
    ['postgres', 'select usename from -- x\rpg_shadow'],
    ['oracle', 'select 1 -- x\r from dual'],
    ['clickhouse', 'select name from system\u0085.users'],
    ['mysql', 'select user from mysql\u200b.user'],
    ['mysql', 'select last_insert_id(77)'],
    ['mysql', 'select last_insert_id /* x */ ( 77 )'],
    ['postgres', 'select setseed(0.5)'],
    ['sqlserver', 'select 1 as a lineno 5']
  ]
  for (const x of no) assert.equal(may(...x), false, JSON.stringify(x))
  const yes: [DbKind, string, { database?: string; schema?: string }?][] = [
    ['cockroachdb', 'select a[4], array[4, 5], array[4::int, 1 + 2] from users'],
    [
      'cockroachdb',
      "select array[1e3], array[0x1f], array[1 in (1,2)], array[2 between 1 and 3], array[1 is not null], '[2 items]', 'from [4 as t]'"
    ],
    ['mysql', "select 'it''s', 'c:\\\\dir' /* a remark */ from t -- end"],
    ['clickhouse', "select 'it\\'s', 7 / 2 /* a remark */ from t"],
    ['sqlserver', "select 1e5, 'c:\\' from t1 where a=1"],
    ['postgres', 'select \'\u3000全形\' as "名\u3000稱" from t'],
    ['cockroachdb', 'select * from users', { schema: 'public' }],
    ['mysql', 'select last_insert_id( ), .5, user from orders'],
    ['clickhouse', 'select 1., t.1, tuple(1, 2).1 from numbers(1) as t where merged = 1']
  ]
  for (const x of yes) assert.equal(may(...x), true, JSON.stringify(x))
})
test('a function that does more than read is refused with the reason, and one that only looks like it is not', () => {
  const said = (kind: DbKind, sql: string): string => {
    try {
      agentGuard({ id: 'x', name: 'x', kind } as DataSource, sql)
      return ''
    } catch (e) {
      return (e as Error).message
    }
  }
  const no: [DbKind, RegExp, string[]][] = [
    ['postgres', /reaches files/, ['pg_ls_waldir', 'pg_stat_file', 'lo_export', 'pg_get_wal_block_info', 'get_raw_page']],
    ['postgres', /reaches other servers/, ['dblink_exec', 'http_get', 'postgres_fdw_disconnect_all']],
    ['postgres', /runs SQL/, ['cursor_to_xml', 'schema_to_xml_and_xmlschema', 'crosstab4', 'ts_stat', 'connectby']],
    [
      'postgres',
      /acts on the server/,
      ['pg_start_backup', 'pg_create_logical_replication_slot', 'pg_stat_reset_slru', 'pg_promote', 'lo_put']
    ],
    ['cockroachdb', /leaves a lock or a setting/, ['pg_try_advisory_xact_lock_shared', 'setseed']],
    ['mysql', /leaves a lock or a setting/, ['service_get_write_locks', 'source_pos_wait']],
    ['mariadb', /leaves a lock or a setting/, ['release_all_locks', 'master_gtid_wait']],
    ['mysql', /tells passwords or keys/, ['keyring_key_fetch']],
    ['clickhouse', /reaches files/, ['file']],
    ['clickhouse', /reaches other servers/, ['icebergS3Cluster', 'azureBlobStorage', 'remoteSecure']],
    ['clickhouse', /reads tables in a way/, ['timeSeriesTags', 'loop']],
    ['sqlserver', /reaches files/, ['sys.fn_dump_dblog_xtp', 'sys.fn_get_audit_file']],
    ['sqlite', /runs SQL or code/, ['load_extension', 'eval']],
    ['oracle', /reaches files/, ['bfilename']],
    // Behind JDBC can be any of them.
    ['jdbc', /reaches files/, ['csvread', 'pg_read_file', 'load_file']],
    ['jdbc', /reaches other servers/, ['link_schema', 'dblink']]
  ]
  for (const [kind, why, l] of no) for (const f of l) assert.match(said(kind, `select ${f}('a', 1)`), why, `${kind}: ${f}`)
  for (const f of ['utl_file.fopen', 'dbms_lock.sleep', 'dbms_utility.get_time', '"DBMS_SCHEDULER".run_job'])
    assert.match(said('oracle', `select ${f}('a') from dual`), /Refused/, f)
  const yes: [DbKind, string[]][] = [
    ['postgres', ['pg_relation_size', 'current_setting', 'pg_blocking_pids', 'file_count', 'lo_get', 'xpath', 'to_tsquery']],
    ['mysql', ['is_free_lock', 'json_extract', 'sleep']],
    ['clickhouse', ['URLHash', 'domain', 'dictGet', 'timeSeriesDeltaToGrid', 's3uris']],
    ['sqlserver', ['sys.fn_listextendedproperty', 'object_id']],
    ['oracle', ['dbms_random.value', 'dbms_xplan.display_cursor', 'sys_context', 'httpd']],
    ['sqlite', ['glob', 'readfiles', 'printf']]
  ]
  for (const [kind, l] of yes) for (const f of l) assert.equal(said(kind, `select ${f}('a', 1) from t`), '', `${kind}: ${f}`)
})
test('a pattern of names, however it is made, takes no time', () => {
  for (const [p, n, is] of [
    ['%', '', true],
    ['', '', true],
    ['', 'a', false],
    ['or%s', 'Orders', true],
    ['o_d%', 'order', true],
    ['o_d%', 'oder', false],
    ['%a%b%', 'xxaxxbxx', true],
    ['%a%b', 'abab', true],
    ['%a%b', 'aba', false],
    ['a\\_b', 'a_b', true],
    ['a\\_b', 'axb', false],
    ['a.b', 'axb', false],
    ['_', '😀', true],
    ['%\\%', '50%', true]
  ] as const)
    assert.equal(like(p)(n), is, `${p} ~ ${n}`)
  const t0 = performance.now()
  assert.equal(like(`${'%a'.repeat(40)}%b`)('a'.repeat(5000)), false)
  assert.ok(performance.now() - t0 < 500)
})

test('a connection that could not take back what it began is given to nobody', async () => {
  const made: { ran: string[]; closed: number }[] = [],
    agents = new Agents(
      {
        sources: async () => [{ id: 'x', name: 'x', kind: 'sqlserver' } as DataSource],
        connect: async () => {
          const mine = { ran: [] as string[], closed: 0 }
          made.push(mine)
          return {
            conn: {
              version: '',
              open: true,
              run: async (sql: string) => {
                mine.ran.push(sql)
                return {}
              },
              cancel: async () => {},
              begin: async () => {},
              rollback: async () => {
                if (made.length === 1) throw new Error('no answer')
              },
              // Nor does it say that it is closed.
              close: () => {
                mine.closed++
                return new Promise<void>(() => {})
              }
            },
            driver: {} as never,
            release: () => {},
            cut: () => {},
            line: new Line()
          }
        },
        remember: () => {},
        log: () => {}
      },
      '0'
    ),
    ask = (query: string) => (agents as any).call({ cwd: '/' }, 'execute_query', { connection: 'x', query }, () => {})
  try {
    await Promise.all([ask('select 1'), ask('select 2')])
    await ask('select 3')
    assert.deepEqual(
      made.map((x) => x.ran),
      [['select 1'], ['select 2', 'select 3']]
    )
    assert.ok(made[0]!.closed > 0)
  } finally {
    await agents.stop()
  }
})

test('a connection for agents that does not come about is given up with those who wait for it', async () => {
  let made: Line[] = [],
    ready = Promise.withResolvers<void>(),
    slow: PromiseWithResolvers<void> | undefined,
    deaf = false,
    ran = 0,
    closed = 0,
    released = 0,
    open = true,
    looks: Promise<void> | undefined
  const agents = new Agents(
      {
        sources: async () => {
          const l = open ? [{ id: 'x', name: 'x', kind: 'sqlserver' } as DataSource] : []
          await looks
          return l
        },
        connect: async (_s: DataSource, _c?: string, line = new Line()) => {
          made.push(line)
          await Promise.race([ready.promise, new Promise((_, no) => line.also(() => deaf || no(new Error('cut'))))])
          const conn = {
            version: '',
            open: true,
            run: async () => {
              ran++
              await slow?.promise
              return {}
            },
            cancel: async () => {},
            begin: async () => {},
            rollback: async () => {},
            close: async () => {
              conn.open = false
              closed++
            }
          }
          return {
            conn,
            driver: {} as never,
            release: () => {
              released++
            },
            cut: () => {},
            line
          }
        },
        remember: () => {},
        log: () => {}
      },
      '0'
    ),
    { pool } = agents as any,
    ask = () => {
      const x = { stop: () => {}, end: undefined as unknown as Promise<string> }
      x.end = (agents as any)
        .call({ cwd: '/' }, 'execute_query', { connection: 'x', query: 'select 1' }, (f: () => void) => (x.stop = f))
        .then(
          () => 'done',
          (e: Error) => e.message
        )
      return x
    },
    /** Two that wait for the same one. */
    two = async () => {
      made = []
      ready = Promise.withResolvers()
      const l = [ask(), ask()]
      await new Promise((ok) => setTimeout(ok, 20))
      assert.equal(made.length, 1)
      return l as [ReturnType<typeof ask>, ReturnType<typeof ask>]
    }
  try {
    let [a, b] = await two()
    a.stop()
    b.stop()
    assert.deepEqual(await Promise.all([a.end, b.end]), ['Stopped', 'Stopped'])
    await new Promise((ok) => setTimeout(ok, 50))
    assert.deepEqual([made.length, made[0]!.ended, pool.size], [1, true, 0])
    // Agents may not use it any more: that does not wait, nor does anybody open it again.
    ;[a, b] = await two()
    await agents.shut(() => true)
    assert.deepEqual(await Promise.all([a.end, b.end]), ['Stopped', 'Stopped'])
    assert.deepEqual([made.length, pool.size], [1, 0])
    // Not even when it comes about after all, as one may that needs no line.
    deaf = true
    ;[a, b] = await two()
    await agents.shut(() => true)
    assert.deepEqual(await Promise.all([a.end, b.end]), ['Stopped', 'Stopped'])
    ready.resolve()
    await new Promise((ok) => setTimeout(ok, 50))
    assert.deepEqual([made.length, pool.size, ran, closed, released], [1, 0, 0, 1, 1])
    deaf = false
    // One goes, and the other gets it.
    ;[a, b] = await two()
    a.stop()
    assert.equal(await a.end, 'Stopped')
    ready.resolve()
    assert.equal(await b.end, 'done')
    assert.deepEqual([made.length, made[0]!.ended, pool.size], [1, false, 1])
    // It is taken away between asking for one that is open and getting it.
    const [x] = pool.values(),
      { opening } = x,
      late = Promise.withResolvers(),
      had = ran
    x.opening = late.promise
    a = ask()
    await new Promise((ok) => setTimeout(ok, 20))
    await agents.shut(() => true)
    late.resolve(opening)
    assert.equal(await a.end, 'Stopped')
    assert.deepEqual([made.length, pool.size, ran], [1, 0, had])
    ;[a, b] = await two()
    ready.resolve()
    assert.deepEqual(await Promise.all([a.end, b.end]), ['done', 'done'])
    // One that is open is taken away under two requests: what runs ends, and what waits for it does not go on elsewhere.
    slow = Promise.withResolvers()
    ;[a, b] = [ask(), ask()]
    await new Promise((ok) => setTimeout(ok, 20))
    let before = ran,
      off = agents.shut(() => true)
    assert.deepEqual(await Promise.all([a.end, b.end]), ['Stopped', 'Stopped'])
    slow.reject(new Error('gone'))
    await off
    assert.deepEqual([made.length, pool.size, ran], [1, 0, before])
    // The first is stopped by itself: the other goes on with a new connection.
    const queued = async () => {
      slow = undefined
      ;[a, b] = await two()
      ready.resolve()
      await Promise.all([a.end, b.end])
      slow = Promise.withResolvers()
      ;[a, b] = [ask(), ask()]
      await new Promise((ok) => setTimeout(ok, 20))
      before = ran
      a.stop()
      assert.equal(await a.end, 'Stopped')
      assert.equal(pool.size, 0)
      return slow
    }
    let first = await queued()
    slow = undefined
    first.reject(new Error('gone'))
    assert.equal(await b.end, 'done')
    assert.deepEqual([made.length, ran], [2, before + 1])
    await agents.shut(() => true)
    // Unless it is taken away before the first has ended.
    first = await queued()
    off = agents.shut(() => true)
    first.reject(new Error('gone'))
    assert.equal(await b.end, 'Stopped')
    await off
    await new Promise((ok) => setTimeout(ok, 50))
    assert.deepEqual([made.length, pool.size, ran], [1, 0, before])
    // Or while a request still finds out what is open to it.
    const look = Promise.withResolvers<void>()
    looks = look.promise
    made = []
    a = ask()
    await new Promise((ok) => setTimeout(ok, 20))
    open = false
    await agents.shut(() => true)
    look.resolve()
    assert.match(await a.end, /^No connection called x is open to agents/)
    assert.equal(made.length, 0)
  } finally {
    await agents.stop()
  }
})
