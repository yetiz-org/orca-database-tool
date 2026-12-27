import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, test } from 'node:test'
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
test('after a commit that is refused, what runs next is committed again', async () => {
  const h = await start(),
    source = {
      id: 'dc',
      name: 'dc',
      kind: 'jdbc' as const,
      jdbc: { preset: 'derby', url: `jdbc:derby:${join(dir, 'refused')};create=true` }
    }
  await h.m['ds.save']({ source })
  const run = async (sql: string, session = 's') => {
      const s = await h.wait(await h.m['exec.start']({ ds: 'dc', session, maxRows: 9, statements: [{ text: sql }] })),
        x = s.statements[0]
      if (s.error || !x || x.error) throw new Error(s.error ?? x?.error ?? 'nothing ran')
      return x
    },
    state = () => h.m['session.state']({ ds: 'dc', session: 's' }),
    count = async () => {
      const x = await run('select count(*) from t', 'other')
      return String((await h.m['result.page']({ id: x.result!.id, offset: 0, limit: 1 })).rows[0]![0])
    }
  try {
    await run('create table p(id int primary key)')
    await run('create table t(p int constraint f references p deferrable initially deferred)')
    await h.m['tx.mode']({ ds: 'dc', session: 's', mode: 'manual' })
    await run('insert into t values (7)')
    await assert.rejects(h.m['tx.finish']({ ds: 'dc', session: 's', how: 'commit' }), /constraint/i)
    assert.equal((await state()).inTx, false)
    await h.m['tx.mode']({ ds: 'dc', session: 's', mode: 'auto' })
    await run('insert into p values (1)')
    await run('insert into t values (1)')
    // Seen from a connection of its own, after the one that wrote it is closed.
    await h.m['session.close']({ session: 's' })
    await h.m['session.close']({ session: 'other' })
    await new Promise((ok) => setTimeout(ok, 2500))
    assert.equal(await count(), '1')
  } finally {
    await h.service.stop()
  }
})
