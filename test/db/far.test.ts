import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, test } from 'node:test'
import type { DataSource, JobState } from '../../src/shared/types.ts'
import type { Machine } from '../../src/worker/machine.ts'
import { type Harness, start } from '../host.ts'
import { ORCA } from '../../src/shared/places.ts'
import { Service } from '../../src/worker/service.ts'
import { sqlite } from '../../src/worker/drivers/sqlite.ts'
import { terminals } from '../orca-terminal.ts'
import { PW, at } from './env.ts'
import { config, home, key, server } from './ssh-server.ts'

const there = mkdtempSync(join(tmpdir(), 'odbt-there-')),
  open: Harness[] = []
after(() => rmSync(there, { recursive: true, force: true }))
afterEach(async () => {
  for (const h of open.splice(0)) await h.service.stop()
})
const until = async (f: () => boolean | Promise<boolean>) => {
  for (let n = 0; !(await f()); n++) {
    assert.ok(n < 300, String(f))
    await new Promise((ok) => setTimeout(ok, 20))
  }
}
const lite = (id: string, more: Partial<DataSource> = {}): DataSource => ({ id, name: id, kind: 'sqlite', file: '~/app.db', ...more })
async function orca(m: Machine, path = '/x/shop') {
  const h = await start({
    workspaces: [{ id: 'w', path, name: 'main', local: false, focused: true, place: 'A', project: { key: 'p', name: 'shop' } }],
    machineOf: async () => m
  })
  open.push(h)
  const run = async (ds: string, sql: string, params?: { value: any; kind?: any }[]): Promise<JobState> =>
      h.wait(await h.m['exec.start']({ ds, session: 's', maxRows: 5000, statements: [{ text: sql, ...(params ? { params } : {}) }] })),
    rows = async (ds: string, sql: string, params?: { value: any; kind?: any }[]) => {
      const x = (await run(ds, sql, params)).statements[0]!
      if (x.error) throw new Error(x.error)
      const out: unknown[][] = []
      // Long rows come in several pages.
      for (let n = 1; x.result && n;) {
        const page = (await h.m['result.page']({ id: x.result.id, offset: out.length, limit: 5000 })).rows
        n = page.length
        out.push(...page)
      }
      return out
    }
  /** Once it is known how to get there. */
  const see = async () => {
    await until(async () => !(await h.m.hello()).at.finding)
    return h.m.hello()
  }
  return { ...h, run, rows, see }
}
async function box() {
  const k = key(`far${Math.random()}`.replace('.', '')),
    file = k.comment as string,
    s = await server({ key: k, name: 'faraway', shell: there })
  config(`Host box\n  HostName 127.0.0.1\n  Port ${s.port}\n  User u\n  IdentityFile ~/.ssh/${file}\n`)
  return s
}
const machine: Machine = { id: 'A', name: 'box', self: 'faraway', platform: 'linux' }

