import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { closeSync, constants, openSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import type { DataSource } from '../../src/shared/types.ts'
import { SharedFolder, alone } from '../../src/worker/shared-folder.ts'
import { type Harness, start } from '../host.ts'

let dir: string, box: string
const open: Harness[] = []
/** One computer. Its project has a key of its own, and a Git folder when `remote` is given. */
async function computer(key: string, remote?: string, name = 'shop'): Promise<Harness> {
  const path = join(dir, `work-${key}`)
  await mkdir(join(path, '.git'), { recursive: true })
  if (remote) await writeFile(join(path, '.git/config'), `[remote "origin"]\n\turl = ${remote}\n`)
  const h = await start({ workspaces: [{ id: key, path, name, local: true, focused: true, project: { key, name } }] })
  await h.m.hello()
  open.push(h)
  return h
}
const pg = (id: string, more: Partial<DataSource> = {}): DataSource => ({
    id,
    name: id,
    kind: 'postgres',
    host: `${id}.example.com`,
    ...more
  }),
  names = async (h: Harness) => (await h.m.hello()).sources.map((s) => s.name),
  file = (id: string) => join(box, `${id}.json`),
  json = async (id: string) => JSON.parse(await readFile(file(id), 'utf8')),
  /** What is in the folder, down to the time each file was written. */
  state = async () =>
    Object.fromEntries(
      await Promise.all(
        (await readdir(box)).map(async (f) => [f, [(await stat(join(box, f))).mtimeMs, await readFile(join(box, f), 'utf8')]])
      )
    )
async function until(f: () => Promise<boolean>, what: string, ms = 5000): Promise<void> {
  for (let i = 0; i < ms / 50; i++) {
    if (await f()) return
    await new Promise((ok) => setTimeout(ok, 50))
  }
  assert.fail(what)
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'odbt-'))
  box = join(dir, 'orca-database-tool')
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.service.stop()))
  await rm(dir, { recursive: true, force: true })
})

