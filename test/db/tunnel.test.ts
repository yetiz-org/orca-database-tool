import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { DataSource, DbKind } from '../../src/shared/types.ts'
import { downloadJars, jarPath } from '../../src/worker/drivers/jdbc.ts'
import { start } from '../host.ts'
import { PW, at, connect } from './env.ts'
const s = at('ssh', 2222),
  base = {
    kind: 'postgres' as const,
    host: 'odbt-postgres',
    port: 5432,
    user: 'postgres',
    ssh: { enabled: true, host: s.host, port: s.port, user: 'tunnel', auth: 'password' as const }
  }
test('SSH tunnel: works, shares, remembers the host key and refuses a changed one', async () => {
  const h = await connect(base)
  try {
    await h.m['ds.save']({ source: (await h.m.hello()).sources[0]!, secrets: { password: PW, sshPassword: PW } })
    assert.deepEqual(await h.rows('select 1'), [[1]])
    const slow = await h.m['exec.start']({ ds: h.ds, session: 'x', maxRows: 1, statements: [{ text: 'select pg_sleep(20)' }] })
    await new Promise((r) => setTimeout(r, 700))
    await h.m['job.cancel']({ id: slow })
    assert.match((await h.wait(slow)).statements[0]!.error!, /Cancelled/)
    const keys = h.host.data.get('sshHosts') as Record<string, string>,
      where = `${s.host}:${s.port}`
    assert.match(keys[where]!, /^SHA256:/)
    h.host.data.set('sshHosts', { [where]: 'SHA256:other' })
    await h.m['ds.disconnect']({ id: h.ds })
    await new Promise((r) => setTimeout(r, 500))
    await assert.rejects(h.m['tree.schemas']({ ds: h.ds }), /host key/)
    // Turned on for the source, the same connection goes through and leaves what was remembered alone; turned off, it is refused again.
    const src = (await h.m.hello()).sources[0]!
    await h.m['ds.save']({ source: { ...src, ssh: { ...src.ssh!, ignoreHostKey: true } } })
    assert.ok((await h.m['tree.schemas']({ ds: h.ds })).length)
    assert.deepEqual(h.host.data.get('sshHosts'), { [where]: 'SHA256:other' })
    await h.m['ds.save']({ source: src })
    await assert.rejects(h.m['tree.schemas']({ ds: h.ds }), /host key/)
    await h.m['ds.forgetHost']({ host: where })
    assert.ok((await h.m['tree.schemas']({ ds: h.ds })).length)
    await assert.rejects(
      h.m['ds.test']({ source: { ...(await h.m.hello()).sources[0]!, id: 'new' }, secrets: { password: PW, sshPassword: 'wrong' } }),
      /SSH/
    )
  } finally {
    await h.service.stop()
  }
})