test('a SQLite file is the one of the machine the workspace is on', async () => {
  const s = await box(),
    { m, rows, run, service } = await orca(machine)
  await m['ds.save']({ source: lite('a') })
  await assert.rejects(m['tree.schemas']({ ds: 'a@A' }), /^DbError: File not found on box: .*odbt-there-.*app\.db\. Set the option create/)
  await m['ds.save']({ source: lite('a', { options: { create: 'true' } }) })
  await rows('a@A', 'create table t(i integer, r real, b blob, s text)')
  assert.ok(existsSync(join(there, 'app.db')) && !existsSync(join(home, 'app.db')))
  await rows('a@A', "insert into t values (9007199254740993, 1.5, x'00ff', '漢字 \u{1f600}'), (null, 9e999, null, '')")
  assert.deepEqual(await rows('a@A', 'select * from t'), [
    ['9007199254740993', 1.5, '0x00ff', '漢字 \u{1f600}'],
    [null, 'Infinity', null, '']
  ])
  assert.deepEqual(
    await rows('a@A', 'select ? + 1, ?', [
      { value: '9007199254740993', kind: 'number' },
      { value: '0x0a', kind: 'binary' }
    ]),
    [['9007199254740994', '0x0a']]
  )
  // Many rows, in parts of any size.
  const many = await rows(
    'a@A',
    'with recursive n(i) as (select 1 union all select i + 1 from n where i < 4000) select i, hex(randomblob(300)) from n'
  )
  assert.equal(many.length, 4000)
  assert.equal((many.at(-1) as any[])[1].length, 600)
  // A query that never ends is stopped, and others go on.
  const job = await m['exec.start']({
    ds: 'a@A',
    session: 'endless',
    maxRows: 10,
    statements: [{ text: 'with recursive n(i) as (select 1 union all select i + 1 from n) select count(*) from n' }]
  })
  await new Promise((ok) => setTimeout(ok, 300))
  assert.deepEqual(await rows('a@A', 'select 1'), [[1]])
  await m['job.cancel']({ id: job })
  const end = Date.now()
  await m['job.wait']({ id: job })
  assert.ok(Date.now() - end < 5000)
  await m['ds.save']({ source: lite('ro', { readOnly: true }) })
  await assert.rejects(run('ro@A', 'delete from t'), /read-only/)
  assert.deepEqual(await rows('ro@A', 'select count(*) from t'), [[2]])
  // From this computer when that was asked for.
  await m['ds.save']({ source: lite('here', { direct: true }) })
  await assert.rejects(m['tree.schemas']({ ds: 'here@A' }), /File not found: .*odbt-home-/)
  // Nothing goes on there when the plugin is gone.
  const up = s.started.filter((p) => p.exitCode === null)
  assert.equal(up.length, 1, 'one helper for all files')
  const gone = new Promise((ok) => up[0]!.on('close', ok))
  await service.stop()
  await gone
})
test('when the line breaks, an open transaction is lost and said to be', async () => {
  const s = await box(),
    { m, rows, run } = await orca(machine)
  await m['ds.save']({ source: lite('a', { options: { create: 'true' } }) })
  await rows('a@A', 'create table if not exists u(i)')
  await rows('a@A', 'begin')
  await rows('a@A', 'insert into u values (1)')
  s.started.at(-1)!.kill('SIGKILL')
  await new Promise((ok) => setTimeout(ok, 1500))
  const x = await run('a@A', 'select 1')
  assert.match(x.error ?? x.statements[0]?.error ?? '', /what was not committed with it/)
  assert.deepEqual(await rows('a@A', 'select count(*) from u'), [[0]])
})
test('without SSH a terminal of Orca carries files and servers, sealed', async () => {
  config('')
  const t = await terminals(there),
    { m, rows, see, host, service } = await orca({ ...machine, name: 'far away' })
  await m['ds.save']({ source: lite('a', { options: { create: 'true' }, file: '~/t.db' }) })
  await rows('a@A', 'create table t(s text)')
  assert.equal((await see()).at.by, ORCA)
  await rows('a@A', "insert into t values ('Not_To_Be_Seen')")
  // Said to have failed, though it was done: it is not done twice.
  t.state.drop = 1
  await rows('a@A', "insert into t values ('漢字')")
  assert.deepEqual(await rows('a@A', 'select s from t'), [['Not_To_Be_Seen'], ['漢字']])
  const many = await rows(
    'a@A',
    'with recursive n(i) as (select 1 union all select i + 1 from n where i < 3000) select i, hex(randomblob(300)) from n'
  )
  assert.deepEqual([many.length, (many.at(-1) as any[])[1].length], [3000, 600])
  // The same terminal for a server, also where only that machine knows localhost.
  await m['ds.save']({
    source: { id: 'p', name: 'p', kind: 'postgres', ...at('postgres', 5432), user: 'postgres' },
    secrets: { password: PW }
  })
  assert.ok((await m['tree.schemas']({ ds: 'p@A' })).length)
  assert.equal(t.list.length, 1)
  const shown = JSON.stringify([t.calls, t.list.map((x) => x.lines)])
  for (const x of ['Not_To_Be_Seen', Buffer.from('Not_To_Be_Seen').toString('base64').slice(2, 14), PW, 'create table'])
    assert.ok(!shown.includes(x), x)
  assert.equal((host.data.get('routes') as any).keys.A, `${ORCA}A`)
  // Quiet when nothing goes on, once the structure was read.
  await new Promise((ok) => setTimeout(ok, 5000))
  const before = t.calls.length
  await new Promise((ok) => setTimeout(ok, 2000))
  assert.ok(t.calls.length - before < 7, `${t.calls.length - before} calls in two seconds`)
  await service.stop()
  await until(() => t.list[0]!.p.exitCode !== null || t.list[0]!.p.signalCode !== null)
})
test('Orca stands in when the SSH host that was found cannot be reached', async () => {
  const t = await terminals(there),
    s = await box(),
    { m, rows, see } = await orca(machine)
  await m['ds.save']({ source: lite('a', { options: { create: 'true' }, file: '~/i.db' }) })
  await m['ds.save']({
    source: { id: 'p', name: 'p', kind: 'postgres', host: 'localhost', port: 1, user: 'postgres' },
    secrets: { password: 'here' }
  })
  await see()
  await m['ds.save']({
    source: { id: 'p@A', name: 'p', kind: 'postgres', host: 'localhost', port: 1, user: 'postgres' },
    secrets: { password: 'there' }
  })
  assert.deepEqual(await rows('a@A', 'select 1'), [[1]])
  assert.deepEqual([(await see()).at.by, t.list.length], ['box', 0])
  s.stop()
  await until(async () => !(await m.hello()).connected.length)
  assert.deepEqual(await rows('a@A', 'select 2'), [[2]])
  assert.deepEqual([(await see()).at.by, t.list.length], [ORCA, 1])
  // It is the same machine, so its own passwords are still known: the server is asked, and is not there.
  await assert.rejects(m['tree.schemas']({ ds: 'p@A' }), /cannot reach the database at localhost:1/)
  // SSH is taken again when it is back.
  const back = await box(),
    { now } = Date
  Date.now = () => now() + 301_000
  try {
    await m['ds.disconnect']({ id: 'a@A' })
    assert.deepEqual(await rows('a@A', 'select 4'), [[4]])
    await until(async () => (await m.hello()).at.by === 'box')
    await m['ds.disconnect']({ id: 'a@A' })
    assert.deepEqual(await rows('a@A', 'select 5'), [[5]])
    assert.equal(back.started.length, 1)
  } finally {
    Date.now = now
  }
  back.stop()
  await until(async () => !(await m.hello()).connected.includes('a@A'))
  // What somebody chose is not changed behind their back.
  await m['route.set']({ place: 'A', alias: 'box' })
  await assert.rejects(m['tree.schemas']({ ds: 'a@A' }), /SSH/)
  await m['route.set']({ place: 'A', alias: ORCA })
  await m['route.test']({ place: 'A', alias: ORCA })
  assert.deepEqual(await rows('a@A', 'select 3'), [[3]])
  t.state.down = true
  await assert.rejects(m['route.test']({ place: 'A', alias: ORCA }), /runtime_unavailable/)
})
/** A machine that has the name of ours, and is another one. */
async function namesakes(n: number) {
  const k = key(`namesake${Math.random()}`.replace('.', '')),
    file = k.comment as string,
    homes: string[] = [],
    list = []
  for (let i = 0; i < n; i++) {
    homes.push(mkdtempSync(join(tmpdir(), 'odbt-other-')))
    list.push(await server({ key: k, name: 'faraway.local', shell: homes[i]! }))
  }
  return {
    list,
    entry: (name: string, port: number, more = '') =>
      `Host ${name}\n  HostName 127.0.0.1\n  Port ${port}\n  User u\n  IdentityFile ~/.ssh/${file}\n${more}`,
    /** One to go over, from where 127.0.0.1:2222 is one of those. */
    jump: (port: number) => server({ key: k, map: { '127.0.0.1:2222': { host: '127.0.0.1', port } } }),
    again: () => server({ key: k, name: 'faraway.local', shell: homes[0]! }),
    clean: () => homes.forEach((x) => rmSync(x, { recursive: true, force: true }))
  }
}
/** What is known of the tables of a file in the home over there, and what was said of it. */
function tablesOf({ m, host }: Awaited<ReturnType<typeof orca>>, ds: string) {
  const at = { ds, schema: 'main' },
    names = (l?: { name: string }[]) => l?.map((t) => t.name)
  return {
    kept: async () => names((await m['tree.kept'](at))?.tables),
    model: async () => names(await m['tree.model'](at)),
    told: () => host.posts.splice(0).flatMap((x) => (x.event === 'structure' && (x.payload as any).gone ? [x.payload] : []))
  }
}
const making = { options: { create: 'true' }, file: '~/names.db' }
test('what is found by its name only may be another machine, whose tables are not taken for those over Orca', async () => {
  const { list, entry, again, clean } = await namesakes(1),
    [s] = list,
    { now } = Date
  try {
    await terminals(there)
    config(entry('box', s!.port))
    const h = await orca(machine),
      { m, rows, see } = h,
      { kept, model, told } = tablesOf(h, 'n@A'),
      cut = async (x: { stop: () => void }) => {
        x.stop()
        await until(async () => !(await m.hello()).connected.length)
      }
    await m['ds.save']({ source: lite('n', making) })
    await rows('n@A', 'create table of_other(only_other int)')
    assert.deepEqual([(await see()).at.by, await model(), await kept()], ['box', ['of_other'], ['of_other']])
    // One that goes out from here has nothing to do with it.
    await m['ds.save']({ source: lite('here', { ...making, direct: true }) })
    assert.deepEqual(await m['tree.model']({ ds: 'here@A', schema: 'main' }), [])
    assert.ok(await m['tree.kept']({ ds: 'here@A', schema: 'main' }))
    await m['ds.disconnect']({ id: 'here@A' })
    told()
    await cut(s!)
    // Another connection than the one the structure was read on comes first.
    await rows('n@A', 'create table of_orca(only_orca int)')
    assert.equal((await see()).at.by, ORCA)
    assert.deepEqual(told(), [{ ds: 'n@A', catalog: '', gone: true }])
    assert.equal(await kept(), undefined)
    assert.deepEqual([await model(), await kept()], [['of_orca'], ['of_orca']])
    // SSH is back, but what is open stays, and so does what is shown of it.
    const back = await again()
    config(entry('box', back.port))
    Date.now = () => now() + 301_000
    await m['ds.test']({ source: lite('n@A', { file: '~/names.db' }) })
    await until(async () => (await m.hello()).at.by === 'box')
    Date.now = now
    assert.deepEqual([await model(), await kept()], [['of_orca'], ['of_orca']])
    assert.deepEqual(told(), [])
    await m['ds.disconnect']({ id: 'n@A' })
    assert.deepEqual([await model(), await kept()], [['of_other'], ['of_other']])
    assert.deepEqual(told(), [{ ds: 'n@A', catalog: '', gone: true }])
    // Over the way it came, it is there at once.
    await cut(back)
    await rows('n@A', 'select 1')
    assert.deepEqual(await kept(), ['of_orca'])
  } finally {
    Date.now = now
    clean()
  }
})
test('when the line is cut after the config was changed, all that went over it are told', async () => {
  const { list, entry, clean } = await namesakes(1)
  try {
    await terminals(there)
    config(entry('box', list[0]!.port))
    const h = await orca(machine),
      { m, rows } = h,
      { told } = tablesOf(h, 'a@A')
    for (const id of ['a', 'b']) {
      await m['ds.save']({ source: lite(id, making) })
      await m['tree.model']({ ds: `${id}@A`, schema: 'main' })
    }
    config(entry('box', 1))
    list[0]!.stop()
    await until(async () => !(await m.hello()).connected.length)
    told()
    await rows('a@A', 'select 1')
    assert.deepEqual(
      told().sort((x: any, y: any) => (x.ds < y.ds ? -1 : 1)),
      [
        { ds: 'a@A', catalog: '', gone: true },
        { ds: 'b@A', catalog: '', gone: true }
      ]
    )
  } finally {
    clean()
  }
})
test('a terminal of Orca that was chosen before the machine was known is the same one after a start', async () => {
  await terminals(there)
  config('')
  const { m, host } = await orca({ ...machine, id: 'srv' }),
    of = { ds: 'o@A', schema: 'main' }
  await m['route.set']({ place: 'A', alias: ORCA })
  await m['ds.save']({ source: lite('o', { ...making, file: '~/known.db' }) })
  const l = await m['tree.model'](of)
  const again = new Service(host)
  try {
    await again.start()
    assert.deepEqual((await again.methods['tree.kept'](of))?.tables, l)
    host.posts.length = 0
    await again.methods['tree.model'](of)
    assert.ok(!host.posts.some((x) => x.event === 'structure' && (x.payload as any).gone))
  } finally {
    await again.stop()
  }
})
test('a host that is led to another machine of the same name takes along neither a line nor a structure', async () => {
  const { list, entry, clean, jump } = await namesakes(2),
    [a, b] = list,
    [ja, jb] = [await jump(a!.port), await jump(b!.port)]
  try {
    await terminals(there)
    for (const [first, second] of [
      [entry('box', a!.port), entry('box', b!.port)],
      // Only what it jumps over is another one.
      [entry('box', 2222, '  ProxyJump hop\n') + entry('hop', ja.port), entry('box', 2222, '  ProxyJump hop\n') + entry('hop', jb.port)]
    ] as const) {
      config(first)
      const h = await orca(machine),
        { m, rows } = h,
        { kept, model } = tablesOf(h, 'n@A')
      await m['ds.save']({ source: lite('n', making) })
      // This one stays connected, and with it the line to the first.
      await m['ds.save']({ source: lite('stays', making) })
      await rows('stays@A', 'create table if not exists of_a(i int)')
      assert.deepEqual([await model(), await kept()], [['of_a'], ['of_a']])
      await m['ds.disconnect']({ id: 'n@A' })
      config(second)
      assert.equal(await kept(), undefined, 'before anything connects')
      // It has another key, and is not gone over before somebody says that this is right.
      await m['ds.forgetHost']({ host: '127.0.0.1:2222' })
      await rows('n@A', 'create table if not exists of_b(i int)')
      assert.deepEqual([await model(), await kept()], [['of_b'], ['of_b']])
      assert.deepEqual(await rows('stays@A', "select name from sqlite_master where type = 'table'"), [['of_a']])
      config(first)
      await m['ds.disconnect']({ id: 'n@A' })
      assert.deepEqual([await model(), await kept()], [['of_a'], ['of_a']])
    }
  } finally {
    clean()
  }
})
test('one that is read while the way changes is neither shared nor kept for the other way', async () => {
  const { list, entry, clean } = await namesakes(2),
    [a, b] = list,
    { describe, connect } = sqlite
  let go = () => {}
  try {
    await terminals(there)
    config(entry('box', a!.port))
    const h = await orca(machine),
      { m, rows } = h,
      { kept, model } = tablesOf(h, 'n@A')
    await m['ds.save']({ source: lite('n', making) })
    await rows('n@A', 'create table of_a(i int)')
    let reads = 0,
      wait: Promise<void> | undefined = new Promise((ok) => (go = ok))
    sqlite.describe = async (c, s, t) => {
      reads++
      const l = await describe(c, s, t)
      await wait
      return l
    }
    const early = model().catch((e) => e.code)
    await until(() => reads === 1)
    config(entry('box', b!.port))
    await m['ds.disconnect']({ id: 'n@A' })
    wait = undefined
    await rows('n@A', 'create table of_b(i int)')
    assert.deepEqual([await model(), reads], [['of_b'], 2])
    go()
    assert.equal(await early, 'CLOSED')
    assert.deepEqual(await kept(), ['of_b'])
    // Led elsewhere before the line is there: what is read is of where that line goes, and kept as that.
    await m['ds.disconnect']({ id: 'n@A' })
    config(entry('box', a!.port))
    let opening = false
    const open = new Promise<void>((ok) => (go = ok))
    sqlite.connect = async (cfg) => {
      opening = true
      await open
      return connect.call(sqlite, cfg)
    }
    const waits = model()
    await until(() => opening)
    config(entry('box', b!.port))
    const other = model()
    go()
    assert.deepEqual([await waits, await other, await kept()], [['of_a'], ['of_a'], ['of_a']])
    await m['ds.disconnect']({ id: 'n@A' })
    // The host has to be found again before anything is known of it.
    assert.equal(await kept(), undefined)
    assert.deepEqual([await model(), await kept()], [['of_b'], ['of_b']])
  } finally {
    go()
    Object.assign(sqlite, { describe, connect })
    clean()
  }
})
/** A project on the other machine, and the workbench files in it. */
function shop(name: string) {
  const root = join(there, name),
    top = join(root, '.orca/database-tool')
  mkdirSync(root)
  return {
    root,
    top,
    files: () => (existsSync(top) ? readdirSync(top, { recursive: true }).map(String) : []).filter((x) => x.endsWith('.orcadb'))
  }
}
test('a workbench for the main area is made on the machine the workspace is on', async () => {
  const s = await box(),
    { root, top, files } = shop('bench'),
    { m, host, see } = await orca(machine, root)
  await see()
  // Two at once: both wait for the one file.
  const both = [m['workbench.open']({ tab: { id: '1' } }), m['workbench.open']({ tab: { id: '2' } })]
  await until(() => host.opened.length === 2)
  const [file, ...more] = files(),
    at = join(top, file!),
    { id, tabs } = JSON.parse(readFileSync(at, 'utf8'))
  assert.deepEqual([more, tabs, s.started.length], [[], [], 1])
  assert.deepEqual(new Set(host.opened), new Set([`.orca/database-tool/${file}`]))
  assert.equal(readFileSync(join(top, '.gitignore'), 'utf8'), '*\n')
  assert.deepEqual(await m['workbench.take']({ id }), [{ id: '1' }, { id: '2' }])
  assert.deepEqual(await Promise.all(both), [{ opened: true }, { opened: true }])
  // Only Orca writes there from now on, and what it wrote stays.
  assert.equal(await m['workbench.write']({ id, text: '' }), false)
  const kept = JSON.stringify({ version: 1, tabs: [{ id: 'draft' }], id })
  writeFileSync(at, kept)
  const again = m['workbench.open']({ tab: { id: '3' } })
  await until(() => host.opened.length === 3)
  assert.deepEqual([await m['workbench.take']({ id }), await again], [[{ id: '3' }], { opened: true }])
  assert.deepEqual(await m['workbench.open']({}), { opened: true })
  assert.equal(readFileSync(at, 'utf8'), kept)
  // Its tab was closed and the file deleted: Orca would go on showing that it is not there.
  rmSync(top, { recursive: true })
  const back = m['workbench.open']({ tab: { id: '5' } })
  await until(() => host.opened.length === 5)
  assert.deepEqual(files(), [file])
  assert.deepEqual([await m['workbench.take']({ id }), await back], [[{ id: '5' }], { opened: true }])
  // Deleted, it is made again.
  rmSync(top, { recursive: true })
  assert.deepEqual(await m['workbench.open']({}), { opened: true })
  assert.deepEqual([files(), JSON.parse(readFileSync(at, 'utf8')).id], [[file], id])
  // So it is before Orca, started again, is told to open it: it would go on showing that it is not there.
  const next = await orca(machine, root)
  await next.host.storage.set('workbenches', await host.storage.get('workbenches'))
  await next.see()
  rmSync(top, { recursive: true })
  const late = next.m['workbench.open']({ tab: { id: '4' } })
  await until(() => next.host.opened.length === 1)
  assert.deepEqual(files(), [file])
  assert.deepEqual([await next.m['workbench.take']({ id }), await late], [[{ id: '4' }], { opened: true }])
})
test('each workspace has a workbench of its own, also when a folder is kept in sync', async () => {
  await box()
  const { root, files } = shop('synced'),
    { m, host, see } = await orca(machine, root),
    old = { id: 'w', path: root }
  mkdirSync(join(root, '.orca/database-tool'), { recursive: true })
  // It came from the computer where it was made.
  writeFileSync(join(root, '.orca/database-tool/workbench.orcadb'), '{"version":1,"tabs":[],"id":"of this computer"}')
  await host.storage.set('workbenches', { 'of this computer': 'here' })
  await see()
  assert.deepEqual(await m['workbench.open']({}), { opened: true })
  const [mine] = files().filter((x) => x !== 'workbench.orcadb'),
    { id } = JSON.parse(readFileSync(join(root, '.orca/database-tool', mine!), 'utf8'))
  assert.deepEqual(await host.storage.get('workbenches'), { 'of this computer': 'here', [id]: old.id })
})
test('without SSH the workbench is made over a terminal of Orca', async () => {
  config('')
  const t = await terminals(there),
    { root, files } = shop('term'),
    { m, see } = await orca(machine, root)
  await see()
  assert.deepEqual(await m['workbench.open']({}), { opened: true })
  assert.deepEqual([files().length, t.list.length], [1, 1])
})
test('where no workbench can be made it is said why, and nothing is left there', async () => {
  await box()
  const gone = await orca(machine, join(there, 'gone'))
  await gone.see()
  const r = await gone.m['workbench.open']({ tab: { id: '1' } })
  assert.deepEqual([r.opened, r.reason], [false, 'remote'])
  assert.match(r.why!, /gone/)
  assert.ok(!existsSync(join(there, 'gone')))
  assert.deepEqual(gone.host.opened, [])
  // The tab waits for one that is made by hand.
  assert.deepEqual(await gone.m['workbench.take']({ id: 'by hand' }), [{ id: '1' }])
  // Somebody said that this is not the way to that machine.
  const { root, files } = shop('not-there'),
    here = await orca(machine, root)
  await here.m['route.set']({ place: 'A', alias: '' })
  assert.deepEqual((await here.m['workbench.open']({})).opened, false)
  assert.deepEqual(files(), [])
})
test('a workspace of another Orca on this computer needs no way there', async () => {
  config('')
  const { root, files } = shop('same'),
    { m, see } = await orca({ ...machine, here: true }, root)
  await see()
  assert.deepEqual(await m['workbench.open']({}), { opened: true })
  assert.equal(files().length, 1)
})
test('a workbench made before opens also when there is no way to its machine', async () => {
  const s = await box(),
    { root, files } = shop('no-way'),
    { m, host, see } = await orca(machine, root)
  await see()
  assert.deepEqual(await m['workbench.open']({}), { opened: true })
  const id = files()[0]!.split('/')[0]!
  await m['route.set']({ place: 'A', alias: '' })
  const late = m['workbench.open']({ tab: { id: '1' } })
  await until(() => host.opened.length === 2)
  assert.deepEqual([await m['workbench.take']({ id }), await late, s.started.length], [[{ id: '1' }], { opened: true }, 1])
})
test('workbenches noted at the same time are all kept', async () => {
  await box()
  const { root, files } = shop('at-once'),
    { m, host, see } = await orca(machine, root),
    { set } = host.storage
  await host.storage.set('workbenches', { old: 'of before' })
  await see()
  // As slow as a disk can be.
  host.storage.set = async (k, v) => {
    await new Promise((ok) => setTimeout(ok, 200))
    await set(k, v)
  }
  const made = m['workbench.open']({})
  await until(() => files().length === 1)
  await Promise.all([made, ...['a', 'b'].map((id) => m['workbench.take']({ id }))])
  assert.deepEqual(await host.storage.get('workbenches'), { old: 'of before', a: 'w', b: 'w', [files()[0]!.split('/')[0]!]: 'w' })
})
