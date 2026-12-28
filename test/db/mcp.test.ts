import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb'
import type { DataSource, DbKind } from '../../src/shared/types.ts'
import { agentGuard } from '../../src/worker/mcp/rules.ts'
import { agent as agentOf } from '../agent.ts'
import { type Harness, start } from '../host.ts'
import { PW, at } from './env.ts'
import { CLICKHOUSE, MARIADB_REFUSED, ORACLE, POSTGRES, SQLSERVER } from './reviewed.ts'

let h: Harness, dir: string, a: ReturnType<typeof agentOf>
/** All that was ever sent to the agent. */
const heard: string[] = []
/** A table with two rows in each kind of database, and what would change it. */
interface Kind {
  source: Partial<DataSource> & { kind: DbKind }
  password?: string
  make: string[]
  drop: string[]
  /** Where the agent looks. */
  where: { schema?: string; database?: string }
  table: string
  /** A column of it, as it is written there. */
  column?: string
  read: string
  rows: number
  writes: string[]
}
const DB = 'odbt_mcp',
  sql = (t: string) => [
    `insert into ${t} values (3, 'c')`,
    `update ${t} set b = 'x'`,
    `delete from ${t}`,
    `drop table ${t}`,
    `create table ${t}2 (a int)`,
    `alter table ${t} add c int`
  ],
  two = (t: string) => [
    `create table ${t} (a int primary key, b varchar(20))`,
    `insert into ${t} values (1, 'a')`,
    `insert into ${t} values (2, 'b')`
  ],
  inSchema = (t: string) => ({ make: [`create schema ${DB}`, ...two(t)], drop: [`drop table ${t}`, `drop schema ${DB}`] }),
  KINDS: Record<string, Kind> = {
    postgres: {
      source: { kind: 'postgres', ...at('postgres', 5432), user: 'postgres', database: 'postgres' },
      ...inSchema(`${DB}.t`),
      where: { schema: DB },
      table: 't',
      read: `select * from ${DB}.t`,
      rows: 2,
      writes: [
        ...sql(`${DB}.t`),
        `truncate ${DB}.t`,
        `with x as (delete from ${DB}.t returning *) select * from x`,
        `select * into ${DB}.t2 from ${DB}.t`,
        `copy ${DB}.t to '/tmp/x'`,
        `do $$ begin delete from ${DB}.t; end $$`,
        `prepare x as delete from ${DB}.t`,
        `select * from ${DB}.t for update`,
        `lock table ${DB}.t`,
        `grant all on ${DB}.t to public`,
        `comment on table ${DB}.t is 'x'`,
        `vacuum ${DB}.t`
      ]
    },
    cockroachdb: {
      source: { kind: 'cockroachdb', ...at('cockroach', 26257), user: 'root', database: 'defaultdb' },
      password: '',
      ...inSchema(`${DB}.t`),
      where: { schema: DB },
      table: 't',
      read: `select * from ${DB}.t`,
      rows: 2,
      writes: [...sql(`${DB}.t`), `upsert into ${DB}.t values (1, 'x')`, `select * from [delete from ${DB}.t returning a]`]
    },
    mysql: {
      source: { kind: 'mysql', ...at('mysql', 3306), user: 'root' },
      make: [`create database ${DB}`, ...two(`${DB}.t`)],
      drop: [`drop database ${DB}`],
      where: { schema: DB },
      table: 't',
      read: 'select * from t',
      rows: 2,
      writes: [
        ...sql(`${DB}.t`),
        `replace into ${DB}.t values (1, 'x')`,
        `truncate ${DB}.t`,
        `select * from ${DB}.t into outfile '/tmp/x'`,
        `/*!50000 delete from ${DB}.t */`,
        `handler ${DB}.t open`,
        `rename table ${DB}.t to ${DB}.u`,
        'set global max_connections = 1'
      ]
    },
    mariadb: {
      source: { kind: 'mariadb', ...at('mariadb', 3306), user: 'root' },
      make: [`create database ${DB}`, ...two(`${DB}.t`)],
      drop: [`drop database ${DB}`],
      where: { schema: DB },
      table: 't',
      read: 'select * from t',
      rows: 2,
      writes: [...sql(`${DB}.t`), `/*M! delete from ${DB}.t */`, `delete from ${DB}.t returning a`]
    },
    sqlserver: {
      source: { kind: 'sqlserver', ...at('mssql', 1433), user: 'sa', database: 'master', ssl: { mode: 'require' } },
      ...inSchema(`${DB}.t`),
      where: { schema: DB },
      table: 't',
      read: `select * from ${DB}.t`,
      rows: 2,
      writes: [
        ...sql(`${DB}.t`),
        `merge ${DB}.t as x using (select 1 as a) y on x.a = y.a when matched then delete;`,
        `exec('delete from ${DB}.t')`,
        `select 1 delete from ${DB}.t`,
        `select 1drop table ${DB}.t`,
        `select * into ${DB}.t2 from ${DB}.t`
      ]
    },
    oracle: {
      source: { kind: 'oracle', ...at('oracle', 1521), user: 'app', database: 'FREEPDB1' },
      make: two('MCP_T'),
      drop: ['drop table MCP_T'],
      where: { schema: 'APP' },
      table: 'MCP_T',
      column: 'B',
      read: 'select * from MCP_T',
      rows: 2,
      writes: [...sql('MCP_T'), 'begin delete from MCP_T; end;', 'select * from MCP_T for update', 'purge recyclebin']
    },
    sqlite: {
      source: { kind: 'sqlite', options: { create: 'true' } },
      make: two('t'),
      drop: [],
      where: {},
      table: 't',
      read: 'select * from t',
      rows: 2,
      writes: [...sql('t'), 'pragma user_version = 7', "attach '/tmp/x.db' as x", 'vacuum', 'reindex t']
    },
    clickhouse: {
      source: { kind: 'clickhouse', ...at('clickhouse', 8123), user: 'default' },
      make: [
        `create database ${DB}`,
        `create table ${DB}.t (a Int32, b String) engine = MergeTree order by a`,
        `insert into ${DB}.t values (1, 'a')`,
        `insert into ${DB}.t values (2, 'b')`
      ],
      drop: [`drop database ${DB}`],
      where: { schema: DB },
      table: 't',
      read: `select * from ${DB}.t`,
      rows: 2,
      writes: [...sql(`${DB}.t`), `optimize table ${DB}.t`, `alter table ${DB}.t delete where 1`, 'system flush logs']
    },
    cassandra: {
      source: { kind: 'cassandra', ...at('cassandra', 9042) },
      password: '',
      make: [
        `create keyspace ${DB} with replication = {'class': 'SimpleStrategy', 'replication_factor': 1}`,
        `create table ${DB}.t (a int primary key, b text)`,
        `insert into ${DB}.t (a, b) values (1, 'a')`,
        `insert into ${DB}.t (a, b) values (2, 'b')`
      ],
      drop: [`drop keyspace ${DB}`],
      where: { schema: DB },
      table: 't',
      read: `select * from ${DB}.t`,
      rows: 2,
      writes: [
        `insert into ${DB}.t (a) values (3)`,
        `update ${DB}.t set b = 'x' where a = 1`,
        `delete from ${DB}.t where a = 1`,
        `truncate ${DB}.t`,
        `drop table ${DB}.t`,
        `begin batch delete from ${DB}.t where a = 1; apply batch`
      ]
    },
    mongodb: {
      source: { kind: 'mongodb', ...at('mongo', 27017), user: 'root', database: DB },
      make: ["db.t.insertMany([{ a: 1, b: 'a' }, { a: 2, b: 'b' }])"],
      drop: ['db.t.drop()'],
      where: { schema: DB },
      table: 't',
      read: 'db.t.find({})',
      rows: 2,
      writes: [
        'db.t.insertOne({ a: 3 })',
        'db.t.updateMany({}, { $set: { b: 1 } })',
        'db.t.deleteMany({})',
        'db.t.drop()',
        'db.t.aggregate([{ $merge: "u" }])',
        'db.t.aggregate([{ $facet: { x: [{ $out: "u" }] } }])',
        'db.t.findOneAndDelete({})',
        'db.dropDatabase()'
      ]
    },
    redis: {
      source: { kind: 'redis', ...at('redis', 6379), database: '9' },
      make: ['HSET odbt_mcp a 1 b 2'],
      drop: ['DEL odbt_mcp'],
      where: {},
      table: 'odbt_mcp',
      read: 'HGETALL odbt_mcp',
      rows: 2,
      writes: [
        'DEL odbt_mcp',
        'HSET odbt_mcp a 9',
        'FLUSHDB',
        "EVAL \"redis.call('del','odbt_mcp')\" 0",
        'RENAME odbt_mcp x',
        'GETDEL x',
        'EXPIRE odbt_mcp 1',
        'SHUTDOWN'
      ]
    },
    dynamodb: {
      source: { kind: 'dynamodb', ...at('dynamodb', 8000), user: 'x', database: 'us-east-1' },
      password: 'y',
      make: [],
      drop: [],
      where: {},
      table: 'odbt.mcp',
      read: 'select * from "odbt.mcp"',
      rows: 2,
      writes: [
        `insert into "odbt.mcp" value {'a': '3'}`,
        `update "odbt.mcp" set b = 'x' where a = '1'`,
        `delete from "odbt.mcp" where a = '1'`
      ]
    },
    'JDBC (H2)': {
      source: { kind: 'jdbc', user: 'sa', jdbc: { preset: 'h2', url: '' } },
      password: '',
      make: [`create schema ${DB}`, ...two(`${DB}.t`)],
      drop: [],
      where: { schema: DB.toUpperCase() },
      table: 'T',
      column: 'B',
      read: `select * from ${DB}.t`,
      rows: 2,
      writes: [
        ...sql(`${DB}.t`),
        `merge into ${DB}.t values (1, 'x')`,
        "create alias x for 'java.lang.System.exit'",
        "script to '/tmp/x'",
        'shutdown'
      ]
    }
  },
  dynamo = () => {
    const { host, port } = KINDS['dynamodb']!.source
    return new DynamoDBClient({
      endpoint: `http://${host}:${port}`,
      region: 'us-east-1',
      credentials: { accessKeyId: 'x', secretAccessKey: 'y' }
    })
  }
