import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { socketPath } from '../../src/worker/mcp/link.ts'
import { agent as agentOf } from '../agent.ts'
import { type Harness, start } from '../host.ts'
import { PW, at } from './env.ts'

let h: Harness, dir: string
const agents: ReturnType<typeof agentOf>[] = [],
  ids: Record<string, string> = {},
  agent = (cwd: string) => {
    const a = agentOf(cwd)
    agents.push(a)
    return a
  }
before(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'odbt-agent-')))
  const shop = { key: 'local:p1', name: 'shop' },
    blog = { key: 'local:p2', name: 'blog' }
  h = await start({ workspaces: [{ id: 'w1', path: dir, name: 'shop', local: true, focused: true, project: shop }] })
  const pg = { kind: 'postgres' as const, ...at('postgres', 5432), user: 'postgres', database: 'postgres' }
  for (const [name, s] of Object.entries({
    shop: { ...pg, projects: [shop] },
    blog: { ...pg, projects: [blog] },
    all: { ...pg },
    closed: { ...pg },
    mongo: { kind: 'mongodb' as const, ...at('mongo', 27017), user: 'root', database: 'odbt' },
    redis: { kind: 'redis' as const, ...at('redis', 6379) },
    click: { kind: 'clickhouse' as const, ...at('clickhouse', 8123), user: 'default' },
    mssql: { kind: 'sqlserver' as const, ...at('mssql', 1433), user: 'sa', database: 'master', ssl: { mode: 'require' as const } },
    mysql: { kind: 'mysql' as const, ...at('mysql', 3306), user: 'root' },
    maria: { kind: 'mariadb' as const, ...at('mariadb', 3306), user: 'root' },
    roach: { kind: 'cockroachdb' as const, ...at('cockroach', 26257), user: 'root', database: 'defaultdb' }
  })) {
    ids[name] = crypto.randomUUID()
    await h.m['ds.save']({ source: { id: ids[name], name, ...s }, secrets: { password: PW } })
  }
  await h.service.agents.start()
})
after(async () => {
  for (const a of agents) a.p.kill()
  await h.service.stop()
  await rm(dir, { recursive: true, force: true })
})