const ssh = (auth: 'password' | 'key' | 'agent', keyPath?: string) => ({ ...base.ssh, auth, ...(keyPath ? { keyPath } : {}) })
type Src = Partial<DataSource> & { kind: DbKind }
/** Opens a source through SSH and asks it something, then checks that a tunnel carried it. */
async function through(
  source: Src,
  sql: string,
  password: string | undefined,
  secrets: { sshPassword?: string; sshPassphrase?: string } = { sshPassword: PW }
): Promise<unknown[][]> {
  const h = await start()
  try {
    await h.m['ds.save']({
      source: { id: 'a', name: 'a', ...source } as DataSource,
      secrets: { ...(password ? { password } : {}), ...secrets }
    })
    assert.ok((await h.m['tree.schemas']({ ds: 'a' })).length)
    const s = await h.wait(await h.m['exec.start']({ ds: 'a', session: 's', maxRows: 5, statements: [{ text: sql }] })),
      r = s.statements[0]!
    assert.equal(r.error ?? s.error, undefined)
    assert.ok((h.service.sessions.tunnels as any).map.size > 0, 'no tunnel')
    const rows = r.result ? (await h.m['result.page']({ id: r.result.id, offset: 0, limit: 5 })).rows : []
    await h.m['ds.disconnect']({ id: 'a' })
    await new Promise((ok) => setTimeout(ok, 300))
    assert.equal((h.service.sessions.tunnels as any).map.size, 0, 'the tunnel closes with its last connection')
    return rows
  } finally {
    await h.service.stop()
  }
}
// Seen from the SSH host, which reaches the databases by name.
const EACH: [Src, string, string?][] = [
  [{ kind: 'postgres', host: 'odbt-postgres', port: 5432, user: 'postgres', ssl: { mode: 'prefer' } }, 'select 1', PW],
  [{ kind: 'cockroachdb', host: 'odbt-cockroach', port: 26257, user: 'root' }, 'select 1'],
  [{ kind: 'mysql', host: 'odbt-mysql', port: 3306, user: 'root', ssl: { mode: 'require' } }, 'select 1', PW],
  [{ kind: 'mariadb', host: 'odbt-mariadb', port: 3306, user: 'root', ssl: { mode: 'prefer' } }, 'select 1', PW],
  [{ kind: 'sqlserver', host: 'odbt-mssql', port: 1433, user: 'sa', ssl: { mode: 'require' } }, 'select 1', PW],
  [{ kind: 'oracle', host: 'odbt-oracle', port: 1521, user: 'system', database: 'FREEPDB1' }, 'select 1 from dual', PW],
  [{ kind: 'clickhouse', host: 'odbt-clickhouse', port: 8123, user: 'default' }, 'select 1', PW],
  [{ kind: 'mongodb', host: 'odbt-mongo', port: 27017, user: 'root' }, 'show dbs', PW],
  [{ kind: 'redis', host: 'odbt-redis', port: 6379 }, 'PING', PW],
  [{ kind: 'cassandra', host: 'odbt-cassandra', port: 9042 }, 'select release_version from system.local'],
  [{ kind: 'couchbase', host: 'odbt-couchbase', port: 8093, user: 'admin' }, 'select 1', PW]
]
for (const [source, sql, password] of EACH)
  test(`${source.kind} through SSH`, async () => {
    assert.ok((await through({ ...source, ssh: ssh('password') }, sql, password)).length)
  })
