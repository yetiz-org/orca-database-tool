import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { DataSource } from '../../src/shared/types.ts'
import { start } from '../host.ts'
import { PW, at } from './env.ts'
import { config, home, key, server } from './ssh-server.ts'

async function ask(
  alias: string,
  secrets: { sshPassword?: string; sshPassphrase?: string } = {},
  target = at('postgres', 5432),
  ignoreHostKey = false
): Promise<{ rows: unknown; hosts: Record<string, string> }> {
  const h = await start()
  try {
    await h.m['ds.save']({
      source: {
        id: 'a',
        name: 'a',
        kind: 'postgres',
        ...target,
        user: 'postgres',
        ssh: { enabled: true, host: '', port: 22, user: '', auth: 'key', alias, ...(ignoreHostKey ? { ignoreHostKey } : {}) }
      } as DataSource,
      secrets: { password: PW, ...secrets }
    })
    await h.m['tree.schemas']({ ds: 'a' })
    const s = await h.wait(await h.m['exec.start']({ ds: 'a', session: 's', maxRows: 1, statements: [{ text: 'select 41 + 1' }] })),
      r = s.statements[0]!
    assert.equal(r.error, undefined)
    return {
      rows: (await h.m['result.page']({ id: r.result!.id, offset: 0, limit: 1 })).rows,
      hosts: (h.host.data.get('sshHosts') as Record<string, string>) ?? {}
    }
  } finally {
    await h.service.stop()
  }
}

test('a host picked from ~/.ssh/config: its key, a jump host, and who sees the password', async () => {
  const k1 = key('jump_key'),
    a = await server({ key: k1 }),
    b = await server({ password: 'last only' })
  config(
    `Host jump\n  HostName 127.0.0.1\n  Port ${a.port}\n  User hop\n  IdentityFile ~/.ssh/jump_key\nHost inner\n  HostName 127.0.0.1\n  Port ${b.port}\n  User deep\n  ProxyJump jump\nHost direct\n  HostName 127.0.0.1\n  Port ${a.port}\n  User hop\n  IdentityFile ~/.ssh/jump_key\n`
  )
  const h = await start()
  assert.deepEqual(
    (await h.m['ssh.hosts']()).map((x) => [x.alias, x.user, x.port, x.jump]),
    [
      ['jump', 'hop', a.port, []],
      ['inner', 'deep', b.port, ['jump']],
      ['direct', 'hop', a.port, []]
    ]
  )
  await h.service.stop()
  assert.deepEqual((await ask('direct')).rows, [[42]])
  const r = await ask('inner', { sshPassword: 'last only' })
  assert.deepEqual(r.rows, [[42]])
  assert.deepEqual(Object.keys(r.hosts).sort(), [`127.0.0.1:${a.port}`, `127.0.0.1:${b.port}`].sort())
  assert.ok(a.forwards.includes(`127.0.0.1:${b.port}`))
  assert.ok(b.forwards.some((x) => x.endsWith(':5432') || process.env['ODBT_NETWORK'] === undefined))
  assert.ok(!a.tries.join().includes('last only'), 'the jump host never saw the password')
  await assert.rejects(ask('inner'), /SSH/)
})
test('passphrases, the agent, and keys that cannot be used', async () => {
  const k = key('locked', 'sesame'),
    s = await server({ key: k }),
    extra = key('extra')
  config(
    `Host locked\n  HostName 127.0.0.1\n  Port ${s.port}\n  User u\n  IdentityFile ~/.ssh/locked\n  IdentitiesOnly yes\nHost missing\n  HostName 127.0.0.1\n  Port ${s.port}\n  IdentityFile ~/.ssh/nope\n`
  )
  assert.ok(extra)
  assert.deepEqual((await ask('locked', { sshPassphrase: 'sesame' })).rows, [[42]])
  await assert.rejects(ask('locked'), /locked needs a passphrase/)
  await assert.rejects(ask('locked', { sshPassphrase: 'x' }), /locked needs another passphrase/)
  await assert.rejects(ask('missing'), /nope was not found/)
  const sock = join(home, 'agent'),
    agent = spawn('ssh-agent', ['-D', '-a', sock], { stdio: 'ignore' })
  try {
    for (let n = 0; !existsSync(sock) && n < 50; n++) await new Promise((ok) => setTimeout(ok, 50))
    writeFileSync(join(home, 'askpass'), '#!/bin/sh\necho sesame\n', { mode: 0o700 })
    const env = { ...process.env, SSH_AUTH_SOCK: sock, SSH_ASKPASS: join(home, 'askpass'), SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'x' }
    execFileSync('ssh-add', ['-q', join(home, '.ssh/extra'), join(home, '.ssh/locked')], { env, stdio: 'ignore' })
    process.env['SSH_AUTH_SOCK'] = sock
    s.tries.length = 0
    assert.deepEqual((await ask('locked')).rows, [[42]], 'the agent holds the locked key')
    assert.equal(new Set(s.tries.filter((x) => x.includes('publickey'))).size, 1)
  } finally {
    delete process.env['SSH_AUTH_SOCK']
    agent.kill()
  }
})
test('what cannot work says why; known_hosts decides first', async () => {
  const k = key('plain'),
    s = await server({ key: k }),
    t = await server({ key: k }),
    base = (n: string, more = '', port = s.port) =>
      `Host ${n}\n  HostName 127.0.0.1\n  Port ${port}\n  User u\n  IdentityFile ~/.ssh/plain\n${more}`
  config(
    base('good') +
      base('cmd', '  ProxyCommand nc %h %p\n') +
      base('loop', '  ProxyJump pool\n') +
      base('pool', '  ProxyJump loop\n') +
      base('dead', '  ProxyJump good\n', 1) +
      base('chain', '  ProxyJump u@127.0.0.1:' + s.port + '\n', t.port)
  )
  await assert.rejects(ask('cmd'), /ProxyCommand/)
  await assert.rejects(ask('loop'), /circle/)
  await assert.rejects(ask('dead'), /cannot reach|SSH/)
  writeFileSync(join(home, '.ssh/id_ed25519'), readFileSync(join(home, '.ssh/plain')), { mode: 0o600 })
  assert.deepEqual((await ask('chain')).rows, [[42]], 'user@host:port as the jump, with the default key')
  writeFileSync(join(home, '.ssh/known_hosts'), s.line)
  const r = await ask('good')
  assert.deepEqual([r.rows, r.hosts], [[[42]], {}])
  writeFileSync(join(home, '.ssh/known_hosts'), t.line.replace(`:${t.port}`, `:${s.port}`))
  await assert.rejects(ask('good'), /does not match ~\/\.ssh\/known_hosts/)
})

