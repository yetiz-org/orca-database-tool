import assert from 'node:assert/strict'
import net from 'node:net'
import { test } from 'node:test'
import { diffSchemas } from '../../src/shared/diff.ts'
import { PW, at, connect } from './env.ts'
import { my } from './my.ts'
import { relational } from './relational.ts'
relational(my('MySQL 8.4', 'mysql', /^8\.4/))
relational(my('MariaDB 10.11', 'mariadb', /MariaDB/))
for (const kind of ['mysql', 'mariadb'] as const)
  test(`${kind}: a stop is heard whenever it comes, and only by what it is for`, async () => {
    const h = await connect({ kind, user: 'root', ...at(kind, 3306), options: { allowPublicKeyRetrieval: 'true' } }),
      one = async (text: string, stop?: number) => {
        const job = await h.m['exec.start']({ ds: h.ds, session: 's', maxRows: 9, statements: [{ text }] })
        if (stop !== undefined) {
          await new Promise((ok) => setTimeout(ok, stop))
          await h.m['job.cancel']({ id: job })
        }
        return (await h.wait(job)).statements[0]?.error
      }
    try {
      for (const x of [
        'drop database if exists my_stop',
        'create database my_stop',
        'create table my_stop.a(a int)',
        'create procedure my_stop.p() begin insert into my_stop.a values (9); commit; update my_stop.a set a = 9 + sleep(20) limit 1; end'
      ])
        assert.equal(await one(x), undefined)
      for (let i = 0; i < 160; i++) {
        const from = Date.now()
        assert.ok(await one('call my_stop.p()', i % 40), `round ${i}`)
        assert.ok(Date.now() - from < 10_000, `round ${i} took ${Date.now() - from} ms`)
        // At once, while the stop may still be on its way.
        assert.equal(await one('insert into my_stop.a select 1 from my_stop.a limit 1'), undefined, `after round ${i}`)
      }
      // Several of them on their way at once: what comes next meets none.
      const { mysqlDriver } = await import('../../src/worker/drivers/mysql.ts'),
        c = await mysqlDriver.connect({
          source: { id: 'x', name: 'x', kind },
          ...at(kind, 3306),
          user: 'root',
          password: PW,
          options: { allowPublicKeyRetrieval: 'true' },
          timeoutMs: 10_000
        } as any),
        none = { columns() {}, rows: () => true }
      try {
        for (let i = 0; i < 40; i++) {
          // It ends early, and says nothing of that.
          const from = Date.now(),
            long = c.run('select benchmark(1e10, 1)', none).catch(() => {})
          await new Promise((ok) => setTimeout(ok, i % 10))
          const all = Promise.all([c.cancel(), c.cancel(), c.cancel()])
          all.catch(() => {})
          await long
          assert.ok(Date.now() - from < 10_000)
          // One that is met says 1.
          for (let n = 0; n < 5; n++)
            await c.run('select sleep(0.002)', { columns() {}, rows: (r) => (assert.deepEqual(r, [[0]], `round ${i}`), true) })
          await all
        }
      } finally {
        await c.close()
      }
    } finally {
      await one('drop database if exists my_stop')
      await h.service.stop()
    }
  })
