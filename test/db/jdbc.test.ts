import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, describe, test } from 'node:test'
import type { DataSource } from '../../src/shared/types.ts'
import { start } from '../host.ts'
import { jarPath } from '../../src/worker/drivers/jdbc.ts'
import { type Case, relational } from './relational.ts'
import { config, key, server } from './ssh-server.ts'
// Needs Java 11 or newer: set JAVA_HOME. Fetches the pinned drivers from Maven Central on the first run.
const dir = mkdtempSync(join(tmpdir(), 'odbt-jdbc-'))
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
before(async () => {
  const h = await start()
  for (const preset of ['h2', 'hsqldb', 'derby']) {
    const s = await h.wait(await h.m['jdbc.download']({ preset }))
    if (s.error) throw new Error(s.error)
  }
  await h.service.stop()
})
const c = (title: string, preset: string, url: string, version: RegExp, user: string, extra: Partial<Case>): Case => ({
  title,
  source: { kind: 'jdbc', user, jdbc: { preset, url } },
  password: '',
  schema: 'ODBT',
  version,
  idType: 'INTEGER',
  textType: 'VARCHAR(255)',
  explain: false,
  makeSchema: (s) => [`CREATE SCHEMA ${s}`],
  dropSchema: (s) => [`DROP SCHEMA ${s} CASCADE`],
  types: [
    ['big', 'BIGINT', '9007199254740993', '9007199254740993'],
    ['num', 'DECIMAL(31,10)', '12345678901234567890.0123456789', '12345678901234567890.0123456789'],
    ['f', 'DOUBLE', 0.1, 0.1],
    ['b', 'BOOLEAN', true, true],
    ['d', 'DATE', '2024-02-29', '2024-02-29'],
    ['bin', 'VARBINARY(20)', '0x00ff10', '0x00ff10']
  ],
  ...extra
})
// Each file database allows one process at a time, so these use one that several connections can share.
relational(c('H2 over JDBC', 'h2', `jdbc:h2:file:${join(dir, 'h2')};AUTO_SERVER=TRUE;DB_CLOSE_DELAY=-1`, /H2/, 'sa', {}))
test('from another machine a driver reaches the server there, and none from here', async () => {
  let calls = 0
  const trap = net.createServer((x) => {
      calls++
      x.destroy()
    }),
    port = async (x: net.Server) => {
      await new Promise<void>((ok) => x.listen(0, '127.0.0.1', ok))
      return (x.address() as net.AddressInfo).port
    },
    free = net.createServer(),
    h2 = await port(free),
    other = await port(trap)
  await new Promise((ok) => free.close(ok))
  const java = process.env['JAVA_HOME'] ? join(process.env['JAVA_HOME'], 'bin', 'java') : 'java',
    db = spawn(java, [
      '-cp',
      jarPath('h2-2.3.232.jar'),
      'org.h2.tools.Server',
      '-tcp',
      '-tcpPort',
      String(h2),
      '-ifNotExists',
      '-baseDir',
      dir
    ])
  const h = await start()
  try {
    await new Promise((ok) => db.stdout.once('data', ok))
    const ssh = await server({ key: key('jdbc'), map: { 'db1:9092': { host: '127.0.0.1', port: h2 } } })
    config(`Host a\n  HostName 127.0.0.1\n  Port ${ssh.port}\n  User u\n  IdentityFile ~/.ssh/jdbc\n`)
    await h.m['route.set']({ place: 'A', alias: 'a' })
    const ask = (servers: string, java?: string) =>
      h.m['ds.test']({
        source: {
          id: 'j@A',
          name: 'j',
          kind: 'jdbc',
          user: 'sa',
          jdbc: { preset: 'h2', url: `jdbc:h2:tcp://${servers}/localhost_copy`, ...(java ? { java } : {}) }
        }
      })
    assert.match((await ask('db1:9092')).version!, /H2/)
    // The first does not answer, so the driver goes on to the next.
    for (const next of ['localhost', '127.0.0.1', 'db2']) await assert.rejects(ask(`gone:9092,${next}:${other}`))
    assert.equal(calls, 0)
    // One that cannot be confined is not used.
    const late = join(dir, 'java')
    writeFileSync(late, '#!/bin/sh\necho \'openjdk version "25.0.1" 2025-10-21\' >&2\n', { mode: 0o755 })
    await assert.rejects(ask('db1:9092', late), /Java 25 cannot keep/)
  } finally {
    await h.service.stop()
    db.kill()
    trap.close()
  }
})
/** One connection of the plugin, and statements on it. */
async function on(jdbc: DataSource['jdbc'] & object) {
  const h = await start()
  await h.m['ds.save']({ source: { id: 'x', name: 'x', kind: 'jdbc', jdbc } })
  const run = async (sql: string, session = 's') => {
    const s = await h.wait(await h.m['exec.start']({ ds: 'x', session, maxRows: 9, statements: [{ text: sql }] })),
      x = s.statements[0]
    if (s.error || !x || x.error) throw new Error(s.error ?? x?.error ?? 'nothing ran')
    return x
  }
  return {
    h,
    run,
    mode: (mode: 'auto' | 'manual') => h.m['tx.mode']({ ds: 'x', session: 's', mode }),
    finish: (how: 'commit' | 'rollback') => h.m['tx.finish']({ ds: 'x', session: 's', how }),
    inTx: async () => (await h.m['session.state']({ ds: 'x', session: 's' })).inTx,
    first: async (sql: string, session = 's') => {
      const x = await run(sql, session)
      return String((await h.m['result.page']({ id: x.result!.id, offset: 0, limit: 1 })).rows[0]![0])
    }
  }
}
describe('transactions, cut lines and stops', { concurrency: 3 }, () => {
  test('after a commit that is refused, what runs next is committed again', async () => {
    const { h, run, mode, finish, inTx, first } = await on({ preset: 'derby', url: `jdbc:derby:${join(dir, 'refused')};create=true` })
    try {
      await run('create table p(id int primary key)')
      await run('create table t(p int constraint f references p deferrable initially deferred)')
      await mode('manual')
      await run('insert into t values (7)')
      await assert.rejects(finish('commit'), /constraint/i)
      assert.equal(await inTx(), false)
      await mode('auto')
      await run('insert into p values (1)')
      await run('insert into t values (1)')
      // Seen from a connection of its own, after the one that wrote it is closed.
      await h.m['session.close']({ session: 's' })
      await new Promise((ok) => setTimeout(ok, 2500))
      assert.equal(await first('select count(*) from t', 'other'), '1')
    } finally {
      await h.service.stop()
    }
  })
  /** A server, and a way to it that can be cut. */
  async function h2Server() {
    const java = process.env['JAVA_HOME'] ? join(process.env['JAVA_HOME'], 'bin', 'java') : 'java',
      db = spawn(java, ['-cp', jarPath('h2-2.3.232.jar'), 'org.h2.tools.Server', '-tcp', '-tcpPort', '0', '-ifNotExists', '-baseDir', dir])
    const port = Number(/:(\d+)/.exec(String(await new Promise((ok) => db.stdout.once('data', ok))))![1]),
      lines = new Set<net.Socket>(),
      way = net.createServer((a) => {
        const b = net.connect(port, '127.0.0.1')
        for (const [x, y] of [
          [a, b],
          [b, a]
        ] as const) {
          lines.add(x)
          x.pipe(y)
          x.on('error', () => {})
          x.on('close', () => y.destroy())
        }
      })
    await new Promise<void>((ok) => way.listen(0, '127.0.0.1', ok))
    return {
      url: (name: string) => `jdbc:h2:tcp://127.0.0.1:${(way.address() as net.AddressInfo).port}/./${name}`,
      cut: () => {
        for (const x of lines) x.destroy()
        lines.clear()
      },
      stop: () => {
        way.close()
        db.kill()
      }
    }
  }
  test('after the line is cut, the next statement has a new connection', async () => {
    const server = await h2Server(),
      { h, run, mode, finish, inTx, first } = await on({ preset: 'h2', url: server.url('cut') })
    try {
      await run('create table t(a int)')
      server.cut()
      await assert.rejects(run('insert into t values (1)'), /broken|closed/i)
      await run('insert into t values (2)')
      assert.equal(await first('select count(*) from t'), '1')
      // An error that has nothing to do with the line leaves the connection as it is.
      await run('set @kept = 5')
      await assert.rejects(run('select * from nowhere'), /nowhere/i)
      assert.equal(await first('select @kept'), '5')

      // The rest of a transaction does not run without its beginning.
      await mode('manual')
      await run('insert into t values (3)')
      server.cut()
      await assert.rejects(run('insert into t values (4)'), /broken|closed/i)
      await assert.rejects(run('insert into t values (5)'), /what was not committed with it/)
      assert.equal(await inTx(), false)
      await run('insert into t values (6)')
      server.cut()
      await assert.rejects(finish('commit'), /broken|closed/i)
      assert.equal(await inTx(), false)
      await run('insert into t values (7)')
      await finish('commit')
      assert.equal(await first('select sum(a) from t', 'other'), '9')
    } finally {
      await h.service.stop()
      server.stop()
    }
  })
  test('no write is lost after a commit and a rollback that both fail', async () => {
    // Another driver around H2, which fails when it is told to, and commits on closing as that of Oracle does.
    const src = join(dir, 'failing'),
      jar = join(dir, 'failing.jar'),
      bin = (x: string) => (process.env['JAVA_HOME'] ? join(process.env['JAVA_HOME'], 'bin', x) : x)
    mkdirSync(join(src, 'META-INF/services'), { recursive: true })
    writeFileSync(join(src, 'META-INF/services/java.sql.Driver'), 'Failing')
    writeFileSync(
      join(src, 'Failing.java'),
      `import java.lang.reflect.*; import java.sql.*; import java.util.*;
public class Failing implements Driver {
  static { try { DriverManager.registerDriver(new Failing()); } catch (SQLException e) { throw new RuntimeException(e); } }
  static boolean told(Connection c, String what) throws SQLException {
    try (ResultSet r = c.createStatement().executeQuery("select 1 from fails where what = '" + what + "'")) { return r.next(); }
  }
  public Connection connect(String url, Properties p) throws SQLException {
    if (!acceptsURL(url)) return null;
    if (url.contains("slow")) try { Thread.sleep(32000); } catch (InterruptedException e) { }
    Connection c = new org.h2.Driver().connect(url.replaceFirst("(failing|mysql):(oracle:(old:)?|slow:)?", ""), p);
    return (Connection) Proxy.newProxyInstance(Failing.class.getClassLoader(), new Class<?>[] { Connection.class }, (x, m, a) -> {
      String n = m.getName();
      if ((n.equals("commit") || n.equals("rollback")) && told(c, n)) throw new SQLException("The " + n + " failed", "40001");
      // As the driver of Oracle, of old, or one that does not take its time limit back.
      if (url.contains("oracle") && n.equals("getMetaData")) {
        DatabaseMetaData d = c.getMetaData();
        return Proxy.newProxyInstance(Failing.class.getClassLoader(), new Class<?>[] { DatabaseMetaData.class }, (y, k, b) -> {
          if (k.getName().equals("getDatabaseProductName")) return "Oracle";
          try { return k.invoke(d, b); } catch (InvocationTargetException e) { throw e.getCause(); }
        });
      }
      if (url.contains("oracle") && n.endsWith("NetworkTimeout")) {
        if (url.contains("old")) throw new SQLFeatureNotSupportedException(n);
        if (n.startsWith("get")) return 0;
        if (a[1].equals(0)) throw new SQLException("The limit stays");
        return null;
      }
      if (n.equals("commit") && told(c, "answer")) { c.commit(); c.close(); throw new SQLException("No answer"); }
      if (n.equals("createStatement")) {
        Statement s = c.createStatement();
        return Proxy.newProxyInstance(Failing.class.getClassLoader(), new Class<?>[] { Statement.class }, (y, k, b) -> {
          if (k.getName().equals("cancel")) throw new NullPointerException();
          if (k.getName().equals("close") && told(c, "close")) throw new SQLException("Not closed");
          try { return k.invoke(s, b); } catch (InvocationTargetException e) { throw e.getCause(); }
        });
      }
      if (n.equals("rollback") && c.getAutoCommit()) throw new SQLException("Cannot rollback when autoCommit is enabled");
      if (n.equals("setAutoCommit") && a[0].equals(true) && told(c, "auto")) throw new SQLException("Still manual");
      if (n.equals("close") && !c.getAutoCommit()) c.commit();
      try { return m.invoke(c, a); } catch (InvocationTargetException e) { throw e.getCause(); }
    });
  }
  public boolean acceptsURL(String u) { return u.startsWith("jdbc:failing:") || u.contains(":slow:"); }
  public DriverPropertyInfo[] getPropertyInfo(String u, Properties p) { return new DriverPropertyInfo[0]; }
  public int getMajorVersion() { return 1; } public int getMinorVersion() { return 0; }
  public boolean jdbcCompliant() { return false; }
  public java.util.logging.Logger getParentLogger() { return null; }
}`
    )
    execFileSync(bin('javac'), ['-cp', jarPath('h2-2.3.232.jar'), '-d', src, join(src, 'Failing.java')])
    execFileSync(bin('jar'), ['cf', jar, '-C', src, '.'])
    const server = await h2Server(),
      { h, run, mode, finish, inTx, first } = await on({
        preset: 'custom',
        jars: `${jar}\n${jarPath('h2-2.3.232.jar')}`,
        driverClass: 'Failing',
        url: server.url('failing').replace('jdbc:', 'jdbc:failing:')
      }),
      rows = async (n: string) => {
        // From another connection, so only what is committed.
        assert.equal(await first('select count(*) from t', 'other'), n)
      }
    try {
      await run('create table t(a int)')
      await run('create table fails(what varchar(20))')
      for (const how of ['commit', 'rollback'] as const) {
        await mode('manual')
        await run('insert into t values (1)')
        await run("insert into fails values ('commit'), ('rollback')", 'other')
        // The error of what was asked for, and not that of what was tried after it.
        await assert.rejects(finish(how), new RegExp(`The ${how} failed`))
        assert.equal(await inTx(), false)
        await run('delete from fails', 'other')
        await mode('auto')
        await rows(how === 'commit' ? '0' : '1')
        await run('insert into t values (2)')
        await rows(how === 'commit' ? '1' : '2')
      }
      // One that was saved is not told as failed, and the next does not stay open.
      await mode('manual')
      await run('insert into t values (1)')
      await run("insert into fails values ('auto')", 'other')
      await finish('commit')
      await run('delete from fails', 'other')
      await mode('auto')
      await rows('3')
      await run('insert into t values (2)')
      await rows('4')
      const add = () =>
        h.m['data.changes']({
          ds: 'x',
          session: 's',
          ref: { schema: 'PUBLIC', name: 'T', kind: 'table' },
          changes: [{ type: 'insert', values: { A: 9 } }]
        })
      // A commit that is only refused saves nothing, and the connection stays with all that was set on it.
      await run('set @kept = 5')
      await run("insert into fails values ('commit')", 'other')
      await assert.rejects(add(), /The commit failed\nNothing was saved\./)
      assert.equal(await first('select @kept'), '5')
      await run('delete from fails', 'other')
      await rows('4')
      // One whose answer is lost may have saved: nobody is told that it did not.
      await run("insert into fails values ('answer')", 'other')
      await assert.rejects(add(), /No answer\nIt is not known whether this was saved\. Check the data/)
      await run('delete from fails', 'other')
      await rows('5')
      // What goes wrong after a statement is done is not the answer to the next one.
      await run("insert into fails values ('close')", 'other')
      await run('insert into t values (10)')
      assert.equal(await first('select 6'), '6')
      await run('delete from fails', 'other')
      await rows('6')
      // A stop that goes wrong inside of the driver does not end the conversation with it.
      await run('create alias nap for "java.lang.Thread.sleep(long)"')
      const slow = await h.m['exec.start']({ ds: 'x', session: 's', maxRows: 9, statements: [{ text: 'call nap(1500)' }] })
      await new Promise((ok) => setTimeout(ok, 500))
      await h.m['job.cancel']({ id: slow })
      await h.wait(slow)
      assert.equal(await first('select 7'), '7')
      // Closing with an open transaction does not save it.
      await mode('manual')
      await run('insert into t values (3)')
      await h.m['session.close']({ session: 's' })
      await new Promise((ok) => setTimeout(ok, 2500))
      await rows('6')
      const like = (kind: string) =>
        on({
          preset: 'custom',
          jars: `${jar}\n${jarPath('h2-2.3.232.jar')}`,
          driverClass: 'Failing',
          url: server.url('failing').replace('jdbc:', `jdbc:failing:${kind}:`)
        })
      const old = await like('oracle:old'),
        stays = await like('oracle'),
        lazy = await like('slow'),
        // It is spoken to as MySQL, which H2 does not understand, but only once it is there.
        dialect = await on({
          preset: 'custom',
          jars: `${jar}\n${jarPath('h2-2.3.232.jar')}`,
          driverClass: 'Failing',
          url: server.url('failing').replace('jdbc:', 'jdbc:mysql:slow:')
        }),
        early = await like('slow')
      try {
        await old.run('select 1')
        await assert.rejects(old.run('select nothing'))
        await old.run('select 1')
        await assert.rejects(stays.run('select 1'), /time limit did not go back/)
        const t0 = Date.now()
        await Promise.all([
          lazy.run('select 1').then(() => assert.ok(Date.now() - t0 > 31_000)),
          assert.rejects(dialect.run('select 1'), /Syntax error in SQL statement/i).then(() => assert.ok(Date.now() - t0 > 31_000)),
          // Stopped before Java is there, and while it opens.
          ...[0, 1500].map(async (ms) => {
            const job = await early.h.m['script.start']({ ds: 'x', file: await early.h.m['file.put']({ data: 'c2VsZWN0IDE7' }) })
            await new Promise((ok) => setTimeout(ok, ms))
            assert.equal(await early.h.m['job.cancel']({ id: job }), true)
            assert.equal((await early.h.wait(job)).error, 'Cancelled')
          })
        ])
      } finally {
        await old.h.service.stop()
        await stays.h.service.stop()
        for (const x of [lazy, dialect, early]) await x.h.service.stop()
      }
    } finally {
      await h.service.stop()
      server.stop()
    }
  })
  test('where the driver cannot stop a statement, its connection is closed at once', async () => {
    const { h, run, first } = await on({ preset: 'derby', url: `jdbc:derby:${join(dir, 'slow')};create=true` })
    try {
      await run('create table t(a int)')
      await run('insert into t values (1)')
      const slow = await h.m['exec.start']({
          ds: 'x',
          session: 's',
          maxRows: 9,
          statements: [{ text: 'select count(*) from sys.syscolumns a, sys.syscolumns b, sys.syscolumns c, sys.syscolumns d' }]
        }),
        t0 = Date.now()
      await new Promise((ok) => setTimeout(ok, 1500))
      await h.m['job.cancel']({ id: slow })
      await h.wait(slow)
      assert.ok(Date.now() - t0 < 5000)
      assert.equal(await first('select count(*) from t'), '1')
    } finally {
      await h.service.stop()
    }
  })
  test('what was saved last is there when the plugin goes away right after it', async () => {
    const java = process.env['JAVA_HOME'] ? join(process.env['JAVA_HOME'], 'bin', 'java') : 'java',
      // It writes to its file half a second later.
      bridge = async (...asked: string[][]) => {
        const p = spawn(java, [
            '--class-path',
            jarPath('hsqldb-2.7.4.jar'),
            join(process.env['ODBT_ROOT']!, 'src/worker/jdbc/Bridge.java')
          ]),
          said: any[] = []
        let rest = ''
        p.stdout.on('data', (d) => {
          const l = (rest += d).split('\n')
          rest = l.pop()!
          for (const x of l.map((x) => JSON.parse(x))) {
            said.push(x)
            // As the plugin does. Sent with the query it could come before that is begun, and count for nothing.
            if (x.rows) p.stdin.write('NEXT\n')
          }
        })
        let over = false
        const ended = new Promise<void>((ok) =>
          p.on('exit', () => {
            over = true
            ok()
          })
        )
        for (const [op, ...f] of [['OPEN', `jdbc:hsqldb:file:${join(dir, 'late')};hsqldb.lock_file=false`, '', 'SA', '', '0'], ...asked]) {
          const n = said.filter((x) => x.done || x.error).length
          p.stdin.write(`${[op, ...f.map((x) => Buffer.from(x).toString('base64'))].join(' ')}\n`)
          while (said.filter((x) => x.done || x.error).length === n) {
            assert.ok(!over, 'it ended without an answer')
            await new Promise((ok) => setTimeout(ok, 20))
          }
        }
        p.stdin.end()
        await ended
        return said
      }
    await bridge(['RUN', 'create table t(a int)', '0'], ['RUN', 'insert into t values (1)', '0'])
    const l = await bridge(['RUN', 'select count(*) from t', '0'])
    assert.deepEqual(l.find((x) => x.rows)?.rows, [['1']], JSON.stringify(l))
  })
})
