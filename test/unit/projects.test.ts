import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { DataSource } from '../../src/shared/types.ts'
import { rebased } from '../../src/shared/rebase.ts'
import { Projects, repoName, repoOf } from '../../src/worker/projects.ts'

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
  p.see([here])
  assert.deepEqual(p.shown(s(there)), s(here))
  assert.deepEqual(p.stored(s(here), [there]), s(there), 'the other computer still finds it')
  assert.deepEqual(p.shown(s(there, here)), s(here), 'once')
  const clone = { ...there, key: 'U', name: 'clone' }
  assert.deepEqual(p.stored(p.shown(s(there, clone)), [there, clone]), s(there, clone), 'both of theirs stay, though they are one here')
  assert.deepEqual(p.stored(s(), [there, clone]), s())
  // Of two with the same remote, the name tells, and otherwise nobody but the person.
  const two = new Projects(),
    other = { ...here, key: 'I', name: 'their shop' }
  two.see([here, other])
  assert.deepEqual(two.shown(s(there)), s(there))
  assert.deepEqual([two.twins(here, [s(there)]), two.twins(other, [s(there)])], [[there], [there]])
  two.answer('T', 'H', false)
  assert.deepEqual(two.shown(s(there)), s(other), 'one is left')
  two.answer('T', 'I', false)
  assert.deepEqual([two.shown(s(there)), two.twins(other, [s(there)])], [s(there), []])
  two.answer('T', 'H', true)
  assert.deepEqual(two.shown(s(there)), s(here))
  const named = new Projects()
  named.see([here, { ...here, key: 'J', name: 'shop' }])
  assert.equal(named.here(there).key, 'J')
  // One both have open stays what it is.
  p.see([{ ...there, name: 'clone' }])
  assert.deepEqual(p.shown(s(there)), s(there))

  const q = new Projects()
  q.see([{ key: 'H', name: 'Notes' }])
  const theirs = { key: 'T', name: 'notes' }
  assert.deepEqual(q.shown(s(theirs)), s(theirs), 'the name alone is only a guess')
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
