import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isNamed, machineOf, seatOf } from '../../src/worker/machine.ts'
import { orca, paired as server } from '../orca-cli.ts'

const names = (id: string, machineName: string, platform = 'linux') => ({ [`host name --environment ${id}`]: { machineName, platform } })

test('the paired server that has the project is the machine, and says where it is', async () => {
  orca({
    'environment list': {
      environments: [server('a', 'ws://192.0.2.1:6768'), server('b', 'wss://[2001:db8::1]:6768', { hostPlatform: 'win32' })]
    },
    'repo show --repo id:p --environment b': { repo: {} },
    'worktree show --worktree folder:f --environment a': { worktree: {} },
    'repo show --repo id:both --environment a': { repo: {} },
    'repo show --repo id:both --environment b': { repo: {} },
    ...names('a', 'alpha', 'darwin')
  })
  assert.deepEqual(await machineOf('p'), { id: 'b', name: 'The b', address: '2001:db8::1', platform: 'win32' })
  const a = { id: 'a', name: 'The a', address: '192.0.2.1', self: 'alpha', platform: 'darwin' }
  assert.deepEqual(await machineOf('folder:f'), a)
  assert.deepEqual(await machineOf('runtime:a'), a)
  assert.deepEqual(await machineOf('offline now', 'a'), a, 'one that was found stays')
  assert.equal(await machineOf('nobody has it'), undefined)
  assert.equal(await machineOf('both'), undefined, 'two that have it cannot be told apart')
})
test('an SSH host of Orca is named as Orca names it, also when it leads to a server', async () => {
  orca({
    'environment list': {
      environments: [server('a', 'ws://127.0.0.1:7000', { connectionDependency: 'ssh-tunnel', sshAccess: { sshTargetId: 't1' } })]
    },
    'host list': { hosts: [{ kind: 'ssh', id: 't1', name: 'box' }] },
    ...names('a', 'me'),
    ...names('local', 'me')
  })
  assert.deepEqual(await machineOf('ssh:t1'), { id: 'ssh:t1', name: 'box', ssh: 'box' })
  assert.equal(await machineOf('ssh:t2'), undefined)
  assert.deepEqual(await machineOf('runtime:a'), { id: 'a', name: 'The a', ssh: 'box', self: 'me', platform: 'linux' })
})
test('a server on this computer is this computer only under its name and system', async () => {
  const at = async (name: string, platform?: string) => {
    orca({
      'environment list': { environments: [server('a', 'ws://127.0.0.1:7000')] },
      ...names('a', name, platform),
      ...names('local', 'me')
    })
    return !!(await machineOf('runtime:a'))!.here
  }
  assert.deepEqual([await at('me'), await at('container'), await at('me', 'win32')], [true, false, false])
})
test('without the command nothing is found', async () => {
  process.env['ORCA_APP_RESOURCES_PATH'] = '/nowhere'
  await assert.rejects(machineOf('p'), /The orca command gave no answer \(ENOENT\)/)
})
test('a machine goes by its name, with or without a domain', () => {
  assert.ok(isNamed('Alpha', ['alpha.local']) && isNamed('alpha.example.com', ['alpha']) && isNamed('My Mac', ['x.local', 'My Mac']))
  assert.ok(!isNamed('web.prod', ['web.stage']) && !isNamed('alpha', ['alphabet']) && !isNamed('alpha', []))
  assert.ok(!isNamed('localhost', ['localhost']))
})
test('a terminal is opened in the workspace of the project, or in any other one there', async () => {
  const list = (o: object[]) => ({ worktrees: o }),
    env = '--environment a'
  orca({
    [`worktree list ${env} --repo id:p`]: list([{ id: 'p::/x', hostId: 'local' }]),
    [`worktree list ${env} --repo id:hidden`]: list([]),
    [`worktree list ${env}`]: list([{ id: 'q::/y', hostId: 'local' }]),
    'worktree list': list([
      { id: 'l::/here', hostId: 'local' },
      { id: 's::/z', hostId: 'ssh:t' }
    ])
  })
  const at = async (id: string, place: string) => {
    const { on, workspace } = await seatOf({ id, name: 'box' }, place)
    return [...on, workspace].join(' ')
  }
  assert.equal(await at('a', 'p'), `${env} id:p::/x`)
  assert.equal(await at('a', 'hidden'), `${env} id:q::/y`)
  assert.equal(await at('a', 'runtime:a'), `${env} id:q::/y`)
  assert.equal(await at('a', 'folder:f'), `${env} folder:f`)
  assert.equal(await at('ssh:t', 'ssh:t'), 'id:s::/z', 'not one of this computer')
  await assert.rejects(at('ssh:u', 'ssh:u'), /box has no workspace/)
})