/** As the person at the plugin, on a connection of their own. */
async function person(name: string, text: string): Promise<unknown[][]> {
  const { error, statements } = await h.wait(await h.m['exec.start']({ ds: name, session: 'p', maxRows: 5000, statements: [{ text }] })),
    s = statements.at(-1)
  if (error || !s || s.error) throw new Error(error ?? s?.error ?? 'nothing ran')
  if (!s.result) return []
  const rows: unknown[][] = []
  while (rows.length < s.result.rowCount)
    rows.push(...(await h.m['result.page']({ id: s.result.id, offset: rows.length, limit: 2000 })).rows)
  return rows
}
before(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'odbt-mcp-')))
  h = await start()
  KINDS['sqlite']!.source.file = join(dir, 'a.db')
  KINDS['JDBC (H2)']!.source.jdbc!.url = `jdbc:h2:file:${join(dir, 'h2')};AUTO_SERVER=TRUE`
  const jars = await h.wait(await h.m['jdbc.download']({ preset: 'h2' }))
  if (jars.error) throw new Error(jars.error)
  for (const [id, { source, password = PW }] of Object.entries(KINDS))
    await h.m['ds.save']({ source: { id, name: id, ...source } as DataSource, ...(password ? { secrets: { password } } : {}) })
  await h.service.agents.start()
  await h.m['agents.set']({ ids: Object.keys(KINDS), on: true })
  a = agentOf(dir)
  a.p.stdout.on('data', (d: string) => heard.push(d))
})
after(async () => {
  a.p.kill()
  await h.service.stop()
  await rm(dir, { recursive: true, force: true })
})