test('nothing is open to agents until somebody opens it, and only in its project', async () => {
  const a = agent(dir),
    r = (await a.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })).result
  assert.equal(r.protocolVersion, '2025-06-18')
  a.say({ method: 'notifications/initialized' })
  assert.deepEqual(
    (await a.ask('tools/list')).result.tools.map((x: any) => [x.name, x.annotations.readOnlyHint]),
    ['list_connections', 'search_objects', 'execute_query', 'explain_query'].map((x) => [x, true])
  )
  assert.equal((await a.ask('resources/list')).error.code, -32601)
  assert.deepEqual((await a.tool('list_connections')).connections, [])
  await assert.rejects(a.tool('execute_query', { connection: 'shop', query: 'select 1' }), /No connection called shop is open/)

  await h.m['agents.set']({ ids: [ids['shop']!, ids['blog']!, ids['all']!, ids['mongo']!, ids['redis']!], on: true })
  const names = async (x: ReturnType<typeof agent>) => (await x.tool('list_connections')).connections.map((c: any) => c.name)
  assert.deepEqual(await names(a), ['shop', 'all', 'mongo', 'redis'])
  await assert.rejects(a.tool('execute_query', { connection: 'blog', query: 'select 1' }), /No connection called blog/)
  // In no project Orca knows, there is nothing to go by.
  assert.deepEqual(await names(agent(tmpdir())), ['shop', 'blog', 'all', 'mongo', 'redis'])
  assert.ok(!JSON.stringify(await a.tool('list_connections')).includes(PW))
  if (process.platform !== 'win32')
    assert.deepEqual([(await stat(socketPath())).mode & 0o777, (await stat(join(socketPath(), '..'))).mode & 0o777], [0o600, 0o700])
})
test('an agent finds its way and reads', async () => {
  const a = agent(dir),
    run = (query: string, o: object = {}) => a.tool('execute_query', { connection: 'shop', query, ...o })
  const job = await h.m['exec.start']({
    ds: ids['shop']!,
    session: 's',
    maxRows: 1,
    statements: [
      { text: 'drop schema if exists odbt_agents cascade' },
      { text: 'create schema odbt_agents' },
      { text: 'create table odbt_agents.item (id int primary key, name text not null, note text)' },
      { text: 'create index item_name on odbt_agents.item (name)' },
      { text: "insert into odbt_agents.item select i, 'n' || i, repeat('x', 3000) from generate_series(1, 300) i" },
      {
        text: "create function odbt_agents.sly() returns int language sql volatile as 'insert into odbt_agents.item values (999, ''sly''); select 1'"
      }
    ]
  })
  const done = await h.wait(job)
  assert.deepEqual(done.statements.map((x) => x.error).filter(Boolean), [])
  try {
    const find = (o: object) => a.tool('search_objects', { connection: 'shop', schema: 'odbt_agents', ...o })
    assert.deepEqual((await find({ kind: 'table', name: 'IT%' })).found, [{ schema: 'odbt_agents', name: 'item' }])
    const [full] = (await find({ kind: 'table', structure: true })).found
    assert.deepEqual([full.columns.map((c: any) => c.name), full.primary_key], [['id', 'name', 'note'], ['id']])
    assert.deepEqual(
      (await find({ kind: 'column', name: 'n%' })).found.map((x: any) => [x.table, x.name, x.type, x.nullable]),
      [
        ['item', 'name', 'text', false],
        ['item', 'note', 'text', true]
      ]
    )
    assert.deepEqual((await find({ kind: 'index', table: 'item' })).found, [
      { schema: 'odbt_agents', table: 'item', name: 'item_name', columns: ['name'], unique: false }
    ])
    const one = await find({ kind: 'column', max_results: 1 })
    assert.deepEqual([one.found.length, one.truncated], [1, true])
    await assert.rejects(find({ kind: 'table', structure: 'yes' }), /structure has to be true or false/)
    assert.equal((await a.tool('search_objects', { connection: 'shop', kind: 'schema', name: 'odbt\\_agents' })).found.length, 1)

    assert.deepEqual(await run('select id, name from item order by id', { schema: 'odbt_agents', max_rows: 2 }), {
      columns: ['id', 'name'],
      rows: [
        [1, 'n1'],
        [2, 'n2']
      ],
      truncated: true
    })
    // The default schema of one query is not that of the next.
    await assert.rejects(run('select 1 from item'), /item/)
    assert.match((await run('select note from odbt_agents.item where id = 1')).rows[0][0], /^x{2000}… \(3000 characters\)$/)
    assert.equal((await run('select 1 as a; select 2 as b')).results.length, 2)
    assert.ok((await a.tool('explain_query', { connection: 'shop', query: 'select * from odbt_agents.item' })).plan.length)

    // However wide a row is, the answer stays within bounds.
    const wide = await run(
      `select ${Array.from({ length: 200 }, (_, i) => `repeat('y', 1900) as c${i}`).join(', ')} from generate_series(1, 3)`
    )
    assert.ok(wide.truncated && wide.rows.length > 0 && JSON.stringify(wide).length < 110_000)
    // Eight connections, and no more.
    const many = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => run('select 1 from pg_sleep(1)', { schema: `s${i}` })))
    assert.equal(many.filter((x) => x.status === 'fulfilled').length, 8)
    assert.match(String((many.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason), /8 connections already/)

    // One that is refused keeps all of them from running.
    await assert.rejects(run('select 1; delete from odbt_agents.item'), /Refused/)
    // What the text does not show, the database refuses.
    await assert.rejects(run('select odbt_agents.sly()'), /read-only/)
    assert.deepEqual((await run('select count(*)::int from odbt_agents.item')).rows, [[300]])
    await assert.rejects(run('select 1', { max_rows: 0 }), /max_rows has to be from 1 to 1000/)
    await assert.rejects(run('select 1', { rows: 1 }), /There is no argument rows/)
  } finally {
    await h.wait(
      await h.m['exec.start']({ ds: ids['shop']!, session: 's', maxRows: 1, statements: [{ text: 'drop schema odbt_agents cascade' }] })
    )
  }
  const said = (await h.m['history.list']()).filter((x) => x.agent)
  assert.ok(said.some((x) => x.sql === 'select 2 as b' && x.dsName === 'shop' && x.ok))
})
test('other kinds of databases', async () => {
  const a = agent(dir)
  // A new server has nothing but its own.
  await h.wait(
    await h.m['exec.start']({ ds: ids['mongo']!, session: 's', maxRows: 1, statements: [{ text: 'db.odbt_seen.insertOne({ a: 1 })' }] })
  )
  assert.equal((await a.tool('execute_query', { connection: 'redis', query: 'DBSIZE' })).rows.length, 1)
  await assert.rejects(a.tool('execute_query', { connection: 'redis', query: 'FLUSHALL' }), /Refused/)
  assert.ok(Array.isArray((await a.tool('execute_query', { connection: 'mongo', query: 'db.nothing_here.find({})' })).rows))
  await assert.rejects(a.tool('execute_query', { connection: 'mongo', query: 'db.nothing_here.insertOne({})' }), /Refused/)
  assert.ok((await a.tool('search_objects', { connection: 'mongo', kind: 'schema' })).found.length > 0)
  // Those the person left out of the list are not for agents either.
  await h.m['ds.assign']({ id: ids['mongo']!, databases: ['odbt'] })
  for (const x of ['search_objects', 'execute_query'])
    await assert.rejects(
      a.tool(x, { connection: 'mongo', schema: 'admin', ...(x[0] === 's' ? { kind: 'table' } : { query: 'db.a.find({})' }) }),
      /admin is not among the databases/
    )
})
test('what only reads is not refused, and nothing is left for the next one', async () => {
  const a = agent(dir),
    run = async (connection: string, query: string, schema?: string) =>
      (await a.tool('execute_query', { connection, query, ...(schema ? { schema } : {}) })).rows
  await h.m['agents.set']({ ids: ['click', 'mssql', 'mysql', 'maria', 'roach'].map((x) => ids[x]!), on: true })
  assert.deepEqual(await run('click', 'select x from numbers(1) array join range(3) as x'), [[0], [1], [2]])
  assert.deepEqual(await run('click', "select x from numbers(1) left array join splitByChar(',', 'a,b') as x"), [['a'], ['b']])
  assert.deepEqual(
    await run(
      'click',
      "select extract(year from toDate('2024-02-01')), trim(both 'x' from lower('XaX')), substring('abc' from length('ab'))"
    ),
    [[2024, 'a', 'bc']]
  )
  await assert.rejects(run('click', "select * from merge('system', '^users$')"), /Refused/)
  assert.deepEqual(await run('mssql', "with x as (select 1 as a) select a as [open], 'begin tran' as t from x;"), [[1, 'begin tran']])
  for (const x of ["setuser 'guest'", 'begin tran', "print 'x'"])
    await assert.rejects(run('mssql', `select 1 as a ${x}`), /only a single SELECT|not known to only read/)
  assert.deepEqual(await run('mssql', 'select user_name()'), [['dbo']])
  // It reads in a transaction of its own, which has to be over when the answer is there.
  const [[spid]] = (await run('mssql', 'select @@spid')) as [[number]],
    job = await h.wait(
      await h.m['exec.start']({
        ds: ids['mssql']!,
        session: 'w',
        maxRows: 9,
        statements: [{ text: `select open_transaction_count from sys.dm_exec_sessions where session_id = ${spid}` }]
      })
    )
  assert.deepEqual((await h.m['result.page']({ id: job.statements[0]!.result!.id, offset: 0, limit: 9 })).rows, [[0]])
  const ask = async (text: string) => {
    const { statements } = await h.wait(await h.m['exec.start']({ ds: ids['mssql']!, session: 'w', maxRows: 9, statements: [{ text }] }))
    return (await h.m['result.page']({ id: statements[0]!.result!.id, offset: 0, limit: 1 })).rows[0] as [number, string] | undefined
  }
  // Nor does one that was stopped keep its locks, and who waited for its connection gets another.
  const { agents } = h.service
  let its: [number, string] | undefined
  try {
    // Each request keeps the time that is set when it begins.
    agents.timeoutMs = 2000
    let over = false
    const slow = run('mssql', "select count_big(*), 'odbt_slow' from sys.all_columns a, sys.all_columns b, sys.all_columns c")
      .then(
        () => 'an answer',
        (e: Error) => e.message
      )
      .finally(() => (over = true))
    // Which one it is, as other suites work on the same server.
    while (!its && !over)
      its = await ask(
        "select s.session_id, convert(varchar(30), s.login_time, 126) from sys.dm_exec_sessions s join sys.dm_exec_requests r on r.session_id = s.session_id cross apply sys.dm_exec_sql_text(r.sql_handle) t where s.open_transaction_count > 0 and t.text like '%odbt_' + 'slow%'"
      )
    agents.timeoutMs = 30_000
    const waits = run('mssql', 'select 5').then(
        (x) => x,
        (e: Error) => e.message
      ),
      queued = () => [...(agents as any).pool.values()].some((x: any) => x.held?.busy === 2)
    while (!queued() && !over) await new Promise((ok) => setTimeout(ok, 5))
    assert.ok(its && !over, 'the second one waits for the first')
    assert.match(await slow, /Stopped after 2 seconds/)
    assert.deepEqual(await waits, [[5]])
  } finally {
    agents.timeoutMs = 30_000
  }
  const after = async () =>
    (await ask(
      `select count(*) from sys.dm_exec_sessions where open_transaction_count > 0 and session_id = ${its![0]} and convert(varchar(30), login_time, 126) = '${its![1]}'`
    ))![0]
  for (let i = 0; i < 60 && (await after()) !== 0; i++) await new Promise((ok) => setTimeout(ok, 100))
  assert.equal(await after(), 0)
  await assert.rejects(run('click', "select name, 1. from merge('system','^users$')"), /Refused/)
  assert.deepEqual(await run('click', 'select 1., number from numbers(1)'), [[1, 0]])
  await assert.rejects(run('maria', 'select * from .user', 'mysql'), /Refused/)
  for (const x of ['system.public.users', '[4 as t]', '[0x4 t]', 'crdb_internal.scan(crdb_internal.table_span(4))'])
    await assert.rejects(run('roach', `select * from ${x}`), /Refused/)
  await assert.rejects(a.tool('execute_query', { connection: 'roach', query: 'select * from users', database: 'system' }), /Refused/)
  assert.deepEqual(await run('roach', 'select (array[4, 5])[1] as x'), [[4]])
  await assert.rejects(run('mysql', 'select last_insert_id(77)'), /Refused/)
  await assert.rejects(run('mysql', 'select @`v v` := 5'), /cannot change variables/)
  await assert.rejects(run('mysql', 'select * from password_history', 'mysql'), /Refused/)
  assert.deepEqual(await run('mysql', "select ':=', @`v v`"), [[':=', null]])
  await h.m['agents.set']({ ids: ['click', 'mssql', 'mysql', 'maria', 'roach'].map((x) => ids[x]!), on: false })
})
test('a long query ends, by its time, by the agent, or when the connection is closed to agents', async () => {
  const a = agent(dir),
    slow = { connection: 'all', query: 'select pg_sleep(20)' },
    took = async (f: () => Promise<unknown>) => {
      const t0 = Date.now()
      await f()
      return Date.now() - t0
    }
  await a.tool('execute_query', { connection: 'all', query: 'select 1' })
  h.service.agents.timeoutMs = 500
  assert.ok((await took(() => assert.rejects(a.tool('execute_query', slow), /Stopped after 0.5 seconds/))) < 3000)
  h.service.agents.timeoutMs = 30_000
  assert.ok(
    (await took(async () => {
      void a.ask('tools/call', { name: 'execute_query', arguments: slow })
      await new Promise((ok) => setTimeout(ok, 300))
      a.say({ method: 'notifications/cancelled', params: { requestId: a.last() } })
      // On the same connection, so it had to end first.
      assert.deepEqual((await a.tool('execute_query', { connection: 'all', query: 'select 1 as a' })).rows, [[1]])
    })) < 5000
  )
  const going = a.tool('execute_query', slow)
  await new Promise((ok) => setTimeout(ok, 300))
  assert.ok(
    (await took(async () => {
      await Promise.all([assert.rejects(going), h.m['agents.set']({ ids: [ids['all']!], on: false })])
    })) < 6000
  )
  await assert.rejects(a.tool('execute_query', { connection: 'all', query: 'select 1' }), /No connection called all/)
  // Removed, it is not there for a new one either.
  await h.m['ds.delete']({ id: ids['redis']! })
  assert.ok(!(await h.m['agents.get']()).on.includes(ids['redis']!))
})
test('what is closed to agents ends on the server too, and one that does not answer keeps nobody out', async () => {
  const a = agent(dir),
    watch = async () => {
      const job = await h.m['exec.start']({
        ds: ids['closed']!,
        session: 'w',
        maxRows: 9,
        statements: [{ text: "select count(*)::int from pg_stat_activity where query like 'select pg_sleep(21)%' and state = 'active'" }]
      })
      const { statements } = await h.wait(job)
      return (await h.m['result.page']({ id: statements[0]!.result!.id, offset: 0, limit: 1 })).rows[0]![0]
    }
  await h.m['agents.set']({ ids: [ids['all']!], on: true })
  const going = a.tool('execute_query', { connection: 'all', query: 'select pg_sleep(21)' }).catch((e) => e)
  for (let i = 0; i < 40 && (await watch()) !== 1; i++) await new Promise((ok) => setTimeout(ok, 50))
  assert.equal(await watch(), 1)
  await h.m['agents.set']({ ids: [ids['all']!], on: false })
  assert.ok((await going) instanceof Error)
  for (let i = 0; i < 40 && (await watch()) !== 0; i++) await new Promise((ok) => setTimeout(ok, 50))
  assert.equal(await watch(), 0)

  const mute = createServer(() => {})
  await new Promise<void>((ok) => mute.listen(0, '127.0.0.1', ok))
  const id = crypto.randomUUID()
  await h.m['ds.save']({
    source: { id, name: 'mute', kind: 'postgres', host: '127.0.0.1', port: (mute.address() as { port: number }).port, user: 'x' },
    secrets: { password: 'x' }
  })
  await h.m['agents.set']({ ids: [id], on: true })
  h.service.agents.timeoutMs = 400
  const all = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) => a.tool('execute_query', { connection: 'mute', query: 'select 1', schema: `s${i}` }))
  )
  h.service.agents.timeoutMs = 30_000
  assert.ok(all.every((x) => x.status === 'rejected' && /Stopped after/.test(String(x.reason))))
  assert.deepEqual((await a.tool('execute_query', { connection: 'shop', query: 'select 7 as n', schema: 'public' })).rows, [[7]])
  await h.m['ds.delete']({ id })
  mute.close()
})
test('an agent goes on when the plugin starts again, and hears when it does not run', async () => {
  const a = agent(dir)
  await a.ask('ping')
  await h.service.agents.stop()
  const next = await start()
  await next.service.agents.start()
  assert.deepEqual((await a.ask('ping')).result, {})
  await next.service.stop()
  const { error } = await a.ask('ping')
  assert.match(error.message, /not running/)
})