test('known_hosts with another kind of key: that one is asked for, and nothing is sent to a host without it', async () => {
  const real = await server({ password: 'pw', rsa: true }),
    fake = await server({ password: 'pw' }),
    other = await server({ password: 'pw', rsa: true }),
    use = (s: { port: number }) => config(`Host h\n  HostName 127.0.0.1\n  Port ${s.port}\n  User u\n`),
    known = (l: string) => writeFileSync(join(home, '.ssh/known_hosts'), l)
  use(real)
  known(real.rsaLine)
  const r = await ask('h', { sshPassword: 'pw' })
  assert.deepEqual([r.rows, r.hosts], [[[42]], {}], 'the right RSA key')
  known(other.rsaLine.replace(`:${other.port}`, `:${real.port}`))
  real.tries.length = 0
  await assert.rejects(ask('h', { sshPassword: 'pw' }), /does not match/)
  assert.deepEqual(real.tries, [])
  use(fake)
  known(real.rsaLine.replace(`:${real.port}`, `:${fake.port}`))
  await assert.rejects(ask('h', { sshPassword: 'pw' }), /does not match/)
  assert.deepEqual(fake.tries, [], 'the password stays here')
})

test('ignoring host keys: any key will do, on every host of the way, and none is remembered', async () => {
  const jump = await server({ password: 'no', key: key('ign') }),
    end = await server({ password: 'pw' }),
    wrong = await server({ password: 'pw' }),
    known = (l: string) => writeFileSync(join(home, '.ssh/known_hosts'), l),
    as = (l: string, from: { port: number }, to: { port: number }) => l.replace(`:${from.port}`, `:${to.port}`)
  config(
    `Host j\n  HostName 127.0.0.1\n  Port ${jump.port}\n  User u\n  IdentityFile ~/.ssh/ign\nHost e\n  HostName 127.0.0.1\n  Port ${end.port}\n  User u\n  ProxyJump j\n  StrictHostKeyChecking no\n`
  )
  known(as(wrong.line, wrong, jump) + as(wrong.line, wrong, end))
  await assert.rejects(ask('e', { sshPassword: 'pw' }), /does not match/, 'checked unless told otherwise, whatever the config says')
  const r = await ask('e', { sshPassword: 'pw' }, undefined, true)
  assert.deepEqual([r.rows, r.hosts], [[[42]], {}])
  known(`@revoked ${end.line}`)
  end.tries.length = 0
  await assert.rejects(ask('e', { sshPassword: 'pw' }, undefined, true), /revoked/)
  assert.deepEqual(end.tries, [])
  const h = await start()
  assert.deepEqual(
    (await h.m['ssh.hosts']()).map((x) => [x.alias, x.ignoreHostKey]),
    [
      ['j', undefined],
      ['e', true]
    ]
  )
  await h.service.stop()
})
