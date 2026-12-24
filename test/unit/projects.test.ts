import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { DataSource, Project } from '../../src/shared/types.ts'
import { baseId, idAt, onLoopback, placeIn } from '../../src/shared/places.ts'
import { rebased } from '../../src/shared/rebase.ts'
import { Projects, repoName, repoOf } from '../../src/worker/projects.ts'

/** Projects of this computer. */
const here_ = (...l: Project[]) => l.map((project) => ({ project, place: '' }))

test('a remote has one name, and nothing in it that signs in', () => {
  const same = [
    'https://git.example.com/Org/shop.git',
    'https://me:s3cret@git.example.com/org/shop',
    'https://s3cret@git.example.com:8443/org/shop.git/',
    'git@git.example.com:org/shop.git',
    'git.example.com:org/shop',
    'ssh://git@git.example.com:2222/org/shop.git?x=s3cret#s3cret'
  ]
  assert.deepEqual([...new Set(same.map(repoName))], ['git.example.com/org/shop'])
  for (const x of ['/srv/shop.git', '../shop', 'C:\\src\\shop', 'C:/src/shop', 'file:///srv/shop', '', 'https://git.example.com/'])
    assert.equal(repoName(x), undefined, x)
  // A password nobody escaped.
  for (const x of [
    'https://me:s3/cret@git.example.com/org/shop',
    'https://s3/cret@git.example.com/shop',
    'https://me:s3@cret@git.example.com/shop'
  ])
    assert.ok(!/s3|cret(?!@)/.test(repoName(x) ?? ''), `${x} → ${repoName(x)}`)
})
test('the remote of a folder, of a worktree, and of none', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'odbt-'))
  try {
    const main = join(dir, 'main'),
      tree = join(dir, 'tree')
    await mkdir(join(main, '.git/worktrees/tree'), { recursive: true })
    await mkdir(tree)
    await writeFile(
      join(main, '.git/config'),
      '[core]\n\tbare = false\n[remote "up"]\n\turl = https://git.example.com/up/shop\n[remote "origin"]\n\turl = "git@git.example.com:org/shop.git"\n\tfetch = +refs/*\n[branch "main"]\n\tremote = up\n'
    )
    await writeFile(join(main, '.git/worktrees/tree/commondir'), '../..\n')
    await writeFile(join(tree, '.git'), `gitdir: ${join(main, '.git/worktrees/tree')}\n`)
    assert.deepEqual(await Promise.all([main, tree, dir, '/nowhere'].map(repoOf)), [
      'git.example.com/org/shop',
      'git.example.com/org/shop',
      undefined,
      undefined
    ])
  } finally {
    await rm(dir, { recursive: true })
  }
})
test('which project here one of another computer is', () => {
  const s = (...projects: { key: string; name: string; git?: string }[]): DataSource => ({ id: 's', name: 's', kind: 'sqlite', projects }),
    there = { key: 'T', name: 'shop', git: 'h/shop' },
    here = { key: 'H', name: 'my shop', git: 'h/shop' },
    p = new Projects()
  assert.deepEqual(p.shown(s(there)), s(there), 'nothing is known yet')
  p.see(here_(here))
  assert.deepEqual(p.shown(s(there)), s(here))
  assert.deepEqual(p.stored(s(here), [there]), s(there), 'the other computer still finds it')
  assert.deepEqual(p.shown(s(there, here)), s(here), 'once')
  const clone = { ...there, key: 'U', name: 'clone' }
  assert.deepEqual(p.stored(p.shown(s(there, clone)), [there, clone]), s(there, clone), 'both of theirs stay, though they are one here')
  assert.deepEqual(p.stored(s(), [there, clone]), s())
  // Of two with the same remote, the name tells, and otherwise nobody but the person.
  const two = new Projects(),
    other = { ...here, key: 'I', name: 'their shop' }
  two.see(here_(here, other))
  assert.deepEqual(two.shown(s(there)), s(there))
  assert.deepEqual([two.twins(here, [s(there)]), two.twins(other, [s(there)])], [[there], [there]])
  two.answer('T', 'H', false)
  assert.deepEqual(two.shown(s(there)), s(other), 'one is left')
  two.answer('T', 'I', false)
  assert.deepEqual([two.shown(s(there)), two.twins(other, [s(there)])], [s(there), []])
  two.answer('T', 'H', true)
  assert.deepEqual(two.shown(s(there)), s(here))
  const named = new Projects()
  named.see(here_(here, { ...here, key: 'J', name: 'shop' }))
  assert.equal(named.here(there).key, 'J')
  // One both have open stays what it is.
  p.see(here_({ ...there, name: 'clone' }))
  assert.deepEqual(p.shown(s(there)), s(there))

  const q = new Projects()
  q.see(here_({ key: 'H', name: 'Notes' }, { key: 'I', name: 'notes' }))
  const theirs = { key: 'T', name: 'notes' }
  assert.deepEqual(q.shown(s(theirs)), s(theirs), 'one of two, but which?')
  assert.deepEqual(q.twins({ key: 'H', name: 'Notes' }, [s(theirs), s(theirs, { key: 'X', name: 'other' })]), [theirs])
  q.answer('T', 'H', true)
  assert.deepEqual(q.twins({ key: 'H', name: 'Notes' }, [s(theirs)]), [])
  assert.deepEqual(q.shown(s(theirs)), s({ key: 'H', name: 'Notes' }))
  assert.deepEqual(q.stored(s({ key: 'H', name: 'Notes' })), s({ key: 'T', name: 'Notes' }), 'a new one goes by the name they share')
  q.said = {}
  q.answer('T', 'H', false)
  assert.deepEqual(q.twins({ key: 'H', name: 'Notes' }, [s(theirs)]), [], 'none of them, and not asked again')
  assert.deepEqual(q.shown(s(theirs)), s(theirs))
})
test('one project on several machines', () => {
  const at = (place: string, key: string, name = 'shop', git?: string) => ({ place, project: { key, name, ...(git ? { git } : {}) } }),
    here = (p: Projects, ...keys: string[]) => keys.map((key) => p.here({ key, name: 'shop' }).key)
  const p = new Projects()
  p.see([at('Y', 'Y')])
  assert.deepEqual(here(p, 'Y', 'X'), ['Y', 'Y'], 'one of a machine that is not in view now')
  p.see([at('X', 'X', 'Shop')])
  assert.deepEqual(here(p, 'Y', 'X'), ['Y', 'Y'], 'the first stays')
  p.see([at('', 'L', 'shop', 'h/shop'), at('', 'B', 'blog')])
  assert.deepEqual(here(p, 'Y', 'X', 'L', 'B'), ['L', 'L', 'L', 'B'], 'the one of this computer comes first')
  assert.deepEqual(p.also({ key: 'Y', name: 'shop' }, []).sort(), ['L', 'X', 'Y'])
  assert.equal(p.here({ key: 'Z', name: 'shop', git: 'h/other' }).key, 'Z', 'another repository')
  assert.equal(p.here({ key: 'folder:1', name: 'shop' }).key, 'folder:1', 'a bot of that name')
  const s = { id: 's', name: 's', kind: 'sqlite', projects: [{ key: 'Y', name: 'shop' }] } as DataSource
  assert.deepEqual(p.stored(p.shown(s), s.projects), s, 'it is kept as it was')
  assert.deepEqual(p.joins({ key: 'Y', name: 'shop' }), { key: 'Y', at: 'L', name: 'shop', now: true })
  assert.equal(p.joins({ key: 'L', name: 'shop' }), undefined)
  p.answer('Y', 'L', false)
  assert.deepEqual([...here(p, 'Y', 'X'), p.joins({ key: 'Y', name: 'shop' })?.now], ['Y', 'L', false])
  p.answer('Y', 'L', true)
  assert.deepEqual(here(p, 'Y'), ['L'])
  // Whichever is seen first after a restart, and in either direction.
  p.answer('Y', 'L', false)
  assert.deepEqual([here(p, 'Y'), p.seen.map((x) => x.key)], [['Y'], ['Y', 'X']])
  const q = new Projects({ Y: ['X'] })
  q.see([at('Y', 'Y'), at('X', 'X')])
  assert.deepEqual(here(q, 'X', 'Y'), ['X', 'Y'])
  // In a synced folder a name may come from another computer.
  q.strict = true
  assert.deepEqual(here(q, 'Z'), ['Z'])
  // Nobody can tell which of two on one machine is meant.
  p.see([at('', 'M')])
  assert.deepEqual(here(p, 'X', 'L', 'M'), ['X', 'L', 'M'])
})
test('localhost is another server on every machine, unless SSH hosts of the source come first', () => {
  const pg = (host?: string, more: Partial<DataSource> = {}) =>
    onLoopback({ id: 's', name: 's', kind: 'postgres', ...(host === undefined ? {} : { host }), ...more })
  for (const x of [
    undefined,
    '',
    'localhost',
    'LOCALHOST.',
    'db.localhost',
    '127.0.0.1',
    '127.1',
    '::1',
    '[::1]',
    '[::1]:5432',
    '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1',
    '0.0.0.0',
    'localhost.localdomain',
    'localhost4',
    'ip6-localhost',
    'ip6-loopback',
    '127.0.0.1.',
    '::1%lo',
    '0:0:0:0:0:ffff:127.0.0.1',
    '0x7f000001',
    '2130706433',
    '0x7f.1',
    '0177.0.0.1',
    '::',
    'a.example.com,localhost:5433'
  ])
    assert.equal(pg(x), true, String(x))
  for (const x of [
    'db.example.com',
    '10.0.0.1',
    'localhost.example.com',
    '128.0.0.1',
    '3232235777',
    '::ffff:10.0.0.1',
    'ip6-gateway',
    'a b',
    'fe80::1',
    '::2',
    'mylocalhost'
  ])
    assert.equal(pg(x), false, x)
  const ssh = { enabled: true, host: 'j', port: 22, user: 'u', auth: 'agent' as const }
  assert.deepEqual([pg('localhost', { ssh }), pg('localhost', { ssh: { ...ssh, enabled: false } })], [false, true])
  const jdbc = (url: string) => onLoopback({ id: 's', name: 's', kind: 'jdbc', jdbc: { url } })
  assert.deepEqual(
    ['jdbc:h2:tcp://localhost:9092/x', 'jdbc:oracle:thin:@127.0.0.1:1521:XE', 'jdbc:x://[::1]:99/x', 'jdbc:x://db.example.com:99/x'].map(
      jdbc
    ),
    [true, true, true, false]
  )
  assert.deepEqual(
    [idAt('a@b', 'c:d'), idAt('a@b', ''), baseId('a@folder:1'), placeIn('a@folder:1'), placeIn('a')],
    ['a@c:d', 'a', 'a', 'folder:1', '']
  )
})
test('changes made on both sides since a common state', () => {
  const base = { name: 'a', host: 'h', ssh: { host: 'j1', user: 'u', port: 22 }, projects: [1], color: 'red' }
  assert.deepEqual(
    rebased({ ...base, name: 'mine', ssh: { ...base.ssh, user: 'me' } }, base, {
      host: 'new',
      name: 'theirs',
      ssh: { port: 22, user: 'u', host: 'j2' },
      projects: [1, 2]
    } as any),
    { name: 'mine', host: 'new', ssh: { host: 'j2', user: 'me', port: 22 }, projects: [1, 2] }
  )
  assert.equal(rebased(base, base, base).color, 'red')
})
