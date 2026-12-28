import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Service } from '../../src/worker/service.ts'
import { start } from '../host.ts'
import { PW, at, connect, ok } from './env.ts'
const pg = { kind: 'postgres' as const, ...at('postgres', 5432), user: 'postgres' }

test('a lost connection ends its transaction, and says so', async () => {
  const h = await connect(pg)
  try {
    await h.m['tx.mode']({ ds: h.ds, session: 's', mode: 'manual' })
    const pid = Number((await h.rows('select pg_backend_pid()'))[0]![0])
    ok(await h.run(`select pg_terminate_backend(${pid})`, { session: 'killer' }))
    await new Promise((r) => setTimeout(r, 200))
    await assert.rejects(h.run('select 1'), /what was not committed with it/)
    ok(await h.run('select 1'))
    await h.m['tx.finish']({ ds: h.ds, session: 's', how: 'rollback' })
    ok(await h.run('select 1'))
    const bad = await h.run('select 1/0')
    assert.ok(bad.statements[0]!.error)
    await assert.rejects(h.m['tx.finish']({ ds: h.ds, session: 's', how: 'commit' }), /rolled everything back/)
  } finally {
    await h.service.stop()
  }
})
test('error position, notices, parameters, big cells, several databases', async () => {
  const h = await connect(pg)
  try {
    const e = (await h.run('select 1 as a,\n  nope from pg_class')).statements[0]!
    assert.equal('select 1 as a,\n  nope from pg_class'.slice(e.errorPos! - 1).startsWith('nope'), true)
    assert.deepEqual(ok(await h.run("do $$ begin raise notice 'hi'; end $$")).statements[0]!.messages, ['NOTICE: hi'])
    const j = await h.wait(
      await h.m['exec.start']({
        ds: h.ds,
        session: 's',
        maxRows: 5,
        statements: [{ text: 'select $1::int + 1, $2::text', params: [{ value: '41' }, { value: "a'b" }] }]
      })
    )
    assert.deepEqual((await h.m['result.page']({ id: j.statements[0]!.result!.id, offset: 0, limit: 1 })).rows, [[42, "a'b"]])
    const big = ok(await h.run("select repeat('漢', 500000), generate_series(1, 3)")).statements[0]!.result!,
      p = await h.m['result.page']({ id: big.id, offset: 0, limit: 10 })
    assert.deepEqual(p.cut, ['0,0', '1,0', '2,0'])
    assert.equal(((await h.m['result.cell']({ id: big.id, row: 1, col: 0 })) as string).length, 500000)
    await h.run('drop database if exists "odbt two"')
    ok(await h.run('create database "odbt two"'))
    assert.ok((await h.m['tree.catalogs']({ ds: h.ds })).some((c) => c.name === 'odbt two'))
    const o = await h.run('select current_database()', { catalog: 'odbt two' })
    assert.deepEqual((await h.m['result.page']({ id: o.statements[0]!.result!.id, offset: 0, limit: 1 })).rows, [['odbt two']])
    h.service.sessions.closeWhere((_d, c) => c === 'odbt two')
    await new Promise((r) => setTimeout(r, 200))
    ok(await h.run('drop database "odbt two"'))
    await h.run('analyze')
    ok(await h.run('create temp table z(a int)'))
    assert.ok((await h.m.plan({ ds: h.ds, session: 's', sql: 'insert into z values (1)', analyze: true })).length)
    assert.deepEqual(await h.rows('select count(*) from z'), [[0]], 'EXPLAIN ANALYZE left nothing behind')
  } finally {
    await h.service.stop()
  }
})
test('a source lists only the databases chosen for it', async () => {
  const my = { kind: 'mysql' as const, ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' as const } }
  for (const [src, tree] of [
    [pg, 'tree.catalogs'],
    [my, 'tree.schemas']
  ] as const) {
    const h = await connect(src),
      names = async () => (await h.m[tree]({ ds: h.ds })).map((x) => x.name),
      saved = () => (h.host.data.get('dataSources') as any[])[0]
    try {
      for (const n of ['odbt_a', 'odbt_b', 'odbt_c']) {
        await h.run(`drop database if exists ${n}`)
        ok(await h.run(`create database ${n}`))
      }
      const { sources } = await h.m.hello(),
        every = await h.m['ds.databases']({ source: sources[0]! }),
        now = every.filter((x) => x.current).map((x) => x.name)
      assert.deepEqual(
        await names(),
        every.map((x) => x.name)
      )
      assert.ok(['odbt_a', 'odbt_b', 'odbt_c'].every((n) => every.some((x) => x.name === n)))
      await h.m['ds.assign']({ id: h.ds, databases: ['odbt_a', 'odbt_c', 'gone'] })
      assert.deepEqual((await names()).sort(), ['odbt_a', 'odbt_c', ...now].sort(), 'those chosen, and the one it is connected to')
      assert.equal((await h.m['ds.databases']({ source: saved() })).length, every.length, 'the list to choose from stays whole')
      // The projects are another choice, and neither touches the other.
      await h.m['ds.assign']({ id: h.ds, projects: [{ key: 'a', name: 'A' }] })
      assert.deepEqual([saved().databases, saved().projects.length], [['odbt_a', 'odbt_c', 'gone'], 1])
      await h.m['ds.assign']({ id: h.ds, databases: [] })
      assert.ok(!('databases' in saved()) && saved().projects.length === 1)
      assert.deepEqual(
        await names(),
        every.map((x) => x.name)
      )
      await assert.rejects(h.m['ds.databases']({ source: { ...sources[0]!, id: 'new' }, secrets: { password: 'wrong' } }))
      for (const n of ['odbt_a', 'odbt_b', 'odbt_c']) ok(await h.run(`drop database ${n}`))
    } finally {
      await h.service.stop()
    }
  }
})
test('copy between databases', async () => {
  const h = await connect(pg),
    my = await connect({ kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } })
  try {
    const { source } = await h.m['ds.save']({ source: { ...(await my.m.hello()).sources[0]!, id: 'my' }, secrets: { password: PW } })
    ok(
      await h.run(
        "drop table if exists public.cp; create table public.cp(id int primary key, name varchar(50) not null, amount numeric(12,4), at timestamp, ok boolean, j jsonb, bin bytea); insert into public.cp select i, 'n' || i || E'\\\\ \\'q', i * 1.5, timestamp '2024-01-01 00:00:00.5' + i * interval '1 day', i % 2 = 0, '{\"a\":1}', '\\x00ff' from generate_series(1, 700) i"
      )
    )
    ok(await h.run('drop table if exists public.cp2'))
    ok(await my.run('drop table if exists app.cp'))
    const s = await h.wait(
      await h.m['copy.start']({
        from: { ds: h.ds, ref: { schema: 'public', name: 'cp', kind: 'table' } },
        to: { ds: source.id, ref: { schema: 'app', name: 'cp', kind: 'table' } },
        create: true
      })
    )
    assert.equal(s.error, undefined)
    assert.deepEqual(s.value, { rows: 700, left: [], failed: [] })
    assert.deepEqual((await my.rows('select id, name, amount, at, ok, bin from app.cp where id = 2'))[0], [
      2,
      "n2\\ 'q",
      '3.0000',
      '2024-01-03 00:00:00.500000',
      1,
      '0x00ff'
    ])
    const b = await h.wait(
      await h.m['copy.start']({
        from: { ds: source.id, ref: { schema: 'app', name: 'cp', kind: 'table' } },
        to: { ds: h.ds, ref: { schema: 'public', name: 'cp2', kind: 'table' } },
        create: true
      })
    )
    assert.equal(b.error, undefined)
    assert.deepEqual(
      await h.rows(
        'select count(*) from public.cp a join public.cp2 b on a.id = b.id and a.name = b.name and a.amount = b.amount and a.bin = b.bin'
      ),
      [[700]]
    )
    ok(await h.run('drop table public.cp; drop table public.cp2'))
    ok(await my.run('drop table app.cp'))
  } finally {
    await h.service.stop()
    await my.service.stop()
  }
})
test('passwords: encrypted store, memory only without one, never in plain storage', async () => {
  for (const secrets of [true, false]) {
    const h = await start({ secrets }),
      r = await h.m['ds.save']({
        source: { id: 'a', name: 'x', ...pg, options: { api_key: 'k3y', properties: 'AWS_SESSION_TOKEN:t0k' } },
        secrets: { password: PW }
      })
    assert.equal(r.kept, secrets)
    const shown = JSON.stringify([r, await h.m.hello(), await h.m['ds.duplicate']({ id: 'a' }), h.host.posts])
    for (const secret of [PW, 'k3y', 't0k']) assert.ok(!shown.includes(secret), 'what is kept never comes back')
    await h.m['ds.delete']({ id: (await h.m.hello()).sources[1]!.id })
    // Saved again as the page has it, they are still there.
    await h.m['ds.save']({ source: r.source })
    if (secrets) assert.match(h.host.secretData.get('a.options')!, /k3y.*t0k/)
    assert.ok(!JSON.stringify([...h.host.data]).includes(PW))
    assert.ok((await h.m['tree.schemas']({ ds: 'a' })).length)
    for (const x of [`PASSWORD=${PW}`, `passcode=${PW}`, `credential=${PW}`, 'password=true!x', 'access-key=k3y', 'secret-key=k3y'])
      await assert.rejects(
        h.m['ds.save']({ source: { id: 'b', name: 'x', kind: 'jdbc', jdbc: { url: `jdbc:h2:x;${x}` } } }),
        /password field/
      )
    await h.m['ds.save']({
      source: { id: 'b', name: 'x', kind: 'jdbc', jdbc: { url: 'jdbc:h2:x;useCredentials=true;storesPassword=false' } }
    })
    await h.m['ds.delete']({ id: 'a' })
    assert.equal(h.host.secretData.size, 0)
    await h.service.stop()
  }
  const h = await connect(pg)
  await h.run("create role nobody_x password 'hunter2'")
  await h.run('drop role if exists nobody_x')
  assert.ok(!JSON.stringify(await h.m['history.list']()).includes('hunter2'))
  await h.service.stop()
})
test('a server that wants a password, and none is set', async () => {
  const h = await start()
  try {
    await assert.rejects(
      h.m['ds.test']({ source: { id: 'x', name: 'x', ...pg }, secrets: {} }),
      /^DbError: This server asks for a password and none is set$|^Error: This server asks for a password and none is set$/
    )
  } finally {
    await h.service.stop()
  }
})
test('workbench file, .env detection, remote workspace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'odbt-ws-'))
  try {
    writeFileSync(join(dir, '.env'), 'A=1\nDATABASE_URL="postgres://u:p@h/db"\n')
    const h = await start({
      workspaces: [{ id: 'w', path: dir, name: 'proj', local: true, focused: true, project: { key: 'local|p', name: 'proj' } }]
    })
    assert.deepEqual(await h.m['workbench.open']({}), { opened: true })
    assert.equal(readFileSync(join(dir, '.orca/database-tool/.gitignore'), 'utf8'), '*\n')
    assert.deepEqual(h.host.opened, ['.orca/database-tool/workbench.orcadb'])
    const file = () => JSON.parse(readFileSync(join(dir, '.orca/database-tool/workbench.orcadb'), 'utf8'))
    // Those of earlier versions move there.
    for (const old of ['.orca-db', '.orca/database']) {
      rmSync(join(dir, '.orca'), { recursive: true })
      mkdirSync(join(dir, old), { recursive: true })
      writeFileSync(join(dir, old, 'workbench.orcadb'), JSON.stringify({ version: 1, tabs: [{ id: old }] }))
      await h.m['workbench.open']({})
      assert.deepEqual(file().tabs, [{ id: old }])
      assert.equal(existsSync(join(dir, old)), false)
    }
    // What is meant for the main area waits there for a workbench of that workspace.
    assert.deepEqual(await h.m['workbench.open']({ tab: { id: '1' } }), { opened: true })
    assert.deepEqual(await h.m['workbench.take']({ id: 'of another workspace' }), [])
    assert.deepEqual(await h.m['workbench.take']({ id: file().id }), [{ id: '1' }])
    assert.deepEqual(await h.m['workbench.take']({ id: file().id }), [])
    // The plugin writes that file itself, and no other.
    const { id } = file(),
      text = JSON.stringify({ version: 1, tabs: [], id })
    assert.equal(await h.m['workbench.write']({ id, text }), true)
    assert.equal(await h.m['workbench.file']({ id }), text)
    assert.equal(await h.m['workbench.write']({ id: 'of another workspace', text: '' }), false)
    writeFileSync(join(dir, '.orca/database-tool/workbench.orcadb'), '{"id":"else"}')
    assert.equal(await h.m['workbench.write']({ id, text }), false)
    assert.deepEqual(file(), { id: 'else' })
    // Orca puts what + makes at the root: Git on this computer does not list it, also in a worktree.
    writeFileSync(join(dir, 'untitled.orcadb'), '')
    mkdirSync(join(dir, 'repo/worktrees/x'), { recursive: true })
    writeFileSync(join(dir, 'repo/worktrees/x/commondir'), '../..\n')
    writeFileSync(join(dir, '.git'), `gitdir: ${join(dir, 'repo/worktrees/x')}\n`)
    for (let i = 0; i < 2; i++) await h.m['workbench.take']({ id: `n${i}` })
    assert.equal(readFileSync(join(dir, 'repo/info/exclude'), 'utf8'), '/untitled*.orcadb\n')
    assert.deepEqual(
      (await h.m['ds.detect']()).map((d) => [d.source.host, d.password, d.from]),
      [['h', 'p', 'proj/.env · DATABASE_URL']]
    )
    const r = await start({
      workspaces: [{ id: 'w', path: '/nope', name: 'x', local: false, focused: true, project: { key: 'r|p', name: 'x' } }]
    })
    const why = 'Orca does not say which machine this workspace is on'
    assert.deepEqual(await r.m['workbench.open']({}), { opened: false, reason: 'remote', why })
    // Once a workbench was open there, it is opened again by the name Orca gave it.
    assert.deepEqual(await r.m['workbench.open']({ tab: { id: '2' } }), { opened: false, reason: 'remote', why })
    assert.deepEqual(await r.m['workbench.take']({ id: 'r' }), [{ id: '2' }])
    const again = r.m['workbench.open']({ tab: { id: '3' } })
    await new Promise((ok) => setTimeout(ok, 500))
    assert.deepEqual(
      [r.host.opened, await r.m['workbench.take']({ id: 'r' }), await again],
      [['untitled.orcadb'], [{ id: '3' }], { opened: true }]
    )
    // What a tab holds beyond its file: the later value stays, and closing the tab ends it.
    await r.m['kept.set']({ id: '3', part: 'a', value: 2, n: 2 })
    await r.m['kept.set']({ id: '3', part: 'a', value: 1, n: 1 })
    assert.deepEqual(await r.m['kept.get']({ id: '3' }), { a: 2 })
    await r.m['session.close']({ session: '3' })
    assert.deepEqual(await r.m['kept.get']({ id: '3' }), {})
    // The oldest go when it is too much, except edits.
    await r.m['kept.set']({ id: 'e', part: 'edits', value: { added: [] }, n: 1 })
    for (let i = 0; i < 40; i++) await r.m['kept.set']({ id: `k${i}`, part: 'outs', value: 'x'.repeat(1 << 20), n: 1 })
    assert.deepEqual(
      [await r.m['kept.get']({ id: 'e' }), await r.m['kept.get']({ id: 'k0' }), Object.keys(await r.m['kept.get']({ id: 'k39' }))],
      [{ edits: { added: [] } }, {}, ['outs']]
    )
    await r.service.stop()
    await h.service.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('sources belong to projects', async () => {
  const ws = (id: string, key: string, focused = false) => ({
      id,
      path: `/nowhere/${id}`,
      name: id,
      local: true,
      focused,
      project: { key, name: key.toUpperCase() }
    }),
    h = await start({ workspaces: [ws('a1', 'a', true), ws('a2', 'a'), ws('b1', 'b')] })
  try {
    const at = async (workspaceId?: string | null) => (await h.m.hello(workspaceId === undefined ? {} : { workspaceId })).project?.key
    assert.deepEqual([await at(), await at('a2'), await at('b1'), await at('gone'), await at(null)], ['a', 'a', 'b', undefined, undefined])
    const a = { key: 'a', name: 'A' },
      b = { key: 'b', name: 'B' }
    assert.deepEqual((await h.m.hello()).projects, [a, b])
    const s = (
      await h.m['ds.save']({
        source: { id: '', name: 'one', kind: 'sqlite', file: '/x.db', projects: [{ key: 'a', name: 'A', more: 1 } as any, b] },
        secrets: { password: 'pw' }
      })
    ).source
    assert.deepEqual(s.projects, [a, b])
    await h.m['ds.assign']({ id: s.id, projects: [b] })
    assert.deepEqual((await h.m.hello()).sources[0]!.projects, [b])
    assert.deepEqual((await h.m['ds.duplicate']({ id: s.id })).projects, [b])
    await h.m['ds.assign']({ id: s.id, projects: [] })
    assert.ok(!('projects' in (h.host.data.get('dataSources') as any[])[0]))
    assert.ok(!('projects' in (await h.m['ds.save']({ source: { ...s, id: 'none', projects: [] } })).source))
    await assert.rejects(h.m['ds.assign']({ id: 'nope', projects: [] }), /no longer exists/)
    // Moved: the copy and two more, among each other, into a group and between projects.
    for (const id of ['x', 'y']) await h.m['ds.save']({ source: { ...s, id, name: id, projects: [a] } })
    const [one, copy] = (await h.m.hello()).sources.map((x) => x.id) as [string, string],
      list = async () => (await h.m.hello()).sources.map((x) => [x.id, x.folder, x.projects?.map((q) => q.key).join()])
    await h.m['ds.delete']({ id: 'none' })
    await h.m['ds.move']({ ids: ['y', 'x'], folder: 'G', near: { id: one, after: false } })
    assert.deepEqual(await list(), [
      ['y', 'G', 'a'],
      ['x', 'G', 'a'],
      [one, undefined, undefined],
      [copy, undefined, 'b']
    ])
    await h.m['ds.move']({ ids: ['y'], project: { from: 'a', to: b }, near: { id: copy, after: true } })
    await h.m['ds.move']({ ids: ['x'], project: { to: b } })
    await h.m['ds.move']({ ids: [copy], folder: 'G', project: { from: 'b', to: null } })
    assert.deepEqual(await list(), [
      ['x', 'G', 'a,b'],
      [one, undefined, undefined],
      [copy, 'G', undefined],
      ['y', 'G', 'b']
    ])
    await h.m['ds.move']({ ids: ['x', 'y'], folder: '' })
    assert.deepEqual(
      (await list()).map((x) => x[1]),
      [undefined, undefined, 'G', undefined]
    )
    await assert.rejects(h.m['ds.move']({ ids: ['nope'], folder: 'G' }), /no longer exists/)
    // What version 0.1.0 saved.
    const { projects: _, ...old } = s
    await h.host.storage.set('dataSources', [
      { ...old, project: a },
      { ...old, id: 'all' }
    ])
    await h.service.start()
    assert.deepEqual((await h.m.hello()).sources, [
      { ...old, projects: [a] },
      { ...old, id: 'all' }
    ])
  } finally {
    await h.service.stop()
  }
})
test('a kept password goes to the server it was entered for, and to no other one', async () => {
  let calls = 0
  const trap = net.createServer((s) => {
    calls++
    s.destroy()
  })
  await new Promise<void>((ok) => trap.listen(0, '127.0.0.1', ok))
  const { port } = trap.address() as net.AddressInfo,
    moved = { ...pg, host: '127.0.0.1', port },
    h = await start(),
    again = (e: any) => e.code === 'NO_PASSWORD' || assert.fail(e.message)
  try {
    await h.m['ds.save']({ source: { id: 'a', name: 'x', ...pg }, secrets: { password: PW } })
    // Neither from a form that is not saved, nor from one that is, nor from a copy.
    await assert.rejects(h.m['ds.test']({ source: { id: 'a', name: 'x', ...moved } }), again)
    await assert.rejects(h.m['ds.databases']({ source: { id: 'a', name: 'x', ...moved } }), again)
    await h.m['ds.save']({ source: { id: 'a', name: 'x', ...moved } })
    await assert.rejects(h.m['tree.schemas']({ ds: 'a' }), again)
    const copy = await h.m['ds.duplicate']({ id: 'a' })
    await assert.rejects(h.m['tree.schemas']({ ds: copy.id }), again)
    await assert.rejects(
      h.m['ds.test']({
        source: { id: 'a', name: 'x', ...pg, ssh: { enabled: true, host: '127.0.0.1', port, user: 'u', auth: 'password' } }
      }),
      again
    )
    assert.equal(calls, 0)
    // Changed back, or entered for the other one, it is used; and only that one.
    await h.m['ds.save']({ source: { id: 'a', name: 'x', ...pg } })
    assert.ok((await h.m['tree.schemas']({ ds: 'a' })).length)
    await assert.rejects(h.m['ds.test']({ source: { id: 'a', name: 'x', ...moved }, secrets: { password: 'new' } }))
    assert.equal(calls > 0, true)
    await h.m['ds.save']({ source: { id: 'a', name: 'x', ...moved }, secrets: { password: 'new' } })
    await assert.rejects(h.m['ds.test']({ source: { id: 'a', name: 'x', ...pg } }), again)
    // One without a password is not asked for one.
    await h.m['ds.save']({ source: { id: 'n', name: 'n', ...moved } })
    await h.m['ds.save']({ source: { id: 'n', name: 'n', ...pg } })
    await assert.rejects(h.m['tree.schemas']({ ds: 'n' }), (e: any) => e.code !== 'NO_PASSWORD')
    // After an update nobody is asked again; a server changed in the stored list behind the plugin is another one.
    h.host.data.delete('secretsFor')
    const next = new Service(h.host)
    await next.start()
    await assert.rejects(next.methods['tree.schemas']({ ds: 'a' }), (e: any) => e.code !== 'NO_PASSWORD')
    await next.stop()
    h.host.data.set('dataSources', [{ id: 'a', name: 'x', ...pg }])
    const last = new Service(h.host)
    await last.start()
    await assert.rejects(last.methods['tree.schemas']({ ds: 'a' }), again)
    await last.stop()
    assert.ok(!JSON.stringify([...h.host.data]).includes('new"'))
    // A key store that takes nothing for a while: the old password is still in it afterwards, and is not for the new server.
    await h.m['ds.save']({ source: { id: 'k', name: 'k', ...pg }, secrets: { password: PW } })
    const { set } = h.host.secrets
    h.host.secrets.set = async () => Promise.reject(new Error('locked'))
    const kept = await h.m['ds.save']({ source: { id: 'k', name: 'k', ...moved }, secrets: { password: 'new' } })
    assert.equal(kept.kept, false)
    await assert.rejects(h.m['tree.schemas']({ ds: 'k' }), (e: any) => e.code !== 'NO_PASSWORD', 'until then the new one is used')
    h.host.secrets.set = set
    assert.equal(h.host.secretData.get('k.password'), PW)
    const later = new Service(h.host)
    await later.start()
    await assert.rejects(later.methods['tree.schemas']({ ds: 'k' }), again)
    await later.stop()
  } finally {
    trap.close()
    await h.service.stop()
  }
})

test('a connection closed to agents stays closed, whatever becomes of writing it down', async () => {
  const h = await connect(pg),
    on = (ids: string[], on: boolean) => h.m['agents.set']({ ids, on }),
    kept = async () => {
      const next = new Service(h.host)
      await next.start()
      try {
        return (await next.methods['agents.get']()).on
      } finally {
        await next.stop()
      }
    },
    { storage } = h.host,
    { set } = storage
  try {
    for (const id of ['a', 'b']) await h.m['ds.save']({ source: { id, name: id, ...pg } })
    await on(['a', 'b'], true)
    assert.deepEqual(await kept(), ['a', 'b'])
    storage.set = async (k, v) => (k === 'agents' ? Promise.reject(new Error('no room')) : set(k, v))
    await assert.rejects(on(['a'], false), /no room/)
    assert.deepEqual((await h.m['agents.get']()).on, ['b'])
    storage.set = set
    await on(['a'], false)
    assert.deepEqual(await kept(), ['b'])
    // The older of two is the slower one.
    await on(['a'], true)
    let slow = 50
    storage.set = async (k, v) => {
      const l = structuredClone(v)
      await new Promise((ok) => setTimeout(ok, (slow -= 40)))
      return set(k, l)
    }
    await Promise.all([on(['a'], false), on(['b'], false)])
    storage.set = set
    assert.deepEqual(await kept(), [])
  } finally {
    storage.set = set
    await h.service.stop()
  }
})
