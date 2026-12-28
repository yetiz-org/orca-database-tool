import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, test } from 'node:test'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import type { DataSource, DbKind } from '../../src/shared/types.ts'
import { PW, at, connect, ok } from './env.ts'
import { postgres } from '../../src/worker/drivers/postgres.ts'
import { jar } from './jars.ts'
import { soon as within, way } from './way.ts'

const driver = await jar(
  'com/microsoft/sqlserver/mssql-jdbc/12.8.1.jre11/mssql-jdbc-12.8.1.jre11.jar',
  '1f641274a8cc1ff71d05eb6d5c9f8e8a6d217c54'
)

const to = at('postgres', 5432),
  pg: Partial<DataSource> & { kind: DbKind } = { kind: 'postgres', user: 'postgres', ...to },
  nap = (ms: number) => new Promise((ok) => setTimeout(ok, ms)),
  soon = async <T>(p: Promise<T>, ms: number): Promise<T> => {
    const t0 = Date.now(),
      r = await p
    assert.ok(Date.now() - t0 < ms, `took ${Date.now() - t0} ms`)
    return r
  }
describe('a stop ends what it is for, and nothing else', { concurrency: true }, () => {
  test('a commit or an edit that waits for its turn', async () => {
    const h = await connect(pg),
      other = await connect(pg),
      s = { ds: h.ds, session: 's' },
      ref = { schema: 'public', name: 'stop_a', kind: 'table' as const }
    try {
      ok(await h.run('drop table if exists stop_a; create table stop_a(a int primary key)'))
      await h.m['tx.mode']({ ...s, mode: 'manual' })
      ok(await h.run('insert into stop_a values (1)'))
      const before = await h.m['exec.start']({ ...s, maxRows: 9, statements: [{ text: 'select pg_sleep(2)' }] })
      await nap(200)
      const waits = (
        [
          h.m['tx.finish']({ ...s, how: 'commit', run: 'c' }),
          h.m['data.changes']({ ...s, ref, changes: [{ type: 'insert', values: { a: 2 } }], run: 'e' })
        ] as Promise<unknown>[]
      ).map((x) => assert.rejects(soon(x, 1000), /^(Db)?Error: Cancelled$/))
      await nap(100)
      for (const run of ['c', 'e']) assert.equal(await h.m['data.stop']({ run }), true)
      await Promise.all(waits)
      // What ran before them goes on, and so does the transaction, with nothing committed.
      assert.equal((await h.wait(before)).statements[0]!.error, undefined)
      assert.equal((await h.m['session.state'](s)).inTx, true)
      assert.deepEqual(await h.rows('select a from stop_a'), [[1]])
      assert.deepEqual(await other.rows('select a from stop_a'), [])
      await h.m['tx.finish']({ ...s, how: 'rollback' })
      await h.m['tx.mode']({ ...s, mode: 'auto' })
      // One that waits for the lock of another is stopped by the server, and the connection stays.
      ok(await other.run('begin; insert into stop_a values (3)'))
      const held = assert.rejects(
        h.m['data.changes']({ ds: h.ds, ref, changes: [{ type: 'insert', values: { a: 3 } }], run: 'l' }),
        /canceling statement[^]*Nothing was saved\./
      )
      await nap(500)
      await h.m['data.stop']({ run: 'l' })
      await soon(held, 2000)
      ok(await other.run('rollback; drop table stop_a'))
    } finally {
      await h.service.stop()
      await other.service.stop()
    }
  })
  test('an edit within a transaction, whenever that is, and what was done before it stays', async () => {
    const h = await connect(pg),
      s = { ds: h.ds, session: 's' },
      ref = { schema: 'public', name: 'stop_t', kind: 'table' as const }
    let stopped = 0
    try {
      ok(await h.run('drop table if exists stop_t; create table stop_t(a int primary key, b text)'))
      await h.m['tx.mode']({ ...s, mode: 'manual' })
      for (let i = 0; i < 150; i++) {
        ok(await h.run(`insert into stop_t values (${2 * i}, 'before')`))
        const run = `e${i}`,
          edit = h.m['data.changes']({ ...s, ref, changes: [{ type: 'insert', values: { a: 2 * i + 1, b: 'edit' } }], run }).then(
            () => true,
            (e: Error) => {
              assert.match(e.message, /cancel/i)
              stopped++
              return false
            }
          )
        await nap((i % 30) / 2)
        await h.m['data.stop']({ run }).catch(() => {})
        const there = await edit
        // The word to stop may come a moment after it is done.
        await nap(5)
        assert.deepEqual(
          await h.rows(`select a, b from stop_t where a in (${2 * i}, ${2 * i + 1}) order by a`),
          [[2 * i, 'before'], ...(there ? [[2 * i + 1, 'edit']] : [])],
          `round ${i}`
        )
      }
      assert.ok(stopped, 'some were')
      await h.m['tx.finish']({ ...s, how: 'commit' })
      assert.deepEqual(await h.rows("select count(*)::int from stop_t where b = 'before'"), [[150]])
      ok(await h.run('drop table stop_t'))
      await h.m['tx.finish']({ ...s, how: 'commit' })
    } finally {
      await h.service.stop()
    }
  })
  test('an import, while it connects, between two pieces and before it is committed', async () => {
    const line = await way(to.host, to.port),
      h = await connect({ ...pg, host: '127.0.0.1', port: line.port }),
      eye = await connect(pg),
      ref = { schema: 'public', name: 'stop_b', kind: 'table' as const },
      open = (run: string) => h.m['import.open']({ ds: h.ds, ref, columns: ['a'], run }),
      stop = (run: string) => soon(h.m['data.stop']({ run }), 1000)
    try {
      ok(await eye.run('drop table if exists stop_b; create table stop_b(a int)'))
      line.cut(1, 'silence')
      const connecting = assert.rejects(open('1'), /Cancelled/)
      await nap(300)
      await stop('1')
      await soon(connecting, 1000)
      line.mend()
      const { id } = await open('2')
      assert.equal(await h.m['import.rows']({ id, rows: [['1']] }), 1)
      await stop('2')
      await assert.rejects(h.m['import.rows']({ id, rows: [['2']] }), /Cancelled\nNothing was saved\./)
      await assert.rejects(h.m['import.rows']({ id, rows: [['3']] }), /has ended/)
      const last = await open('3')
      await h.m['import.rows']({ id: last.id, rows: [['4']] })
      await stop('3')
      await assert.rejects(h.m['import.close']({ id: last.id, commit: true }), /Cancelled\nNothing was saved\./)
      assert.deepEqual(await eye.rows('select a from stop_b'), [])
      // Nothing is kept: neither a connection nor a way to stop what is over.
      for (let n = 0; n < 60 && line.open; n++) await nap(50)
      assert.equal(line.open, 0)
      assert.equal((h.service as any).stops.size, 0)
      ok(await eye.run('drop table stop_b'))
    } finally {
      await h.service.stop()
      await eye.service.stop()
      line.close()
    }
  })
  test('opening a connection ends, wherever the server falls silent, and at once when it is stopped', async () => {
    const kinds: [DbKind, string, number, Partial<DataSource>, string][] = [
        ['postgres', 'postgres', 5432, { user: 'postgres' }, PW],
        ['mysql', 'mysql', 3306, { user: 'root', ssl: { mode: 'disable' }, options: { allowPublicKeyRetrieval: 'true' } }, PW],
        ['sqlserver', 'mssql', 1433, { user: 'sa' }, PW],
        ['oracle', 'oracle', 1521, { user: 'system', database: 'FREEPDB1' }, PW],
        ['cassandra', 'cassandra', 9042, {}, ''],
        ['mongodb', 'mongo', 27017, { user: 'root', options: { directConnection: 'true' } }, PW],
        ['redis', 'redis', 6379, {}, PW],
        ['clickhouse', 'clickhouse', 8123, { user: 'default' }, PW]
      ],
      seen: Record<string, number> = {}
    await Promise.all(
      kinds.flatMap(([kind, name, port, source, password]) =>
        [1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) =>
          [false, true].map(async (stops) => {
            const x = at(name, port),
              line = await way(x.host, x.port),
              h = await connect({ kind, ...source, host: '127.0.0.1', port: line.port }, password),
              what = `${kind}, answer ${n}${stops ? ', stopped' : ''}`
            const all = async () => {
              line.cut(n, 'silence')
              const file = await h.m['file.put']({ data: Buffer.from('select 1;').toString('base64') }),
                t0 = Date.now(),
                job = await h.m['script.start']({ ds: h.ds, file }),
                stop = () => h.m['job.cancel']({ id: job })
              let over = false
              const end = h.wait(job).finally(() => (over = true))
              while (!line.silent && !over) await nap(10)
              if (!stops) {
                while (!over && Date.now() - t0 < 33_000) await nap(50)
                // Only in the middle of its work may it still wait, as nobody knows whether a server is just busy.
                assert.ok(over || (h.service as any).jobs.get(job).state.progress, `${what}: still opening`)
              }
              // Past the opening it takes the second stop.
              if (!over && !(await stop())) assert.equal(await stop(), true, what)
              if (stops) assert.ok(Date.now() - t0 < 20_000, what)
              const s = await end
              if (/did not answer in time/.test(s.error ?? '')) seen[kind] = (seen[kind] ?? 0) + 1
              // By itself, and not because the way is closed below.
              for (let k = 0; k < 60 && line.open; k++) await nap(50)
              assert.equal(line.open, 0, `${what}: a connection is left`)
            }
            try {
              await within(all(), what, 60_000)
            } finally {
              line.mend(true)
              await h.service.stop()
              line.close()
            }
          })
        )
      )
    )
    if (process.env['TRACE']) console.log(seen)
    // The library of Oracle throws outside of everything when a connection that was left open is swept up.
    setFlagsFromString('--expose_gc')
    const gc = runInNewContext('gc') as () => void
    for (let i = 0; i < 5; i++) {
      gc()
      await nap(100)
    }
    for (const [kind] of kinds) assert.ok(seen[kind], `${kind}: never in time`)
  })
  test('startup SQL runs once, for as long as it takes, and stopping it leaves nothing for the next', async () => {
    const x = at('mysql', 3306),
      line = await way(x.host, x.port),
      eye = await connect({ kind: 'mysql', user: 'root', ssl: { mode: 'prefer' }, ...x }),
      open = (startup: string) =>
        connect({ kind: 'mysql', user: 'root', ssl: { mode: 'prefer' }, session: { startup }, host: '127.0.0.1', port: line.port }),
      ran = async () => Number((await eye.rows('select count(*) from stop_s.t'))[0]![0]),
      ask = async (h: Awaited<ReturnType<typeof open>>, stop?: Promise<unknown>) => {
        const job = await h.m['exec.start']({ ds: h.ds, session: 's', maxRows: 9, statements: [{ text: 'select 1' }] })
        void stop?.then(() => h.m['job.cancel']({ id: job }))
        const s = await h.wait(job)
        return s.error ?? s.statements[0]?.error
      }
    try {
      ok(await eye.run('drop database if exists stop_s; create database stop_s; create table stop_s.t(a int)'))
      // Its second statement loses the line, which could be taken for a server that wants no TLS.
      let most = 0
      for (let n = 1; ; n++) {
        const h = await open('insert into stop_s.t values (1); set @x = 1; set @y = 2'),
          was = await ran()
        line.cut(n, 'reset')
        const e = await ask(h),
          times = (await ran()) - was
        most = Math.max(most, e === undefined ? 0 : times)
        assert.ok(times <= 1, `answer ${n}: ran ${times} times`)
        const all = line.waits
        line.mend()
        await h.service.stop()
        if (all) break
        assert.ok(n < 40)
      }
      assert.equal(most, 1, 'it broke after the first statement, too')
      // Nor is an error of it taken for one of TLS, whatever it says.
      const odd = await open("insert into stop_s.t values (1); signal sqlstate '45000' set message_text = 'socket hang up'"),
        so = await ran()
      assert.match((await ask(odd)) ?? '', /^Startup SQL: socket hang up/)
      assert.equal((await ran()) - so, 1)
      await odd.service.stop()
      // One that takes longer than signing in may.
      const slow = await open('do sleep(31)')
      const long = ask(slow)
      // Somebody else has what it waits for.
      ok(await eye.run("do get_lock('stop_s', 0)"))
      const h = await open("set @x = 1; do get_lock('stop_s', 3600)"),
        asked = nap(1500)
      assert.equal(await within(ask(h, asked), 'stopped', 4000), 'Cancelled')
      for (let k = 0; k < 40 && line.open > 2; k++) await nap(50)
      assert.equal(line.open, 2, 'only that of the slow one is left')
      // The same session opens another, and that one gets it.
      ok(await eye.run("do release_lock('stop_s')"))
      assert.equal(await ask(h), undefined)
      assert.equal(await long, undefined)
      await h.service.stop()
      await slow.service.stop()
      ok(await eye.run('drop database stop_s'))
    } finally {
      line.mend(true)
      await eye.service.stop()
      line.close()
    }
  })
  test('one that is stopped before anything was opened opens nothing', async () => {
    const line = await way(to.host, to.port),
      h = await connect({ ...pg, host: '127.0.0.1', port: line.port }),
      service = h.service as any,
      usual = service.secretsOf,
      asked = Promise.withResolvers<void>(),
      told = Promise.withResolvers<void>()
    try {
      service.secretsOf = async (...a: unknown[]) => {
        asked.resolve()
        await told.promise
        return usual.apply(service, a)
      }
      const job = await h.m['script.start']({ ds: h.ds, file: await h.m['file.put']({ data: 'c2VsZWN0IDE7' }) })
      const ref = { schema: 'public', name: 'nothing', kind: 'table' as const },
        open = assert.rejects(h.m['import.open']({ ds: h.ds, ref, columns: ['a'], run: 'n' }), /Cancelled/)
      await asked.promise
      const over = h.m['job.cancel']({ id: job })
      await h.m['data.stop']({ run: 'n' })
      told.resolve()
      await over
      await open
      assert.equal((await h.wait(job)).error, 'Cancelled')
      await nap(300)
      assert.equal(line.came, 0)
    } finally {
      await h.service.stop()
      line.close()
    }
  })
  test('nothing opens after the plugin was told to stop, and what is being opened goes', async () => {
    const line = await way(to.host, to.port),
      eye = await connect(pg),
      h = await connect({ ...pg, host: '127.0.0.1', port: line.port, session: { startup: 'select pg_advisory_lock(7707)' } }),
      { ds } = h,
      source = {
        ...pg,
        id: ds,
        name: 'x',
        host: '127.0.0.1',
        port: line.port,
        session: { startup: 'select pg_advisory_lock(7707)' }
      } as DataSource,
      waiting = async () =>
        Number((await eye.rows("select count(*) from pg_locks where locktype = 'advisory' and objid = 7707 and not granted"))[0]![0])
    try {
      ok(await eye.run('select pg_advisory_lock(7707)'))
      // Each of them waits for a lock that nobody gives back.
      const job = await h.m['script.start']({ ds, file: await h.m['file.put']({ data: 'c2VsZWN0IDE7' }) }),
        ref = { schema: 'public', name: 'nothing', kind: 'table' as const },
        ends = [
          h.wait(job).then((s) => s.error),
          ...[
            h.m['tree.schemas']({ ds }),
            h.m['import.open']({ ds, ref, columns: ['a'], run: 'o' }),
            h.m['ds.test']({ source, secrets: { password: PW } })
          ].map((x: Promise<unknown>) =>
            x.then(
              () => undefined,
              (e: Error) => e.message
            )
          )
        ]
      for (let k = 0; k < 200 && (await waiting()) < 4; k++) await nap(50)
      assert.equal(await waiting(), 4)
      await h.service.stop()
      for (const e of await within(Promise.all(ends), 'what was asked before', 10_000)) assert.ok(e)
      for (let k = 0; k < 60 && line.open; k++) await nap(50)
      assert.deepEqual([line.open, await waiting()], [0, 0])
      const { came } = line
      await assert.rejects(h.m['tree.schemas']({ ds }), /was closed/)
      const late = await h.wait(await h.m['exec.start']({ ds, session: 's', maxRows: 9, statements: [{ text: 'select 1' }] }))
      assert.match(late.error ?? late.statements[0]?.error ?? '', /was closed/)
      assert.equal(line.came, came)
    } finally {
      await h.service.stop()
      line.mend(true)
      await eye.service.stop()
      line.close()
    }
  })
  test('nor does what tells the server to stop stay, when that falls silent, too', async () => {
    const x = at('mysql', 3306),
      line = await way(x.host, x.port),
      eye = await connect({ kind: 'mysql', user: 'root', ...x })
    let silent = 0
    try {
      for (let n = 1; n < 7; n++) {
        // Whoever waits for it is of this round; given back, it ends what the server still has of that.
        const lock = `stop_${randomUUID()}`,
          held = async (f: string) => Number((await eye.rows(`select ${f}('${lock}'${f === 'get_lock' ? ', 0' : ''})`))[0]![0]),
          waiting = async () =>
            Number(
              (await eye.rows(`select count(*) from information_schema.processlist where info = 'do get_lock(''${lock}'', 3600)'`))[0]![0]
            )
        assert.equal(await held('get_lock'), 1)
        const h = await connect({
          kind: 'mysql',
          user: 'root',
          host: '127.0.0.1',
          port: line.port,
          options: { allowPublicKeyRetrieval: 'true' },
          session: { startup: `do get_lock('${lock}', 3600)` }
        })
        try {
          const job = await h.m['script.start']({ ds: h.ds, file: await h.m['file.put']({ data: 'c2VsZWN0IDE7' }) })
          for (let k = 0; k < 100 && !(await waiting()); k++) await nap(50)
          assert.equal(await waiting(), 1)
          line.cut(n, 'silence')
          await h.m['job.cancel']({ id: job })
          assert.equal((await within(h.wait(job), 'the job', 5000)).error, 'Cancelled')
          for (let k = 0; k < 60 && line.open; k++) await nap(50)
          if (line.silent) silent++
          assert.equal(line.open, 0, `silent at answer ${n}`)
        } finally {
          line.mend(true)
          await h.service.stop()
          assert.equal(await held('release_lock'), 1)
        }
      }
      assert.ok(silent > 1, `${silent} times`)
    } finally {
      await eye.service.stop()
      line.close()
    }
  })
  test('an import that would empty the table first, stopped before it does', async () => {
    const h = await connect({ kind: 'cassandra', ...at('cassandra', 9042) }, ''),
      service = h.service as any,
      { connect: usual } = service
    try {
      for (const x of [
        'drop keyspace if exists stop_k',
        "create keyspace stop_k with replication = {'class': 'SimpleStrategy', 'replication_factor': 1}",
        'create table stop_k.t(a int primary key)',
        'insert into stop_k.t(a) values (1)'
      ])
        ok(await h.run(x))
      const asked = Promise.withResolvers<void>(),
        told = Promise.withResolvers<void>()
      // What the table is like takes its time, and Cassandra cannot be stopped in it.
      service.connect = async (...a: unknown[]) => {
        const o = await usual.apply(service, a)
        return {
          ...o,
          driver: {
            ...o.driver,
            describe: async (...b: unknown[]) => {
              asked.resolve()
              await told.promise
              return o.driver.describe(...b)
            }
          }
        }
      }
      const open = h.m['import.open']({
        ds: h.ds,
        ref: { schema: 'stop_k', name: 't', kind: 'table' },
        columns: ['a'],
        truncate: true,
        run: 'k'
      })
      const ends = assert.rejects(open, /Cancelled/)
      await asked.promise
      await h.m['data.stop']({ run: 'k' })
      told.resolve()
      await ends
      service.connect = usual
      assert.deepEqual(await h.rows('select a from stop_k.t'), [[1]])
      ok(await h.run('drop keyspace stop_k'))
    } finally {
      await h.service.stop()
    }
  })
  for (const [i, side] of (['source', 'target'] as const).entries())
    test(`a copy whose ${side} is silent`, async () => {
      const line = await way(to.host, to.port),
        h = await connect(pg),
        name = `stop_c${i}`,
        ref = { schema: 'public', name, kind: 'table' as const }
      try {
        ok(
          await h.run(
            `drop table if exists ${name}, ${name}_to; create table ${name}(a int, t text); insert into ${name} select i, repeat('x', 900) from generate_series(1, 9000) i; create table ${name}_to(a int, t text)`
          )
        )
        await h.m['ds.save']({
          source: { ...pg, id: 'far', name: 'far', host: '127.0.0.1', port: line.port } as DataSource,
          secrets: { password: PW }
        })
        const go = async (n: number) => {
          line.cut(n, 'silence')
          const job = await h.m['copy.start']({
            from: { ds: side === 'source' ? 'far' : h.ds, ref },
            to: { ds: side === 'target' ? 'far' : h.ds, ref: { ...ref, name: `${name}_to` } },
            create: false
          })
          for (let k = 0; k < 250 && !line.silent; k++) await nap(20)
          assert.ok(line.silent, 'it never got that far')
          await nap(200)
          // The first is a request to the server, which does not hear it.
          const t0 = Date.now()
          let over = await h.m['job.cancel']({ id: job })
          assert.equal(over, false)
          over = await h.m['job.cancel']({ id: job })
          assert.equal(over, true)
          assert.ok(Date.now() - t0 < 18_000, `took ${Date.now() - t0} ms`)
          const s = await h.wait(job)
          assert.match(s.error ?? '', /^Cancelled$/)
          line.mend()
          for (let k = 0; k < 60 && line.open; k++) await nap(50)
          assert.equal(line.open, 0, 'the connection is given back')
        }
        // While it signs in is another matter; this is in the middle of the rows.
        await go(side === 'source' ? 60 : 45)
        assert.deepEqual(await h.rows(`select count(*) from ${name}_to`), [[0]])
        assert.deepEqual(
          await h.rows("select count(*) from pg_stat_activity where state like 'idle in transaction%' and query like '%stop_c" + i + "%'"),
          [[0]]
        )
        ok(await h.run(`drop table ${name}, ${name}_to`))
      } finally {
        await h.service.stop()
        line.close()
      }
    })
  // The answer is on its way, or what was asked for has just begun, or is over. Nothing that is there may be called cancelled.
  const ms = at('mssql', 1433),
    java = (host: string, port: number): Partial<DataSource> => ({
      jdbc: { preset: 'custom', url: `jdbc:sqlserver://${host}:${port};encrypt=false;databaseName=master`, jars: driver }
    })
  const kinds: [string, Partial<DataSource> & { kind: DbKind }, string][] = [
    ['postgres', { kind: 'postgres', user: 'postgres', ...at('postgres', 5432) }, 'public'],
    ['mysql', { kind: 'mysql', user: 'root', database: 'mysql', ...at('mysql', 3306) }, 'mysql'],
    ['mariadb', { kind: 'mariadb', user: 'root', database: 'mysql', ...at('mariadb', 3306) }, 'mysql'],
    ['sqlserver', { kind: 'sqlserver', user: 'sa', database: 'master', ssl: { mode: 'require' }, ...at('mssql', 1433) }, 'dbo'],
    ['oracle', { kind: 'oracle', user: 'system', ...at('oracle', 1521) }, 'SYSTEM'],
    ['sqlserver over JDBC', { kind: 'jdbc', user: 'sa', ...ms, ...java(ms.host, ms.port) }, 'dbo']
  ]
  for (const [kind, source, schema] of kinds)
    test(`${kind}: a stop that comes as what it stops is done`, async () => {
      const line = await way(source.host!, source.port!),
        eye = await connect(source),
        h = await connect({ ...source, host: '127.0.0.1', port: line.port, ...(source.jdbc ? java('127.0.0.1', line.port) : {}) }),
        ms = kind.startsWith('sqlserver'),
        [a, b] = kind === 'oracle' ? ['ZS_A', 'ZS_B'] : source.jdbc ? ['zs_ja', 'zs_jb'] : ['zs_a', 'zs_b'],
        ref = (name: string) => ({ schema, name, kind: 'table' as const }),
        there = async (t: string) => Number((await eye.rows(`select count(*) from ${t}`))[0]![0]),
        seen: Record<string, number> = {},
        /** Whether what it says about `n` rows is so. */
        so = async (what: string, said: string | undefined, t: string, n: number) => {
          const now = await there(t),
            unsure = /It is not known whether this was saved/.test(said ?? ''),
            as = `${what}: ${said ?? 'done'}, ${now} rows`
          if (said === undefined) assert.equal(now, n, as)
          else if (!unsure) assert.equal(now, 0, as)
          // Everywhere else it can be known.
          if (unsure) assert.ok(ms, as)
          else if (said) assert.match(said, /^Cancelled$/, as)
          seen[unsure ? 'unsure' : said ? 'cancelled' : 'done'] = (seen[unsure ? 'unsure' : said ? 'cancelled' : 'done'] ?? 0) + 1
          ok(await eye.run(`delete from ${t}`))
        }
      try {
        for (const t of [a, b]) {
          await eye.run(`drop table ${t}`)
          ok(await eye.run(`create table ${t}(x int)`))
        }
        ok(await eye.run(Array.from({ length: 20 }, (_, i) => `insert into ${a} values (${i})`).join(';')))
        const one = async (text: string, after: number) => {
          const job = await h.m['exec.start']({ ds: h.ds, session: 's', maxRows: 9, statements: [{ text }] })
          await nap(after)
          await h.m['job.cancel']({ id: job })
          const r = await h.wait(job)
          return r.error ?? r.statements[0]?.error
        }
        await one('select 1' + (kind === 'oracle' ? ' from dual' : ''), 500)
        line.slow(150)
        // It is done, and the answer still under way.
        const early = await one(`insert into ${b} values (1)`, 75)
        // SQL Server does not tell, so on a busy one it may not have begun either.
        if (ms && !source.jdbc) assert.match(early ?? '', /^Cancelled\nIt is not known/)
        if (ms) await so('early', early, b, 1)
        else {
          assert.equal(early, kind === 'oracle' ? 'Cancelled' : undefined)
          assert.equal(await there(b), kind === 'oracle' ? 0 : 1)
        }
        ok(await eye.run(`delete from ${b}`))
        // Oracle commits by itself then, and that is not disturbed.
        if (kind === 'oracle') await so('commit', await one(`insert into ${b} values (1)`, 225), b, 1)
        assert.deepEqual((await h.rows(`select 7${kind === 'oracle' ? ' from dual' : ''}`)).flat().map(Number), [7], 'and it goes on')
        line.slow(25)
        const file = Buffer.from(`insert into ${b} select x from ${a}`).toString('base64')
        for (let n = 0; n < Number(process.env['ODBT_ROUNDS'] ?? 15); n++) {
          await so('console', await one(`insert into ${b} select x from ${a}`, Math.random() * 90), b, 20)
          for (const what of ['file', 'copy']) {
            const job =
              what === 'file'
                ? await h.m['script.start']({ ds: h.ds, file: await h.m['file.put']({ data: file }) })
                : await h.m['copy.start']({ from: { ds: h.ds, ref: ref(a) }, to: { ds: h.ds, ref: ref(b) }, create: false })
            await nap(Math.random() * (what === 'file' ? 1 : 2) * (kind === 'oracle' ? 900 : 450))
            await h.m['job.cancel']({ id: job })
            await so(what, (await h.wait(job)).error, b, 20)
          }
        }
        if (process.env['TRACE']) console.log(kind, seen)
      } finally {
        line.slow(0)
        await h.service.stop()
        for (const t of [a, b]) await eye.run(`drop table ${t}`)
        await eye.service.stop()
        line.close()
      }
    })
  // It commits what it did and goes on, and then it is stopped: a transaction around it takes nothing back.
  const commits: [string, Partial<DataSource> & { kind: DbKind }, string[], string, string][] = [
    [
      'mysql',
      { kind: 'mysql', user: 'root', database: 'mysql', ...at('mysql', 3306) },
      [
        'drop procedure if exists zp_p',
        'create procedure zp_p() begin insert into zp_a values (1); commit; insert into zp_a select sleep(20) from zp_a; end'
      ],
      'call zp_p()',
      'drop procedure zp_p'
    ],
    [
      'postgres',
      { kind: 'postgres', user: 'postgres', ...at('postgres', 5432) },
      ['create or replace procedure zp_p() language plpgsql as $$ begin insert into zp_a values (1); commit; perform pg_sleep(20); end $$'],
      'call zp_p()',
      'drop procedure zp_p'
    ],
    [
      'sqlserver',
      { kind: 'sqlserver', user: 'sa', database: 'master', ssl: { mode: 'require' }, ...at('mssql', 1433) },
      [
        'drop procedure if exists zp_p',
        "create procedure zp_p as begin insert into zp_a values (1); if @@trancount > 0 commit; waitfor delay '00:00:20' end"
      ],
      'exec zp_p',
      'drop procedure zp_p'
    ],
    [
      'oracle',
      { kind: 'oracle', user: 'system', ...at('oracle', 1521) },
      [],
      'begin insert into zp_a values (1); commit; for r in (select count(*) from all_objects a, all_objects b, all_objects c) loop null; end loop; end;',
      ''
    ]
  ]
  for (const [kind, source, make, call, drop] of commits)
    test(`${kind}: what commits on its way is not called cancelled when it is stopped`, async () => {
      const line = await way(source.host!, source.port!),
        h = await connect({ ...source, host: '127.0.0.1', port: line.port }),
        eye = await connect(source),
        go = async (l: string[], stop?: 'stop' | 'both') => {
          const job = await h.m['exec.start']({ ds: h.ds, session: 's', maxRows: 9, statements: l.map((text) => ({ text })) })
          if (stop) {
            for (let k = 0; k < 100 && (await eye.rows('select count(*) from zp_a')).flat().map(Number)[0] !== 1; k++) await nap(50)
            // Between two of its statements some do not hear it.
            await nap(400)
            // The line may go before the stop has done its work.
            const asked = h.m['job.cancel']({ id: job })
            if (stop === 'both') line.mend(true)
            await asked
          }
          return within(h.wait(job), 'the job', 15_000)
        }
      try {
        await go(['drop table zp_a'])
        ok(await go(['create table zp_a(x int)', ...make]))
        // PostgreSQL lets none commit within a transaction.
        for (const mode of kind === 'postgres' ? (['auto'] as const) : (['auto', 'manual'] as const)) {
          await h.m['tx.mode']({ ds: h.ds, session: 's', mode })
          for (const how of ['stop', 'both'] as const) {
            const r = await go([call], how),
              about = `${mode}, ${how}`
            assert.match(r.error ?? r.statements[0]?.error ?? 'done', /\nIt is not known whether this was saved/, about)
            await h.m['tx.finish']({ ds: h.ds, session: 's', how: 'rollback' }).catch(() => {})
            assert.deepEqual((await eye.rows('select count(*) from zp_a')).flat().map(Number), [1], about)
            ok(await eye.run('delete from zp_a'))
          }
        }
      } finally {
        await h.service.stop()
        await eye.run('drop table zp_a')
        if (drop) await eye.run(drop)
        await eye.service.stop()
        line.close()
      }
    })
})
// One after the other, as they change what all connections go through.
test('what is only looked at does not end a transaction, whatever goes wrong with it', async () => {
  const h = await connect(pg),
    s = { ds: h.ds, session: 's' },
    ref = { schema: 'public', name: 'stop_l', kind: 'table' as const },
    { describe: tell } = postgres,
    row = { a: 2 }
  try {
    ok(await h.run('drop table if exists stop_l; create table stop_l(a int primary key)'))
    await h.m['tx.mode']({ ...s, mode: 'manual' })
    ok(await h.run('insert into stop_l values (1)'))
    postgres.describe = async (c, x, t) => {
      await c.run('select 1 / 0', { columns() {}, rows: () => true })
      return tell(c, x, t)
    }
    // The preview of an edit, the edit, whether a result can be edited, and a plan.
    for (const dryRun of [true, false])
      await assert.rejects(h.m['data.changes']({ ...s, ref, changes: [{ type: 'insert', values: row }], dryRun }), /division by zero/)
    await assert.rejects(h.m['result.table']({ ...s, sql: 'select a from stop_l', columns: ['a'] }), /division by zero/)
    postgres.describe = tell
    await assert.rejects(h.m.plan({ ...s, sql: 'select nothing from stop_l', analyze: false }))
    assert.deepEqual(await h.rows('select a from stop_l'), [[1]])
    assert.equal((await h.m['data.changes']({ ...s, ref, changes: [{ type: 'insert', values: row }], dryRun: true })).length, 1)
    assert.ok(await h.m['result.table']({ ...s, sql: 'select a from stop_l', columns: ['a'] }))
    await h.m['tx.finish']({ ...s, how: 'commit' })
    assert.deepEqual(await h.rows('select a from stop_l'), [[1]])
    await h.m['tx.finish']({ ...s, how: 'commit' })
  } finally {
    postgres.describe = tell
    await h.run('drop table if exists stop_l')
    await h.m['tx.finish']({ ...s, how: 'commit' }).catch(() => {})
    await h.service.stop()
  }
})
for (const step of ['BEGIN', 'SAVEPOINT odbt_edit'])
  test(`a stop during ${step}, and a second one, waits for that and hurts nothing`, async () => {
    const h = await connect(pg),
      s = { ds: h.ds, session: 's' },
      name = `stop_h${step.length}`,
      ref = { schema: 'public', name, kind: 'table' as const },
      { connect: open } = postgres
    let go = () => {},
      there = () => {},
      cancels = 0
    const reached = new Promise<void>((ok) => (there = ok)),
      wait = new Promise<void>((ok) => (go = ok))
    postgres.connect = async (cfg) => {
      const c = await open(cfg),
        run = c.run.bind(c),
        begin = c.begin!.bind(c),
        cancel = c.cancel.bind(c),
        held = async () => {
          there()
          await wait
        }
      c.cancel = () => (cancels++, cancel())
      c.begin = async (...x) => {
        if (step === 'BEGIN' && armed) await held()
        return begin(...x)
      }
      c.run = async (sql, ...more) => {
        if (sql === step && armed) await held()
        return run(sql, ...more)
      }
      return c
    }
    let armed = false
    try {
      ok(await h.run(`drop table if exists ${name}; create table ${name}(a int primary key)`))
      await h.m['tx.mode']({ ...s, mode: 'manual' })
      if (step !== 'BEGIN') ok(await h.run(`insert into ${name} values (1)`))
      armed = true
      const edit = assert.rejects(
        h.m['data.changes']({ ...s, ref, changes: [{ type: 'insert', values: { a: 2 } }], run: 'h' }),
        /Cancelled/
      )
      await reached
      for (let n = 0; n < 2; n++) await soon(h.m['data.stop']({ run: 'h' }), 300)
      assert.equal(cancels, 0)
      go()
      await edit
      armed = false
      ok(await h.run(`insert into ${name} values (3)`))
      await h.m['tx.finish']({ ...s, how: 'commit' })
      assert.deepEqual(await h.rows(`select a from ${name} order by a`), step === 'BEGIN' ? [[3]] : [[1], [3]])
      ok(await h.run(`drop table ${name}`))
      await h.m['tx.finish']({ ...s, how: 'commit' })
    } finally {
      go()
      postgres.connect = open
      await h.service.stop()
    }
  })