test('MariaDB: checks are found where a release tells less of them, and it is known when nobody is told', async () => {
  const { mysqlDriver } = await import('../../src/worker/drivers/mysql.ts'),
    source = { kind: 'mariadb' as const, user: 'root', ...at('mariadb', 3306) },
    { describe } = mysqlDriver,
    h = await connect(source),
    /** Releases before 10.5.10 do not know the column, and those before 10.2.22 not even the table. Over JDBC the code is another one. */
    read = async (without = '', code = '', version = '') => {
      mysqlDriver.describe = (c, s, t) => {
        const run = c.run.bind(c),
          own = c.version
        if (version) Object.assign(c, { version })
        c.run = async (sql, ...more) => {
          if (without && sql.includes(without)) throw Object.assign(new Error('Unknown'), { code })
          return run(sql, ...more)
        }
        return describe(c, s, t).finally(() => Object.assign(c, { run, version: own }))
      }
      const l = await h.m['tree.model']({ ds: h.ds, schema: 'my_old' }).finally(() => (mysqlDriver.describe = describe)),
        d = diffSchemas('mariadb', l, [], 'other')
      return l.map((t, i) => [t.checks?.map((c) => c.name), t.unknown, d[i]!.sql.length])
    }
  let low: Awaited<ReturnType<typeof connect>> | undefined
  try {
    for (const x of [
      'drop database if exists my_old',
      'create database my_old',
      'create table my_old.a(id int primary key, b int check (b > 0), j json, d int, constraint big check (d > 9))',
      'create table my_old.b(id int primary key)',
      'create table my_old.c(a int, constraint c_a check (a > 0), constraint c_b foreign key (a) references my_old.b(id) on delete cascade)',
      'drop user if exists my_low',
      `create user my_low identified by '${PW}'`,
      'grant select on my_old.* to my_low'
    ])
      assert.equal((await h.run(x)).statements[0]!.error, undefined, x)
    const all = [
      [['big'], undefined, 1],
      [undefined, undefined, 1],
      [['c_a'], undefined, 1]
    ]
    assert.deepEqual(await read(), all)
    for (const code of ['ER_BAD_FIELD_ERROR', '42S22']) assert.deepEqual(await read('k.level', code), all)
    for (const code of ['ER_UNKNOWN_TABLE', '42S02', 'ER_OTHER'])
      assert.deepEqual(await read('information_schema.check_constraints', code), [
        [undefined, ['checks'], 1],
        [undefined, ['checks'], 1],
        [undefined, ['checks'], 1]
      ])
    // Where there are no checks at all, none is missing. Over JDBC the version begins with the name.
    for (const version of ['5.7.44', 'MySQL 5.7.44', 'MySQL 8.0.15'])
      assert.deepEqual(
        (await read('information_schema.check_constraints', '42S02', version)).map((x) => x[1]),
        [undefined, undefined, undefined],
        version
      )
    // The driver of MySQL tells the version of MariaDB behind another one.
    for (const [version, unknown] of [
      ['MySQL 5.5.5-10.2.21-MariaDB', ['checks']],
      ['MySQL 5.5.5-10.1.48-MariaDB', undefined]
    ] as const)
      assert.deepEqual((await read('information_schema.check_constraints', '42S02', version))[0]![1], unknown, version)
    // Who may only read is told of the checks and keys, but not of what a key does. That is no reason to change either.
    low = await connect({ ...source, user: 'my_low' })
    const whole = await h.m['tree.model']({ ds: h.ds, schema: 'my_old' }),
      some = await low.m['tree.model']({ ds: low.ds, schema: 'my_old' })
    assert.deepEqual(
      some.map((t) => [t.checks?.map((c) => c.name), t.foreignKeys.map((f) => f.name), t.unknown]),
      [
        [['big'], [], undefined],
        [undefined, [], undefined],
        [['c_a'], ['c_b'], ['foreign keys']]
      ]
    )
    for (const [x, y] of [
      [whole, some],
      [some, whole]
    ] as const)
      assert.deepEqual(
        diffSchemas('mariadb', x, y).map((d) => [d.status, d.sql, d.after]),
        whole.map(() => ['same', [], []])
      )
  } finally {
    mysqlDriver.describe = describe
    await low?.service.stop()
    await h.run('drop database if exists my_old')
    await h.run('drop user if exists my_low')
    await h.service.stop()
  }
})
test('MySQL: a stop that gets no answer does not keep what comes next', async () => {
  const to = at('mysql', 3306),
    lines: net.Socket[] = [],
    // The first line goes through, and all others fall silent.
    between = net.createServer((a) => {
      a.on('error', () => {})
      if (lines.push(a) > 1) return
      const b = net.connect(to.port, to.host)
      for (const [x, y] of [
        [a, b],
        [b, a]
      ] as const) {
        x.pipe(y)
        x.on('error', () => y.destroy())
        x.on('close', () => y.destroy())
      }
    })
  await new Promise<void>((ok) => between.listen(0, '127.0.0.1', ok))
  const { mysqlDriver } = await import('../../src/worker/drivers/mysql.ts'),
    c = await mysqlDriver.connect({
      source: { id: 'x', name: 'x', kind: 'mysql' },
      host: '127.0.0.1',
      port: (between.address() as net.AddressInfo).port,
      user: 'root',
      password: PW,
      options: { allowPublicKeyRetrieval: 'true' },
      timeoutMs: 10_000
    } as any)
  try {
    const long = c.run('select sleep(1)', { columns() {}, rows: () => true })
    await new Promise((ok) => setTimeout(ok, 100))
    const stop = c.cancel().catch(() => {})
    await long
    const from = Date.now()
    await stop
    await c.commit!()
    assert.ok(Date.now() - from < 500, `${Date.now() - from} ms`)
    assert.ok(lines.length > 1)
  } finally {
    await c.close()
    for (const x of lines) x.destroy()
    between.close()
  }
})