test('a second computer finds the connections, their order and groups; what is secret stays where it was typed', async () => {
  const a = await computer('A', 'https://me:t0ken@git.example.com/org/shop.git'),
    b = await computer('B', 'git@git.example.com:org/shop.git'),
    shop = { key: 'A', name: 'shop' }
  await a.m['ds.save']({ source: pg('one', { projects: [shop] }), secrets: { password: 's3cret' } })
  await a.m['ds.save']({ source: pg('two', { folder: 'G', options: { sessionToken: 't0psecret', region: 'x' } }) })
  await a.m['ds.move']({ ids: ['two'], near: { id: 'one', after: false } })
  await b.m['ds.save']({ source: pg('own') })
  assert.deepEqual(await a.m['folder.look']({ dir }), { folders: [dir], dir: box, has: 0, adds: 2 })
  await a.m['folder.set']({ dir })
  const texts = JSON.stringify(await state())
  assert.ok(!/s3cret|t0ken|t0psecret/.test(texts), texts)
  assert.deepEqual((await readdir(box)).sort(), ['database-tool.json', 'one.json', 'two.json'])
  assert.deepEqual((await json('one')).source.projects, [{ ...shop, git: 'git.example.com/org/shop' }])

  assert.deepEqual(
    await b.m['folder.look']({ dir: box + '/' }),
    { folders: [], dir: box, has: 2, adds: 1 },
    'the folder itself, or the one around it'
  )
  await b.m['folder.set']({ dir })
  assert.deepEqual(await names(b), ['two', 'one', 'own'])
  const [two, one] = (await b.m.hello()).sources
  assert.equal(two!.folder, 'G')
  assert.deepEqual(one!.projects, [{ key: 'B', name: 'shop', git: 'git.example.com/org/shop' }], 'the project as this computer calls it')
  await until(async () => (await names(a)).join() === 'two,one,own', 'the first computer sees the new one')

  // The password is asked for here, once.
  await assert.rejects(b.m['tree.schemas']({ ds: 'one' }), /does not have the password/)
  await b.m['ds.save']({ source: one!, secrets: { password: 'typed' } })
  assert.equal(b.host.secretData.get('one.password'), 'typed')
  assert.equal(a.host.secretData.get('one.password'), 's3cret')
  assert.deepEqual((await json('one')).source.projects[0].key, 'A', 'its name of the first computer stays')
  // Back to Orca alone, with everything.
  await b.m['folder.set']({ dir: null })
  const before = await state()
  await b.m['ds.delete']({ id: 'own' })
  assert.deepEqual(await names(b), ['two', 'one'])
  assert.deepEqual(await state(), before)
  assert.equal((await b.m.hello()).folder, null)
})
test('changes of two computers do not undo each other, and only what changed is written', async () => {
  const a = await computer('A'),
    b = await computer('B')
  for (const id of ['x', 'y', 'z']) await a.m['ds.save']({ source: pg(id) })
  await a.m['folder.set']({ dir })
  await b.m['folder.set']({ dir })
  // As if the two were not told of each other's changes.
  const x = (await a.m.hello()).sources[0]!,
    was = await state()
  await Promise.all([
    a.m['ds.save']({ source: { ...x, host: 'new.example.com' } }),
    b.m['ds.assign']({ id: 'y', databases: ['only'] }),
    b.m['ds.move']({ ids: ['x'], folder: 'G' })
  ])
  const now = await state()
  assert.deepEqual([now['z.json'], now['database-tool.json']], [was['z.json'], was['database-tool.json']])
  assert.deepEqual((await json('y')).source.databases, ['only'])
  assert.equal((await json('x')).source.name, 'x')
  await a.m['ds.delete']({ id: 'x' })
  await b.m['ds.move']({ ids: ['z'], near: { id: 'y', after: false } })
  assert.deepEqual((await readdir(box)).sort(), ['database-tool.json', 'y.json', 'z.json'], 'what one removed stays away')
  await until(async () => (await names(a)).join() === 'z,y' && (await names(b)).join() === 'z,y', 'both have the same list')
  await assert.rejects(b.m['ds.assign']({ id: 'x', projects: [] }), /no longer exists/)
  // The place between two can be halved only so often.
  for (let i = 0; i < 70; i++) {
    await a.m['ds.save']({ source: pg(`n${i}`) })
    await a.m['ds.move']({ ids: [`n${i}`], near: { id: 'z', after: true } })
  }
  const list = await names(a)
  assert.deepEqual(list, ['z', ...Array.from({ length: 70 }, (_, i) => `n${69 - i}`), 'y'])
  await until(async () => isSame(await names(b), list), 'the same order there')
})
const isSame = (a: string[], b: string[]) => a.join() === b.join()
test('a folder that is away, empty or newer changes nothing', async () => {
  const a = await computer('A')
  await a.m['ds.save']({ source: pg('x') })
  await a.m['folder.set']({ dir })
  const away = async (what: RegExp) => {
    await until(async () => what.test((await a.m.hello()).folder!.trouble), 'it says so')
    assert.deepEqual(await names(a), ['x'])
    await assert.rejects(a.m['ds.delete']({ id: 'x' }), what)
    await assert.rejects(a.m['ds.save']({ source: pg('new') }), what)
    assert.deepEqual(await names(a), ['x'])
    assert.deepEqual(
      (a.host.data.get('dataSources') as DataSource[]).map((s) => s.id),
      ['x']
    )
  }
  await rename(box, box + '2')
  await away(/not there/)
  // The place it is mounted at, with nothing mounted.
  await mkdir(box)
  await away(/not there/)
  assert.deepEqual(await readdir(box), [])
  await writeFile(join(box, 'database-tool.json'), '{"format":2}')
  await away(/newer version/)
  await assert.rejects(a.m['folder.look']({ dir }), /newer version/)
  await writeFile(join(box, 'database-tool.json'), '{')
  await away(/database-tool\.json is damaged/)
  await assert.rejects(a.m['folder.look']({ dir }), /is damaged/)
  await assert.rejects(a.m['folder.set']({ dir }), /is damaged/)
  assert.equal(await readFile(join(box, 'database-tool.json'), 'utf8'), '{')
  // It starts with what it had, too.
  await a.service.stop()
  await a.service.start()
  await away(/is damaged/)
  await rm(box, { recursive: true })
  await rename(box + '2', box)
  await until(async () => !(await a.m.hello()).folder!.trouble, 'it is back')
  await a.m['ds.save']({ source: pg('new') })
  assert.deepEqual((await readdir(box)).sort(), ['database-tool.json', 'new.json', 'x.json'])
  await assert.rejects(a.m['folder.set']({ dir: 'relative' }), /whole path/)
  await assert.rejects(a.m['folder.set']({ dir: join(dir, 'none/there') }), /cannot be made/)
  assert.deepEqual(await a.m['folder.look']({ dir: join(dir, 'none/there') }), { folders: [] })
  assert.equal((await a.m.hello()).folder!.dir, box)
})
test('copies of sync programs and broken files are shown, and left alone until told', async () => {
  const a = await computer('A')
  await a.m['ds.save']({ source: pg('x', { port: 1 }), secrets: { password: 'pw' } })
  await a.m['ds.save']({ source: pg('y') })
  await a.m['folder.set']({ dir })
  const x = await json('x'),
    copy = 'x.sync-conflict-20260102-030405-ABCDEFG.json',
    other = {
      ...x,
      source: { ...x.source, host: 'other.example.com', ssh: { enabled: true, host: 'jump', port: 22, user: 'u', auth: 'key' } }
    }
  await writeFile(join(box, copy), JSON.stringify(other))
  await writeFile(join(box, 'x (1).json'), JSON.stringify(x))
  await writeFile(join(box, 'gone 2.json'), JSON.stringify({ source: pg('gone'), order: 9 }))
  await writeFile(join(box, 'database-tool (1).json'), '{"format":1}')
  await writeFile(join(box, 'notes.txt'), 'mine')
  await writeFile(file('y'), '{"source": {"id": "y", "na')
  await writeFile(file('empty'), '{}')
  await writeFile(file('up'), JSON.stringify({ source: pg('../up') }))
  await writeFile(join(box, '.away.json.icloud'), '')
  await writeFile(file('bad'), JSON.stringify({ source: { id: 'bad', name: 'bad', kind: 'nope' } }))
  await until(async () => (await a.m.hello()).folder!.odd === 7, 'seven files need a look')
  assert.deepEqual(await names(a), ['x', 'y'], 'one that cannot be read stays as it was')
  const odd = await a.m['folder.odd'](),
    before = await state()
  assert.deepEqual(
    odd.map((o) => [o.file, o.name, !!o.reason, o.differs?.map((d) => d[0])]),
    [
      ['bad.json', undefined, true, undefined],
      ['empty.json', undefined, true, undefined],
      ['.away.json.icloud', undefined, true, undefined],
      ['up.json', undefined, true, undefined],
      ['gone 2.json', 'gone', false, undefined],
      [copy, 'x', false, ['host', 'ssh.enabled', 'ssh.host', 'ssh.port', 'ssh.user', 'ssh.auth']],
      ['y.json', undefined, true, undefined]
    ].sort((p, q) => (p[0]! < q[0]! ? -1 : 1))
  )
  assert.deepEqual(odd.find((o) => o.file === copy)!.differs![0], ['host', '"x.example.com"', '"other.example.com"'])
  await a.m['ds.assign']({ id: 'x', databases: ['d'] })
  await assert.rejects(a.m['ds.assign']({ id: 'y', databases: ['d'] }), /y\.json.*cannot be read/)
  const after = await state()
  for (const f of Object.keys(before)) if (f !== 'x.json') assert.deepEqual(after[f], before[f], f)

  await a.m['folder.settle']({ file: copy, use: true })
  assert.equal((await a.m.hello()).sources[0]!.host, 'other.example.com')
  assert.equal((await json('x')).password, true)
  await a.m['folder.settle']({ file: 'gone 2.json', use: true })
  await assert.rejects(a.m['folder.settle']({ file: '../x.json', use: false }), /no longer there/)
  assert.deepEqual(await names(a), ['x', 'gone', 'y'])
  assert.equal((await a.m.hello()).folder!.odd, 6, 'with the copy that was the same as x before')
  await writeFile(join(box, copy), JSON.stringify(other).replace('jump', 'jump2'))
  await until(async () => (await a.m.hello()).folder!.odd === 7, 'another one')
  await a.m['folder.settle']({ file: copy, use: false })
  assert.equal((await a.m.hello()).sources[0]!.ssh!.host, 'jump')
  assert.ok(!(await readdir(box)).includes(copy))
})
test('saving keeps what another computer changed since the form was opened', async () => {
  const a = await computer('A'),
    b = await computer('B')
  await a.m['ds.save']({ source: pg('x', { port: 1, color: '#f00' }) })
  await a.m['folder.set']({ dir })
  await b.m['folder.set']({ dir })
  const base = (await b.m.hello()).sources[0]!,
    { color: _, ...plain } = base
  // In one go, before the folder tells of it.
  await Promise.all([
    a.m['ds.save']({ source: { ...plain, host: 'new.example.com', port: 2 } }),
    new Promise((ok) => setTimeout(ok, 30)).then(() => b.m['ds.save']({ source: { ...base, name: 'mine', port: 3 }, base }))
  ])
  assert.deepEqual((await json('x')).source, { ...plain, host: 'new.example.com', port: 3, name: 'mine' })
  await a.m['ds.delete']({ id: 'x' })
  await assert.rejects(b.m['ds.save']({ source: base, base }), /no longer exists/)
  assert.deepEqual(await readdir(box), ['database-tool.json'])
})
test('a read that hangs does not come back later, and a refused removal ends nothing', async () => {
  const two = [1, 2].map(() => new SharedFolder(box, (s) => s) as any),
    ended: number[] = [],
    go: (() => void)[] = []
  await two[0].create()
  for (const [i, f] of two.entries()) {
    const real = f.scan
    f.scan = async () => {
      await new Promise<void>((ok) => go.push(ok))
      ended.push(i)
      return real.call(f)
    }
  }
  const all = two.map((f) => f.read())
  await new Promise((ok) => setTimeout(ok, 50))
  assert.equal(go.length, 1, 'the second has not begun')
  go[0]!()
  await all[0]
  await until(async () => go.length === 2, 'then it does')
  go[1]!()
  await all[1]
  assert.deepEqual(ended, [0, 1])
  const a = await computer('A')
  await a.m['ds.save']({ source: { id: 'x', name: 'x', kind: 'sqlite', file: join(dir, 'x.db'), options: { create: 'true' } } })
  await a.m['folder.set']({ dir })
  const s = await a.wait(await a.m['exec.start']({ ds: 'x', session: 's', statements: [{ text: 'begin' }], maxRows: 1 }))
  assert.ok(s.inTransaction)
  await rename(box, box + '2')
  await assert.rejects(a.m['ds.delete']({ id: 'x' }), /not there/)
  assert.equal((await a.m.hello()).transactions, 1)
  await rename(box + '2', box)
})
test('a drive that hangs holds up nothing else', async () => {
  const a = await computer('A')
  for (const id of ['x', 'y', 'z', 'w', 'v']) await a.m['ds.save']({ source: pg(id) })
  await a.m['ds.save']({ source: { id: 'lite', name: 'lite', kind: 'sqlite', file: ':memory:' } })
  await a.m['folder.set']({ dir })
  const pipes = ['v', 'w', 'x', 'y', 'z'].map(file)
  for (const f of pipes) await rm(f)
  // Whoever opens one of these waits until somebody writes.
  // Three more folders on the same drive, for whoever looks for another place there.
  for (const n of ['1', '2', '3']) {
    await mkdir(join(dir, n, 'orca-database-tool'), { recursive: true })
    pipes.push(join(dir, n, 'orca-database-tool', 'database-tool.json'))
  }
  execFileSync('mkfifo', pipes)
  const asked: Promise<unknown>[] = [],
    ask = (...l: Promise<unknown>[]) => {
      asked.push(...l)
      // How they end is looked at later, or not at all.
      for (const p of l) p.catch(() => {})
    }
  try {
    const quick = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error('it hangs')), 2000))])
    for (let i = 0; i < 6; i++) {
      assert.equal((await quick(a.m.hello())).sources.length, 6)
      ask(a.m['folder.look']({ dir }))
      await quick(lookup('localhost'))
      await quick(readFile(join(box, 'database-tool.json')))
    }
    // Whoever asks for it, and how often, there is room for everything else.
    for (let i = 0; i < 6; i++) {
      ask(new SharedFolder(box, (s) => s).read(), new SharedFolder(box, (s) => s).create())
    }
    assert.equal((await quick(a.m['folder.look']({ dir: join(dir, 'work-A') }))).adds, 6)
    for (const n of ['1', '2', '3']) ask(a.m['folder.look']({ dir: join(dir, n) }))
    await new Promise((ok) => setTimeout(ok, 300))
    await quick(readFile(join(dir, 'work-A/.git/config')).catch(() => {}))
    await quick(a.m.hello())
    await until(async () => /does not answer/.test((await a.m.hello()).folder!.trouble), 'it says so', 13_000)
    await assert.rejects(quick(a.m['ds.delete']({ id: 'x' })), /does not answer/)
    await quick(a.m['folder.set']({ dir: null }))
    await quick(a.m['ds.save']({ source: pg('n') }))
    assert.equal((await a.m.hello()).sources.length, 7)
  } finally {
    // Lets go of those that wait, or the process would never end.
    const held = pipes.map((f) => openSync(f, constants.O_RDWR | constants.O_NONBLOCK))
    for (const f of pipes) await rm(f)
    held.forEach(closeSync)
    await Promise.allSettled(asked)
  }
})
test('who asks for what hangs already waits no longer than the first', async () => {
  let end = () => {}
  const hung = new Promise<void>((ok) => (end = ok)),
    t0 = Date.now(),
    first = alone('/odbt/hung', false, () => hung)
  await new Promise((ok) => setTimeout(ok, 1500))
  await assert.rejects(
    alone('/odbt/hung', false, async () => {}),
    /does not answer/
  )
  assert.ok(Date.now() - t0 < 10_900)
  end()
  await first
})
test('a project on a drive that hangs holds up nothing, and others are still told by their remote', async () => {
  const url = 'https://git.example.com/org/shop',
    a = await computer('A', url),
    b = await computer('B', url),
    hung = join(dir, 'work-H')
  await a.m['ds.save']({ source: pg('x', { projects: [{ key: 'A', name: 'shop' }] }) })
  await a.m['folder.set']({ dir })
  await b.m['folder.set']({ dir })
  await mkdir(join(hung, '.git'), { recursive: true })
  execFileSync('mkfifo', [join(hung, '.git/config')])
  const c = await start({
    workspaces: ['H', 'B'].map((key) => ({
      id: key,
      path: join(dir, `work-${key}`),
      name: key,
      local: true,
      focused: key === 'B',
      project: { key, name: key }
    }))
  })
  open.push(c)
  await c.host.storage.set('folder', box)
  await c.service.start()
  const t0 = Date.now()
  assert.equal((await c.m.hello()).sources[0]!.projects![0]!.key, 'B')
  const first = Date.now() - t0
  for (let i = 0; i < 6; i++) await c.m.hello()
  const rest = Date.now() - t0 - first
  assert.ok(first < 1500 && rest < 200, `${first} ms, then ${rest} ms`)
  await readFile(join(box, 'x.json'))
  const fd = openSync(join(hung, '.git/config'), constants.O_RDWR | constants.O_NONBLOCK)
  await rm(join(hung, '.git/config'))
  closeSync(fd)
  await until(async () => c.host.posts.some((p) => p.event === 'sources'), 'the rest is told as soon as it can be read')
})
test('a folder that is replaced is followed; a choice that fails leaves nothing behind', async () => {
  const a = await computer('A'),
    b = await computer('B')
  for (const id of ['x', 'y']) await a.m['ds.save']({ source: pg(id) })
  await a.m['folder.set']({ dir })
  await cp(box, box + '2', { recursive: true })
  await rename(box, box + '3')
  await rename(box + '2', box)
  await new Promise((ok) => setTimeout(ok, 600))
  a.host.posts.length = 0
  await writeFile(file('new'), JSON.stringify({ source: pg('new'), order: 9 }))
  await until(async () => a.host.posts.some((p) => p.event === 'sources'), 'told without being asked')

  await writeFile(file('y'), '{')
  for (const id of ['x', 'y']) await b.m['ds.save']({ source: pg(id, { host: 'b.example.com' }) })
  const before = await readdir(box)
  for (let i = 0; i < 3; i++) await assert.rejects(b.m['folder.set']({ dir }), /cannot be read/)
  assert.deepEqual(await readdir(box), before)
  assert.equal((await b.m.hello()).folder, null)
})
test('without a folder nothing goes by the remote, and leaving one keeps the projects', async () => {
  const url = 'https://git.example.com/org/shop',
    a = await computer('A', url),
    b = await computer('B', url, 'my-shop'),
    there = { key: 'gone', name: 'old-shop', git: 'git.example.com/org/shop' }
  await a.m['ds.save']({ source: pg('x', { projects: [there] }) })
  const h = await a.m.hello()
  assert.deepEqual([h.sources[0]!.projects, h.project, h.twins], [[there], { key: 'A', name: 'shop' }, []])
  await a.m['folder.set']({ dir })
  await b.m['folder.set']({ dir })
  await b.m['folder.set']({ dir: null })
  assert.equal((await b.m.hello()).sources[0]!.projects![0]!.key, 'B')
  // Back again, where the project has another name.
  const files = await state()
  await b.m['folder.set']({ dir })
  assert.deepEqual([await state(), (await b.m.hello()).folder!.odd], [files, 0])
})
test('the same connection with other settings on both computers becomes a choice', async () => {
  const a = await computer('A'),
    b = await computer('B')
  await a.m['ds.save']({ source: pg('x') })
  await b.m['ds.save']({ source: pg('x', { host: 'b.example.com' }) })
  await a.m['folder.set']({ dir })
  await b.m['folder.set']({ dir })
  const [odd] = await b.m['folder.odd']()
  assert.deepEqual(odd!.differs, [['host', '"x.example.com"', '"b.example.com"']])
  assert.equal((await b.m.hello()).sources[0]!.host, 'x.example.com')
})
test('what is changed elsewhere waits for the end of a transaction here', async () => {
  const a = await computer('A'),
    b = await computer('B'),
    lite = (id: string, f = `${id}.db`): DataSource => ({ id, name: id, kind: 'sqlite', file: join(dir, f), options: { create: 'true' } })
  for (const id of ['x', 'y']) await a.m['ds.save']({ source: lite(id) })
  await a.m['folder.set']({ dir })
  await b.m['folder.set']({ dir })
  const run = async (ds: string, text: string) => {
    const s = await a.wait(await a.m['exec.start']({ ds, session: ds, statements: [{ text }], maxRows: 10 }))
    assert.ok(!s.error && !s.statements.some((q) => q.error), JSON.stringify(s))
  }
  for (const id of ['x', 'y']) {
    await run(id, 'create table t (a)')
    await run(id, 'begin')
    await run(id, 'insert into t values (1)')
  }
  await b.m['ds.save']({ source: { ...lite('x'), file: join(dir, 'moved.db') } })
  await b.m['ds.delete']({ id: 'y' })
  await a.m.hello()
  await new Promise((ok) => setTimeout(ok, 600))
  const list = (await a.m.hello()).sources
  assert.deepEqual(
    list.map((s) => s.file),
    [join(dir, 'x.db'), join(dir, 'y.db')]
  )
  await assert.rejects(a.m['ds.assign']({ id: 'x', databases: ['d'] }), /changed on another computer/)
  for (const id of ['x', 'y']) await run(id, 'commit')
  await until(async () => (await a.m.hello()).sources.map((s) => s.file).join() === join(dir, 'moved.db'), 'taken over afterwards')
})
test('a project without a remote is asked about, once', async () => {
  const a = await computer('A'),
    b = await computer('B')
  await a.m['ds.save']({ source: pg('x', { projects: [{ key: 'A', name: 'shop' }] }) })
  await a.m['folder.set']({ dir })
  assert.deepEqual((await b.m.hello()).twins, [])
  await b.m['folder.set']({ dir })
  assert.deepEqual((await a.m.hello()).twins, [])
  assert.deepEqual((await b.m.hello()).twins, [{ key: 'A', name: 'shop' }])
  await b.m['project.same']({ key: 'A', at: 'B', yes: false })
  const h = await b.m.hello()
  assert.deepEqual([h.twins, h.sources[0]!.projects![0]!.key], [[], 'A'])
  await b.m['project.same']({ key: 'A', at: 'B', yes: true })
  assert.equal((await b.m.hello()).sources[0]!.projects![0]!.key, 'B')
  await b.m['ds.save']({ source: pg('z', { projects: [{ key: 'B', name: 'shop' }] }) })
  assert.equal((await json('z')).source.projects[0].key, 'A', 'so the first computer is not asked')
  // The answer outlives a restart.
  await b.service.stop()
  await b.service.start()
  assert.equal((await b.m.hello()).sources[0]!.projects![0]!.key, 'B')
})
