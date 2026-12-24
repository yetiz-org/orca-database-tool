import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setPassword } from '../../src/shared/admin.ts'
import { hostKeyOrder, judgeKey, knownKeys, sshHost, sshHosts } from '../../src/worker/ssh-config.ts'

const home = mkdtempSync(join(tmpdir(), 'odbt-home-')),
  old = process.env['HOME'],
  me = userInfo().username
process.env['HOME'] = home
mkdirSync(join(home, '.ssh/conf.d'), { recursive: true })
after(() => {
  process.env['HOME'] = old
  rmSync(home, { recursive: true, force: true })
})
const config = (text: string, more: Record<string, string> = {}) => {
  writeFileSync(join(home, '.ssh/config'), text)
  for (const [n, t] of Object.entries(more)) writeFileSync(join(home, '.ssh', n), t)
}

test('hosts are read the way ssh reads them', async () => {
  config(
    `# comment
Include conf.d/*.conf
ForwardAgent no
Host bastion jump.example.com
  HostName 10.0.0.1
  User ops
  Port 2222
  IdentityFile ~/.ssh/bastion_ed25519
  IdentityFile "%d/.ssh/with space"
Host db-* !db-old
  ProxyJump bastion
  User = dbadmin
host  db-prod
\tHostName=%h.internal
Host tunnel
  ProxyCommand ssh -W %h:%p bastion # not a comment
Host agent
  IdentityAgent "~/Library/My Agent/agent.sock"
  IdentitiesOnly yes
Match originalhost db-old
  User legacy
Match exec "touch /tmp/never"
  User never
Host *
  User fallback
  IdentityFile ~/.ssh/id_ed25519
`,
    { 'conf.d/work.conf': 'Host work\n  HostName work.example.com\n  User worker\n', 'conf.d/skip.txt': 'Host skipped\n' }
  )
  const by = Object.fromEntries((await sshHosts()).map((h) => [h.alias, h]))
  assert.deepEqual(Object.keys(by).sort(), ['agent', 'bastion', 'db-prod', 'jump.example.com', 'tunnel', 'work'])
  assert.deepEqual(by['bastion'], {
    alias: 'bastion',
    host: '10.0.0.1',
    port: 2222,
    user: 'ops',
    keys: ['bastion_ed25519', 'with space', 'id_ed25519'].map((k) => join(home, '.ssh', k)),
    keysOnly: false,
    jump: []
  })
  assert.deepEqual([by['db-prod']!.host, by['db-prod']!.user, by['db-prod']!.jump], ['db-prod.internal', 'dbadmin', ['bastion']])
  assert.deepEqual([by['work']!.host, by['work']!.user], ['work.example.com', 'worker'])
  assert.equal(by['tunnel']!.proxyCommand, 'ssh -W %h:%p bastion # not a comment')
  assert.equal(by['agent']!.agent, join(home, 'Library/My Agent/agent.sock'))
  assert.equal(by['agent']!.keysOnly, true)
  const o = await sshHost('db-old')
  assert.deepEqual([o.user, o.jump, o.host], ['legacy', [], 'db-old'])
})
test('no file, an empty one, and settings that end with the included file', async () => {
  rmSync(join(home, '.ssh/config'))
  assert.deepEqual(await sshHosts(), [])
  assert.deepEqual([(await sshHost('x')).user, (await sshHost('x')).port], [me, 22])
  config('Include one\nUser everyone\nHost a\n  ProxyJump none\n  IdentityAgent none\nHost *\n  ProxyJump b\n', {
    one: 'Host other\n  Port 1\n'
  })
  const a = await sshHost('a')
  assert.deepEqual([a.user, a.port, a.jump, a.agent], ['everyone', 22, [], ''])
  assert.deepEqual((await sshHost('zzz')).jump, ['b'])
  assert.equal((await sshHost('a')).noKeys, undefined)
  config('Host a\n  IdentityFile none\n')
  assert.deepEqual([(await sshHost('a')).noKeys, (await sshHost('a')).keys], [true, []])
})
test('known_hosts: plain, with a port, hashed, changed, revoked', async () => {
  const key = (type: string, body: string) => {
      const t = Buffer.from(type),
        l = Buffer.alloc(4)
      l.writeUInt32BE(t.length)
      return Buffer.concat([l, t, Buffer.from(body)])
    },
    A = key('ssh-ed25519', 'aaaa'),
    B = key('ssh-ed25519', 'bbbb'),
    R = key('ssh-rsa', 'rrrr'),
    file = join(home, 'kh'),
    salt = Buffer.from('0123456789abcdefghij')
  const line = (names: string, k: Buffer) => `${names} ${k.subarray(4, 4 + k.readUInt32BE(0))} ${k.toString('base64')}\n`
  writeFileSync(
    file,
    `# x\n${line('plain,10.0.0.9', A)}${line('[far]:2222', A)}${line(`|1|${salt.toString('base64')}|${createHmac('sha1', salt).update('hidden').digest('base64')}`, A)}@revoked ${line('bad', B)}${line('*.corp', A)}`
  )
  const see = (h: string, p: number, k: Buffer) => knownKeys(h, p, file).then((l) => judgeKey(k, l))
  assert.deepEqual(
    await Promise.all([
      see('plain', 22, A),
      see('10.0.0.9', 22, A),
      see('far', 2222, A),
      see('far', 22, A),
      see('hidden', 22, A),
      see('db.corp', 22, A)
    ]),
    ['ok', 'ok', 'ok', undefined, 'ok', 'ok']
  )
  assert.deepEqual([await see('plain', 0, A), await see('plain', 0, B)], ['ok', 'changed'], 'an alias has no port')
  assert.deepEqual(
    await Promise.all([
      see('plain', 22, B),
      see('hidden', 22, B),
      see('bad', 22, B),
      see('plain', 22, R),
      see('new', 22, A),
      knownKeys('x', 22, join(home, 'nope'))
    ]),
    ['changed', 'changed', 'changed', 'changed', undefined, []]
  )
  // The kinds on file are asked for first, so that a server cannot get around them with another one.
  assert.deepEqual(hostKeyOrder([{ type: 'ssh-rsa', revoked: false }]).slice(0, 4), [
    'rsa-sha2-512',
    'rsa-sha2-256',
    'ssh-rsa',
    'ssh-ed25519'
  ])
  assert.equal(hostKeyOrder([])[0], 'ssh-ed25519')
})

test('HostKeyAlias is read, and an Oracle password cannot hold what its quotes cannot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'odbt-alias-')),
    file = join(dir, 'config')
  writeFileSync(file, 'Host a\n  HostName 10.0.0.1\n  HostKeyAlias bastion-%n\nHost b\n  HostName 10.0.0.2\n')
  try {
    assert.equal((await sshHost('a', file)).keyAlias, 'bastion-a')
    assert.equal((await sshHost('b', file)).keyAlias, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  for (const p of ['a"b', 'a\0b']) assert.throws(() => setPassword('oracle', { name: 'U' }, p), /cannot contain/)
})

test('an Include counts only where it stands, and host names keep their case', async () => {
  config('Host zzz\n  Include in1\nHost a B\n  Port 7\n', { in1: 'Host a\n  User fromin1\nHost only-here\n  Port 9\n' })
  assert.deepEqual(
    [(await sshHost('a')).user, (await sshHost('a')).port, (await sshHost('b')).port, (await sshHost('B')).port],
    [me, 7, 22, 7]
  )
  assert.deepEqual((await sshHosts()).map((h) => h.alias).sort(), ['B', 'a', 'zzz'])
})