test('a JDBC database through SSH', async () => {
  const jar = jarPath('com/h2database/h2/2.3.232/h2-2.3.232.jar'),
    dir = mkdtempSync(join(tmpdir(), 'odbt-h2-')),
    java = process.env['JAVA_HOME'] ? join(process.env['JAVA_HOME'], 'bin/java') : 'java'
  if (!existsSync(jar)) await downloadJars('h2', () => {})
  const h2 = spawn(
    java,
    ['-cp', jar, 'org.h2.tools.Server', '-tcp', '-tcpAllowOthers', '-tcpPort', '19092', '-ifNotExists', '-baseDir', dir],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  )
  try {
    await new Promise((ok) => h2.stdout.once('data', ok))
    const url = `jdbc:h2:tcp://${process.env['ODBT_HERE'] ?? hostname()}:19092/./t`
    assert.deepEqual(
      await through({ kind: 'jdbc', user: 'sa', jdbc: { preset: 'h2', url }, ssh: ssh('password') }, 'select 1', undefined),
      [[1]]
    )
    await assert.rejects(
      through({ kind: 'jdbc', jdbc: { preset: 'h2', url: 'jdbc:h2:mem:x' }, ssh: ssh('password') }, 'select 1', undefined),
      /host and the port/
    )
  } finally {
    h2.kill()
    rmSync(dir, { recursive: true, force: true })
  }
})
test('signing in with a key, a key with a passphrase, and an agent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'odbt-key-')),
    key = (n: string, pass: string, type = 'ed25519') => {
      execFileSync('ssh-keygen', ['-q', '-t', type, '-N', pass, '-C', 'odbt', '-f', join(dir, n)])
      return join(dir, n)
    }
  const plain = key('plain', ''),
    locked = key('locked', 'open sesame'),
    rsa = key('rsa', '', 'rsa'),
    other = key('other', '')
  execFileSync('docker', ['exec', '-i', 'odbt-ssh', 'sh', '-c', 'cat > /config/.ssh/authorized_keys'], {
    input: [plain, locked, rsa].map((k) => readFileSync(`${k}.pub`, 'utf8')).join('')
  })
  const pg: Src = { kind: 'postgres', host: 'odbt-postgres', port: 5432, user: 'postgres' },
    sock = join(dir, 'agent'),
    agent = spawn('ssh-agent', ['-D', '-a', sock], { stdio: 'ignore' }),
    before = process.env['SSH_AUTH_SOCK']
  try {
    for (const k of [plain, rsa]) assert.deepEqual(await through({ ...pg, ssh: ssh('key', k) }, 'select 1', PW, {}), [[1]])
    assert.deepEqual(await through({ ...pg, ssh: ssh('key', locked) }, 'select 1', PW, { sshPassphrase: 'open sesame' }), [[1]])
    for (const [k, secrets] of [
      [locked, {}],
      [locked, { sshPassphrase: 'no' }],
      [other, {}],
      [join(dir, 'missing'), {}]
    ] as const)
      await assert.rejects(through({ ...pg, ssh: ssh('key', k) }, 'select 1', PW, secrets), /SSH/)
    for (let n = 0; !existsSync(sock) && n < 50; n++) await new Promise((ok) => setTimeout(ok, 50))
    execFileSync('ssh-add', ['-q', plain], { env: { ...process.env, SSH_AUTH_SOCK: sock } })
    process.env['SSH_AUTH_SOCK'] = sock
    assert.deepEqual(await through({ ...pg, ssh: ssh('agent') }, 'select 1', PW, {}), [[1]])
  } finally {
    if (before === undefined) delete process.env['SSH_AUTH_SOCK']
    else process.env['SSH_AUTH_SOCK'] = before
    agent.kill()
    execFileSync('docker', ['exec', 'odbt-ssh', 'sh', '-c', ': > /config/.ssh/authorized_keys'])
    rmSync(dir, { recursive: true, force: true })
  }
})
test('an SSH connection that drops is made again', async () => {
  const h = await connect({ ...base, ssh: ssh('password') })
  try {
    await h.m['ds.save']({ source: (await h.m.hello()).sources[0]!, secrets: { password: PW, sshPassword: PW } })
    assert.deepEqual(await h.rows('select 1'), [[1]])
    const e = [...(h.service.sessions.tunnels as any).map.values()][0],
      job = await h.m['exec.start']({ ds: h.ds, session: 'x', maxRows: 1, statements: [{ text: 'select pg_sleep(20)' }] })
    await new Promise((ok) => setTimeout(ok, 500))
    ;(await e.tunnel).close()
    const s = await h.wait(job)
    assert.ok(s.statements[0]!.error ?? s.error)
    await new Promise((ok) => setTimeout(ok, 200))
    assert.deepEqual(await h.rows('select 1'), [[1]])
  } finally {
    await h.service.stop()
  }
})

test('small questions through SSH are answered without waiting', async () => {
  const h = await connect(base)
  try {
    await h.m['ds.save']({ source: (await h.m.hello()).sources[0]!, secrets: { password: PW, sshPassword: PW } })
    await h.rows('select 1')
    const ms: number[] = []
    for (let i = 0; i < 15; i++) {
      const t = performance.now()
      await h.m['data.count']({ ds: h.ds, ref: { schema: 'pg_catalog', name: 'pg_database', kind: 'table' }, where: 'true' })
      ms.push(performance.now() - t)
    }
    const mid = ms.sort((a, b) => a - b)[7]!
    assert.ok(mid < 35, `half of them took over ${mid.toFixed(0)} ms`)
  } finally {
    await h.service.stop()
  }
})
test('a database the SSH host cannot reach is named', async () => {
  for (const [port, host] of [
    [5999, 'odbt-postgres'],
    [5432, 'no-such-host.invalid']
  ] as const) {
    const h = await connect({ ...base, host, port })
    try {
      await h.m['ds.save']({ source: (await h.m.hello()).sources[0]!, secrets: { password: PW, sshPassword: PW } })
      await assert.rejects(h.m['tree.schemas']({ ds: h.ds }), new RegExp(`cannot reach the database at ${host}:${port}`))
    } finally {
      await h.service.stop()
    }
  }
})