test('where all of a connection share one session, what the explorer and a table read does not end its transaction', async () => {
  const h = await connect({ ...pg, session: { shared: true } }),
    s = { ds: h.ds, session: 's' },
    ref = { schema: 'st_o', name: 't', kind: 'table' as const },
    { describe: tell } = postgres
  try {
    ok(await h.run('drop schema if exists st_o cascade; create schema st_o; create table st_o.t(a int primary key)'))
    await h.m['tx.mode']({ ...s, mode: 'manual' })
    ok(await h.run('insert into st_o.t values (1)'))
    await assert.rejects(h.m['data.page']({ ds: h.ds, ref, offset: 0, limit: 9, where: 'nothing = 1' }))
    postgres.describe = async (c, x, t) => {
      await c.run('select 1 / 0', { columns() {}, rows: () => true })
      return tell(c, x, t)
    }
    await assert.rejects(h.m['tree.model']({ ds: h.ds, schema: 'st_o' }), /division by zero/)
    await assert.rejects(h.m['tree.table']({ ds: h.ds, ref }), /division by zero/)
    postgres.describe = tell
    assert.equal((await h.m['tree.model']({ ds: h.ds, schema: 'st_o' })).length, 1)
    assert.deepEqual((await h.m['data.page']({ ds: h.ds, ref, offset: 0, limit: 9 })).rows, [[1]])
    await h.m['tx.finish']({ ...s, how: 'commit' })
    assert.deepEqual(await h.rows('select a from st_o.t'), [[1]])
    ok(await h.run('drop schema st_o cascade'))
    await h.m['tx.finish']({ ...s, how: 'commit' })
  } finally {
    postgres.describe = tell
    await h.service.stop()
  }
})
test('a stop does not meet what sets a transaction back, and it is said when that cannot be done', async () => {
  const h = await connect({ ...pg, session: { shared: true } }),
    s = { ds: h.ds, session: 's' },
    ref = { schema: 'public', name: 'stop_q', kind: 'table' as const },
    { connect: open } = postgres
  let slow = '',
    // Longer than a second stop waits to give up the line, as the first one has to wait all the same.
    lasts = 3500,
    refuse = false,
    there = () => {},
    cancels = 0
  postgres.connect = async (cfg) => {
    const c = await open(cfg),
      run = c.run.bind(c),
      cancel = c.cancel.bind(c)
    c.cancel = () => (cancels++, cancel())
    c.run = async (sql, ...more) => {
      if (slow && sql === slow) {
        there()
        await nap(lasts)
        assert.equal(cancels, 0, slow)
      }
      if (refuse && sql.startsWith('ROLLBACK TO')) throw new Error('not now')
      return run(sql, ...more)
    }
    return c
  }
  const page = (where?: string) => h.m['data.page']({ ds: h.ds, ref, offset: 0, limit: 9, run: 'r', ...(where ? { where } : {}) } as any)
  try {
    ok(await h.run('drop table if exists stop_q; create table stop_q(a int primary key)'))
    await h.m['tx.mode']({ ...s, mode: 'manual' })
    ok(await h.run('insert into stop_q values (1)'))
    for (const step of ['SAVEPOINT odbt_look', 'RELEASE SAVEPOINT odbt_look']) {
      const reached = new Promise<void>((ok) => (there = ok))
      slow = step
      cancels = 0
      const read = page().catch((e: Error) => e)
      await reached
      await h.m['data.stop']({ run: 'r', force: true })
      await read
      slow = ''
      await nap(50)
      assert.deepEqual(await h.rows('select a from stop_q'), [[1]], step)
    }
    lasts = 400
    // It is stopped in the middle, and cannot be set back.
    refuse = true
    const read = assert.rejects(page('pg_sleep(5) is null'), /could not be set back to where it was before/)
    await nap(300)
    await h.m['data.stop']({ run: 'r', force: true })
    await read
    refuse = false
    await h.m['tx.finish']({ ...s, how: 'rollback' })
    ok(await h.run('drop table if exists stop_q'))
    await h.m['tx.finish']({ ...s, how: 'commit' })
  } finally {
    postgres.connect = open
    await h.service.stop()
  }
})