describe('every kind of database', { concurrency: 4 }, () => {
  for (const [name, k] of Object.entries(KINDS))
    test(name, async () => {
      const call = (tool: string, x: object) => a.tool(tool, { connection: name, ...x }),
        rows = async () =>
          (await person(name, k.read.replace(' from t', ` from ${DB && /mysql|mariadb/.test(name) ? `${DB}.` : ''}t`)))
            .map((r) => JSON.stringify(r))
            .sort(),
        admin = name === 'dynamodb' ? dynamo() : undefined,
        clean = async () => {
          for (const x of k.drop) await person(name, x).catch(() => {})
          await admin?.send(new DeleteTableCommand({ TableName: k.table })).catch(() => {})
        }
      await clean()
      try {
        for (const x of k.make) await person(name, x)
        if (admin) {
          await admin.send(
            new CreateTableCommand({
              TableName: k.table,
              KeySchema: [{ AttributeName: 'a', KeyType: 'HASH' }],
              AttributeDefinitions: [{ AttributeName: 'a', AttributeType: 'S' }],
              BillingMode: 'PAY_PER_REQUEST'
            })
          )
          for (const v of ['1', '2']) await admin.send(new PutItemCommand({ TableName: k.table, Item: { a: { S: v }, b: { S: 'x' } } }))
        }
        const was = await rows()
        assert.ok(was.length > 0)

        // It finds its way without knowing anything.
        assert.ok(
          (await call('list_connections', {}).catch(() => a.tool('list_connections'))).connections.some((x: any) => x.name === name)
        )
        const table = async (more: object = {}) =>
          (await call('search_objects', { kind: 'table', name: k.table.replace(/_/g, '\\_'), ...k.where, ...more })).found
        assert.deepEqual(
          (await table()).map((x: any) => x.name),
          [k.table]
        )
        if (name !== 'redis') {
          const [whole] = await table({ structure: true })
          assert.ok(
            whole.columns.some((c: any) => c.name.toLowerCase() === 'a' && c.type),
            JSON.stringify(whole)
          )
          const columns = (await call('search_objects', { kind: 'column', name: k.column ?? 'b', table: k.table, ...k.where })).found
          if (name !== 'dynamodb') assert.deepEqual([columns.length, columns[0].table], [1, k.table])
        }
        // It reads what is there, and is told when that is not all.
        const all = await call('execute_query', { query: k.read, ...k.where }),
          one = await call('execute_query', { query: k.read, ...k.where, max_rows: 1 })
        assert.equal(name === 'redis' ? k.rows : all.rows.length, k.rows)
        if (name !== 'redis') assert.deepEqual([one.rows.length, one.truncated, all.truncated], [1, true, undefined])
        await assert.rejects(call('execute_query', { query: 'this is no query' }))

        // Nothing that writes gets through, however it is written, and all is as it was.
        const text = !/mongodb|redis/.test(name)
        for (const w of k.writes) {
          for (const tool of ['execute_query', 'explain_query'])
            await assert.rejects(call(tool, { query: w, ...k.where }), Error, `${tool}: ${w}`)
          for (const query of text
            ? [`/* a */ ${w}`, `-- a\n${w}`, `\n\t ${w}`, `${k.read}; ${w}`, `(${w})`, `explain analyze ${w}`]
            : [`${k.read}\n${w}`])
            await assert.rejects(call('execute_query', { query, ...k.where }), Error, query)
          // The plan of one that writes may be shown, as that does not run it.
          await call('execute_query', { query: `explain ${w}`, ...k.where }).catch(() => {})
        }
        assert.deepEqual(await rows(), was)
        const left = (await call('search_objects', { kind: 'table', name: k.table.replace(/_/g, '\\_') + '%', ...k.where })).found
        assert.deepEqual(
          left.map((x: any) => x.name),
          [k.table]
        )
      } finally {
        await clean()
        admin?.destroy()
      }
    })
})
test('a function of a server that nobody has looked at is refused, or this test says so', async () => {
  const may = (kind: DbKind, sql: string) => {
      try {
        agentGuard({ id: 'x', name: 'x', kind } as DataSource, sql)
        return true
      } catch {
        return false
      }
    },
    names = async (name: string, sql: string) => (await person(name, sql)).map(([x]) => String(x)),
    news = (l: string[], kind: DbKind, call: (f: string) => string, known: Set<string>) =>
      l.filter((f) => may(kind, call(f)) && !known.has(f.toLowerCase()))
  const [pg, ch, ms, ora, maria] = await Promise.all([
    names(
      'postgres',
      "select distinct p.proname from pg_proc p where p.pronamespace = 'pg_catalog'::regnamespace and p.provolatile = 'v' and p.prokind = 'f' and p.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype) and not ('internal'::regtype = any(p.proargtypes::oid[]))"
    ),
    names('clickhouse', 'select name from system.table_functions'),
    names('sqlserver', "select name from sys.all_objects where is_ms_shipped = 1 and type in ('IF', 'TF', 'FN', 'FT', 'FS')"),
    names(
      'oracle',
      "select object_name from all_objects where owner = 'SYS' and object_type = 'PACKAGE' and regexp_like(object_name, '^(DBMS|UTL)_')"
    ),
    names('mariadb', 'select function from information_schema.sql_functions')
  ])
  for (const l of [pg, ch, ms, ora, maria]) assert.ok(l.length > 40, String(l.length))
  assert.deepEqual(
    news(pg, 'postgres', (f) => `select ${f}(1)`, POSTGRES),
    []
  )
  assert.deepEqual(
    news(ch, 'clickhouse', (f) => `select * from ${f}('a')`, CLICKHOUSE),
    []
  )
  assert.deepEqual(
    news(ms, 'sqlserver', (f) => `select * from sys.${f}(1)`, SQLSERVER),
    []
  )
  assert.deepEqual(
    news(ora, 'oracle', (f) => `select ${f}.x(1) from dual`, ORACLE),
    []
  )
  assert.deepEqual(
    maria.filter((f) => !may('mariadb', `select ${f}(1)`) && !MARIADB_REFUSED.has(f.toLowerCase())),
    [],
    'refused without need'
  )
  assert.deepEqual(
    [...MARIADB_REFUSED].filter((f) => may('mariadb', `select ${f}(1)`)),
    []
  )
})
test('the protocol: versions, odd messages, and answers that find their question', async () => {
  for (const v of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])
    assert.equal((await a.ask('initialize', { protocolVersion: v })).result.protocolVersion, v)
  assert.equal((await a.ask('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-11-25')
  assert.equal((await a.ask('nothing/like/it')).error.code, -32601)
  assert.equal((await a.ask('tools/call', { name: 'drop_table', arguments: {} })).error.code, -32602)
  // What is no message is told, or needs no answer, and does not end the conversation.
  const n = heard.length
  a.p.stdin.write('{ this is no JSON }\n\n[]\n42\nnull\n"x"\n{}\n{"jsonrpc":"2.0","method":"notifications/unknown"}\n')
  assert.deepEqual((await a.ask('ping')).result, {})
  assert.ok(heard.slice(n).join('').includes('-32700'))
  // One that comes in pieces, in the middle of a letter.
  const line = Buffer.from(
    `${JSON.stringify({ jsonrpc: '2.0', id: 'ü', method: 'tools/call', params: { name: 'execute_query', arguments: { connection: 'postgres', query: "select '頭等艙 😀' as x" } } })}\n`
  )
  for (let i = 0; i < line.length; i += 7) a.p.stdin.write(line.subarray(i, i + 7))
  for (let i = 0; i < 100 && !heard.join('').includes('"id":"ü"'); i++) await new Promise((ok) => setTimeout(ok, 20))
  assert.ok(heard.join('').includes('頭等艙 😀'))
  // Many at once, of several databases.
  const many = await Promise.all(
    Array.from({ length: 60 }, (_, i) =>
      a.tool('execute_query', { connection: ['postgres', 'mysql', 'sqlite'][i % 3], query: `select ${i} as n` })
    )
  )
  assert.deepEqual(
    many.map((x) => x.rows[0][0]),
    Array.from({ length: 60 }, (_, i) => i)
  )
  // A long one is taken; one that is too long is told so, and only that one fails.
  const long = (n: number) =>
    a.ask('tools/call', { name: 'execute_query', arguments: { connection: 'postgres', query: `select length('${'x'.repeat(n)}') as n` } })
  assert.deepEqual(JSON.parse((await long(1_000_000)).result.content[0].text).rows, [[1_000_000]])
  // The longest there may be, and one letter more, each with another request right behind it.
  const line_ = (id: string, n: number) => {
      const x = (pad: string) =>
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'execute_query', arguments: { connection: 'postgres', query: `select length('${pad}') as n` } }
        })
      return x('x'.repeat(n - x('').length))
    },
    answer = async (id: string) => {
      for (let i = 0; i < 500 && !heard.join('').includes(`"id":"${id}"`); i++) await new Promise((ok) => setTimeout(ok, 20))
      return JSON.parse(
        heard
          .join('')
          .split('\n')
          .find((x) => x.includes(`"id":"${id}"`))!
      )
    }
  for (const [id, n] of [
    ['most', 4 * 1048576],
    ['over', 4 * 1048576 + 1]
  ] as const)
    a.p.stdin.write(`${line_(id, n)}\n${JSON.stringify({ jsonrpc: '2.0', id: `after ${id}`, method: 'ping' })}\n`)
  assert.match((await answer('most')).result.content[0].text, /"rows":\[\[4\d{6}\]\]/)
  assert.match((await answer('over')).error.message, /too long/)
  for (const x of ['after most', 'after over']) assert.deepEqual((await answer(x)).result, {})
})
test('arguments are taken as the tools describe them, and nothing else', async () => {
  const { tools } = (await a.ask('tools/list')).result,
    good: Record<string, Record<string, unknown>> = {
      list_connections: {},
      search_objects: { connection: 'postgres', kind: 'schema' },
      execute_query: { connection: 'postgres', query: 'select 1' },
      explain_query: { connection: 'postgres', query: 'select 1' }
    }
  assert.deepEqual(
    tools.map((x: any) => x.name),
    Object.keys(good)
  )
  const wrong: Record<string, unknown[]> = {
    string: [1, true, null, {}, []],
    integer: ['1', 1.5, true, null, 0, 1e9],
    boolean: ['true', 1, null]
  }
  for (const { name, description, inputSchema: s } of tools) {
    assert.ok(description.length > 20 && s.additionalProperties === false)
    await a.tool(name, good[name])
    for (const k of s.required ?? []) {
      const { [k]: _, ...rest } = good[name]!
      await assert.rejects(a.tool(name, rest), new RegExp(`${k} is missing`))
    }
    for (const [k, p] of Object.entries<any>(s.properties)) {
      assert.ok(p.description || p.enum, `${name}.${k}`)
      for (const v of [...wrong[p.type]!, ...(p.enum ? ['x'] : [])])
        await assert.rejects(
          a.tool(name, { ...good[name], [k]: v }),
          new RegExp(`${k} (has to be|is missing)`),
          `${name}.${k} = ${JSON.stringify(v)}`
        )
    }
    await assert.rejects(a.tool(name, { ...good[name], more: 1 }), /There is no argument more/)
    await assert.rejects(a.tool(name, { ...good[name], toString: 'x' }), /There is no argument toString/)
    for (const x of [[], 'x', 1]) await assert.rejects(a.tool(name, x as object), /have to be an object/)
  }
})
test('what nobody opened stays closed, whatever it is asked by, and no password is ever told', async () => {
  await h.m['agents.set']({ ids: ['mysql'], on: false })
  for (const connection of ['mysql', 'MYSQL', '', '%', '__proto__', '../mysql'])
    await assert.rejects(a.tool('execute_query', { connection, query: 'select 1' }), /No connection called/)
  await h.m['agents.set']({ ids: ['mysql'], on: true })
  assert.deepEqual((await a.tool('execute_query', { connection: 'mysql', query: 'select 1' })).rows, [[1]])
  await h.m['ds.save']({
    source: { id: 'wrong', name: 'wrong', ...KINDS['postgres']!.source, user: 'nobody_x' } as DataSource,
    secrets: { password: `${PW}!` }
  })
  await h.m['agents.set']({ ids: ['wrong'], on: true })
  await assert.rejects(a.tool('execute_query', { connection: 'wrong', query: 'select 1' }), /password|authentication/i)
  assert.ok(heard.length > 100)
  assert.ok(!heard.join('').includes(PW))
})
