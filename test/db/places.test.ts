import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import dns from 'node:dns'
import net from 'node:net'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import type { DataSource } from '../../src/shared/types.ts'
import { postgres } from '../../src/worker/drivers/postgres.ts'
import type { Machine } from '../../src/worker/machine.ts'
import type { Host } from '../../src/worker/service.ts'
import { carried } from '../../src/worker/tunnel.ts'
import { type Harness, start } from '../host.ts'
import { PW, at } from './env.ts'
import { config, home, key, server } from './ssh-server.ts'
import { ORCA } from '../../src/shared/places.ts'

const open: Harness[] = [],
  db = at('postgres', 5432),
  pg = (id: string, more: Partial<DataSource> = {}): DataSource => ({
    id,
    name: id,
    kind: 'postgres',
    host: 'localhost',
    port: 5432,
    user: 'postgres',
    ...more
  }),
  ref = { schema: 'public', name: 't', kind: 'table' as const }
/** An Orca with one project here, on machine A and on machine B, and which of them is in view. */
async function orca(machineOf?: Host['machineOf']) {
  const spaces = ['', 'A', 'B'].map((place) => ({
      id: `w${place}`,
      path: '/nowhere/shop',
      name: 'main',
      local: !place,
      focused: false,
      place,
      project: { key: `p${place}`, name: 'shop' }
    })),
    h = await start({ workspaces: spaces, ...(machineOf ? { machineOf } : {}) })
  open.push(h)
  return {
    ...h,
    spaces,
    see: async (place: string | null) => {
      for (const w of spaces) w.focused = w.id === `w${place}`
      return h.m.hello()
    }
  }
}
const code = (c: string) => (e: any) => e.code === c || assert.fail(`${e.code}: ${e.message}`)
afterEach(async () => {
  for (const h of open.splice(0)) await h.service.stop()
})

test('one list on every machine, and each goes out from its own', async () => {
  const k = key('route'),
    a = await server({ key: k, map: { 'localhost:5432': db, 'db.example.com:5432': db } }),
    b = await server({ password: 'only b', map: { 'db.example.com:5432': db } })
  config(
    `Host a\n  HostName 127.0.0.1\n  Port ${a.port}\n  User u\n  IdentityFile ~/.ssh/route\nHost b\n  HostName 127.0.0.1\n  Port ${b.port}\n  User u\n  IdentityFile ~/.ssh/none\n`
  )
  const { m, host, see } = await orca()
  await m['ds.save']({ source: pg('loc', { projects: [{ key: 'pA', name: 'shop' }] }), secrets: { password: 'of this computer' } })
  await m['ds.save']({ source: pg('far', { host: 'db.example.com', projects: [{ key: 'p', name: 'shop' }] }), secrets: { password: PW } })
  const views = [await see(''), await see('A'), await see('B')]
  assert.deepEqual(
    views.map((h) => [h.at, h.project!.key, h.sources.map((s) => [s.id, s.projects![0]!.key])]),
    ['', 'A', 'B'].map((p) => [
      p ? { place: p, by: null, finding: true } : { place: p, by: '' },
      'p',
      [
        [p ? `loc@${p}` : 'loc', 'p'],
        [p ? `far@${p}` : 'far', 'p']
      ]
    ])
  )
  assert.deepEqual(views[1]!.also.sort(), ['p', 'pA', 'pB'])
  await assert.rejects(m['tree.schemas']({ ds: 'far@A' }), code('NO_ROUTE'))
  await m['route.test']({ place: 'A', alias: 'a' })
  await assert.rejects(m['route.test']({ place: 'A', alias: 'b' }), /SSH/)
  await assert.rejects(m['route.test']({ place: 'A', alias: 'b', secrets: { sshPassword: 'no' } }), /SSH/)
  await m['route.test']({ place: 'A', alias: 'b', secrets: { sshPassword: 'only b' } })
  await m['route.set']({ place: 'A', alias: 'a' })
  await m['route.set']({ place: 'B', alias: 'b', secrets: { sshPassword: 'only b' } })
  assert.deepEqual(
    [(await see('A')).at, (await see('B')).at],
    [
      { place: 'A', by: 'a' },
      { place: 'B', by: 'b' }
    ]
  )
  // The same address is the same server: its password is entered once.
  assert.ok((await m['tree.schemas']({ ds: 'far@A' })).length)
  assert.deepEqual((await m.hello()).connected, ['far@A'], 'connected on one machine only')
  assert.ok((await m['tree.schemas']({ ds: 'far@B' })).length)
  assert.deepEqual([a.forwards, b.forwards], [['db.example.com:5432'], ['db.example.com:5432']])
  // localhost is another one on each.
  await assert.rejects(m['tree.schemas']({ ds: 'loc@A' }), code('NO_PASSWORD'))
  assert.equal(a.forwards.length, 1, 'nobody was asked with the wrong password')
  await m['ds.save']({ source: pg('loc@A', { projects: [{ key: 'p', name: 'shop' }] }), secrets: { password: PW } })
  assert.ok((await m['tree.schemas']({ ds: 'loc@A' })).length)
  assert.equal(a.forwards.at(-1), 'localhost:5432')
  await assert.rejects(m['tree.schemas']({ ds: 'loc@B' }), code('NO_PASSWORD'))
  assert.equal(host.secretData.get('loc.password'), 'of this computer')
  // An empty one says that the server there asks for none.
  await m['ds.save']({ source: pg('loc@B', { projects: [{ key: 'p', name: 'shop' }] }), secrets: { password: '' } })
  await assert.rejects(m['tree.schemas']({ ds: 'loc@B' }), /SSH host cannot reach/)
  assert.ok(!JSON.stringify([...host.data]).includes('only b'))
  assert.ok(!JSON.stringify([...host.data]).includes(PW))
  // A copy has the same passwords, and nothing stays behind.
  const copy = await m['ds.duplicate']({ id: 'loc@A' })
  assert.match(copy.id, /@A$/)
  assert.ok((await m['tree.schemas']({ ds: copy.id })).length)
  for (const id of [copy.id, 'loc@B', 'far']) await m['ds.delete']({ id })
  assert.deepEqual([...host.secretData.keys()], ['host:b.sshPassword'])
  assert.deepEqual((await m.hello()).connected, [])
})
test('another way to a machine leads to another database, and says so to nobody else', async () => {
  const k = key('other'),
    a = await server({ key: k, map: { 'localhost:5432': db } }),
    b = await server({ key: k, map: { 'localhost:5432': db } }),
    entry = (n: string, { port }: { port: number }) =>
      `Host ${n}\n  HostName 127.0.0.1\n  Port ${port}\n  User u\n  IdentityFile ~/.ssh/other\n`
  config(entry('one', a) + entry('two', b) + entry('same', a))
  const { m, host } = await orca(),
    has = async (place: string) => !!(await m['tree.kept']({ ds: `s@${place}`, schema: 'public' })),
    told = () => host.posts.filter((x) => x.event === 'structure').map((x) => x.payload)
  await m['ds.save']({ source: pg('s', { ...db }), secrets: { password: PW } })
  for (const place of ['A', 'B']) {
    await m['route.set']({ place, alias: 'one' })
    await m['tree.model']({ ds: `s@${place}`, schema: 'public' })
    assert.ok(await has(place))
  }
  host.posts.length = 0
  await m['route.set']({ place: 'A', alias: 'two' })
  assert.deepEqual(told(), [{ ds: 's@A', catalog: '', gone: true }])
  assert.deepEqual([await has('A'), await has('B')], [false, true])
  // Over Orca it is not the one of the host before either.
  await m['route.set']({ place: 'A', alias: 'one' })
  assert.ok(await has('A'))
  // By another name it is the same server, and by the same name another one once the config says so.
  await m['route.set']({ place: 'A', alias: 'same' })
  assert.ok(await has('A'))
  config(entry('one', a) + entry('two', b) + entry('same', b))
  assert.equal(await has('A'), false)
  await m['route.set']({ place: 'A', alias: ORCA })
  assert.equal(await has('A'), false)
})
test('sessions, transactions and the way out belong to one machine', async () => {
  const k = key('tx'),
    a = await server({ key: k, map: { 'localhost:5432': db } }),
    text = (port: number) =>
      `Host x\n  HostName 127.0.0.1\n  Port ${port}\n  User u\n  IdentityFile ~/.ssh/tx\nHost y\n  HostName 127.0.0.1\n  Port ${port}\n  User u\n  IdentityFile ~/.ssh/tx\n`
  config(text(a.port))
  const { m, host, wait, see } = await orca()
  await m['ds.save']({ source: pg('s', { ...db }), secrets: { password: PW } })
  await m['route.set']({ place: 'A', alias: 'x' })
  const run = async (ds: string, session: string, sql: string) => {
    const j = await wait(await m['exec.start']({ ds, session, maxRows: 5, statements: [{ text: sql }] }))
    return j.error ?? j.statements[0]?.error
  }
  assert.equal(await run('s@A', 't1', 'begin'), undefined)
  assert.equal(await run('s', 't2', 'select 1'), undefined)
  await m['ds.disconnect']({ id: 's' })
  assert.deepEqual((await see('A')).connected, ['s@A'])
  await assert.rejects(m['ds.disconnect']({ id: 's@A' }), code('IN_TX'))
  await assert.rejects(m['ds.save']({ source: pg('s@A', { host: 'other.example.com' }) }), code('IN_TX'))
  await assert.rejects(m['route.set']({ place: 'A', alias: 'y' }), code('IN_TX'))
  await m['route.set']({ place: 'B', alias: '' })
  assert.deepEqual(await m['tabs.held']({ ids: ['t1', 't2'] }), { t1: 'tx' })
  await m['route.set']({ place: 'A', alias: 'y', force: true })
  assert.deepEqual((await m.hello()).connected, [])
  // B was said to go out from here, and a source can say so for every machine.
  const n = a.forwards.length
  assert.equal(await run('s@B', 't3', 'select 1'), undefined)
  const s = (await see('A')).sources[0]!
  await m['ds.save']({ source: { ...s, direct: true } })
  assert.equal(await run('s@A', 't4', 'select 1'), undefined)
  assert.equal(a.forwards.length, n)
  // A host that shows another key is not trusted, and there is no other way.
  await m['ds.save']({ source: s })
  host.data.set('sshHosts', { [`127.0.0.1:${a.port}`]: 'SHA256:other' })
  assert.match(String(await run('s@A', 't5', 'select 1')), /SSH host key .* changed/)
  await m['ds.forgetHost']({ host: `127.0.0.1:${a.port}` })
  config(text(1))
  assert.match(String(await run('s@A', 't5', 'select 1')), /SSH 127\.0\.0\.1:1/)
  config('Host z\n  HostName 127.0.0.1\n')
  assert.match(String(await run('s@A', 't5', 'select 1')), /y is no longer in/)
})
test('SSH hosts of the source come after the machine', async () => {
  const k = key('both'),
    a = await server({ key: k }),
    b = await server({ password: 'jump' }),
    host = (n: string, port: number) =>
      `Host ${n}\n  HostName 127.0.0.1\n  Port ${port}\n  User u\n  IdentityFile ~/.ssh/${n === 'a' ? 'both' : 'none'}\n`
  config(host('a', a.port) + host('b', b.port))
  const { m, host: h } = await orca()
  await m['route.set']({ place: 'A', alias: 'a' })
  await m['ds.save']({
    source: pg('s', { ...db, ssh: { enabled: true, host: '127.0.0.1', port: b.port, user: 'u', auth: 'password' } }),
    secrets: { password: PW, sshPassword: 'jump' }
  })
  assert.ok((await m['tree.schemas']({ ds: 's@A' })).length)
  assert.deepEqual([a.forwards, b.forwards], [[`127.0.0.1:${b.port}`], [`${db.host}:${db.port}`]])
  assert.ok(!a.tries.join().includes('jump'))
  // 127.0.0.1 of a machine is not the one of this computer, which known_hosts tells of.
  writeFileSync(join(home, '.ssh/known_hosts'), b.line.replace(/ssh-ed25519 .*/, a.line.split(' ').slice(1).join(' ').trim()) + '\n')
  await m['ds.disconnect']({ id: 's@A' })
  assert.ok((await m['tree.schemas']({ ds: 's@A' })).length)
  assert.deepEqual(Object.keys(h.data.get('sshHosts') as object).sort(), [`127.0.0.1:${a.port}`, `a>127.0.0.1:${b.port}`].sort())
})
test('an SSH host of the source that is led elsewhere takes along neither a line nor a structure, from here and from a machine', async () => {
  const k = key('own'),
    exit = await server({ key: k }),
    [one, two] = [await server({ key: k, map: { 'inner:5432': db } }), await server({ key: k, map: { 'inner:5432': db } })],
    hop = { a: await server({ key: k }), b: await server({ key: k }) },
    entry = (n: string, port: number, more = '') =>
      `Host ${n}\n  HostName 127.0.0.1\n  Port ${port}\n  User u\n  IdentityFile ~/.ssh/own\n${more}`,
    ssh = { enabled: true, host: '', port: 22, user: '', auth: 'key' as const, alias: 'inner' }
  config(entry('exit', exit.port))
  const { m } = await orca()
  await m['route.set']({ place: 'A', alias: 'exit' })
  for (const id of ['s', 'stays']) await m['ds.save']({ source: pg(id, { host: 'inner', ssh }), secrets: { password: PW } })
  for (const at of ['', '@A'])
    for (const [first, second, sees] of [
      [entry('inner', one.port), entry('inner', two.port), () => [one.forwards.length, two.forwards.length]],
      [
        entry('inner', one.port, '  ProxyJump hop\n') + entry('hop', hop.a.port),
        entry('inner', one.port, '  ProxyJump hop\n') + entry('hop', hop.b.port),
        () => [hop.a.forwards.length, hop.b.forwards.length]
      ]
    ] as const) {
      const of = (id: string) => ({ ds: id + at, schema: 'public' }),
        kept = async () => !!(await m['tree.kept'](of('s'))),
        lead = (x: string) => config(entry('exit', exit.port) + x)
      lead(first)
      await m['tree.model'](of('stays'))
      await m['tree.model'](of('s'))
      assert.ok(await kept())
      await m['ds.disconnect']({ id: 's' + at })
      assert.ok(await kept(), 'the same way')
      const [a, b] = sees()
      lead(second)
      assert.equal(await kept(), false, 'before anything connects')
      await m['tree.model'](of('s'))
      assert.deepEqual(sees(), [a, b! + 1], 'it goes the new way')
      assert.ok((await m['tree.schemas']({ ds: 'stays' + at })).length)
      assert.deepEqual(sees(), [a, b! + 1], 'the other one stays where it was')
      for (const id of ['s', 'stays']) await m['ds.disconnect']({ id: id + at })
      // One that leads nowhere is not taken for what it was.
      lead('')
      assert.equal(await kept(), false)
    }
})
test('what is read beside the explorer is not taken for its own where it went another way', async () => {
  const k = key('beside'),
    [one, two] = [await server({ key: k, map: { 'inner:5432': db } }), await server({ key: k, map: { 'inner:5432': db } })],
    lead = (port: number) => config(`Host inner\n  HostName 127.0.0.1\n  Port ${port}\n  User u\n  IdentityFile ~/.ssh/beside\n`),
    ssh = { enabled: true, host: '', port: 22, user: '', auth: 'key' as const, alias: 'inner' },
    { connect, describe } = postgres,
    from = new WeakMap<object, string>()
  let go = () => {},
    hold: Promise<void> | undefined
  // The same server behind both, so each line says which it is.
  postgres.connect = async (cfg) => {
    const n = two.forwards.length
    await hold
    const c = await connect.call(postgres, cfg)
    from.set(c, two.forwards.length > n || (hold && two.forwards.length) ? 'two' : 'one')
    return c
  }
  postgres.describe = async (c) => [{ name: from.get(c)!, kind: 'table', columns: [], indexes: [], foreignKeys: [] }]
  try {
    lead(one.port)
    const { m, host } = await orca(),
      of = { ds: 's', schema: 'public' },
      names = (l?: { name: string }[]) => l?.map((t) => t.name),
      settled = async () => {
        for (let n = 0; host.posts.filter((x) => x.event === 'structure' && (x.payload as any).schema === 'public').length === 0; n++) {
          assert.ok(n < 100)
          await new Promise((ok) => setTimeout(ok, 50))
        }
      }
    await m['ds.save']({ source: pg('s', { host: 'inner', ssh, databases: ['postgres'] }), secrets: { password: PW } })
    await m['tree.schemas']({ ds: 's' })
    await settled()
    assert.deepEqual(names((await m['tree.kept'](of))?.tables), ['one'])
    host.posts.length = 0
    lead(two.port)
    hold = new Promise((ok) => (go = ok))
    // The explorer stays where it is; the one beside it is still on its way elsewhere.
    await m['tree.schemas']({ ds: 's', fresh: true })
    for (let n = 0; !two.forwards.length && n < 40; n++) await new Promise((ok) => setTimeout(ok, 25))
    const model = m['tree.model'](of)
    setTimeout(go, 200)
    assert.deepEqual(names(await model), ['one'])
    await settled()
    // The one beside it still reads, there, and the line of the explorer breaks: that is said, and nobody goes there instead.
    const { describe: read } = postgres,
      stall = new Promise<void>((ok) => (go = ok))
    let reading = false,
      asked = 0
    postgres.describe = async (c, s, t) => {
      if (from.get(c) === 'two') {
        reading = true
        await stall
      } else {
        asked++
        throw new Error('cut')
      }
      return read(c, s, t)
    }
    host.posts.length = 0
    hold = undefined
    await m['tree.schemas']({ ds: 's', fresh: true })
    for (let n = 0; !reading && n < 100; n++) await new Promise((ok) => setTimeout(ok, 25))
    assert.ok(reading)
    const opened = two.forwards.length
    await assert.rejects(m['tree.model'](of), /^Error: cut$/)
    assert.deepEqual([two.forwards.length, asked], [opened, 1], 'it was no read of somebody else that failed')
    postgres.describe = read
    go()
    await settled()
    assert.deepEqual(names((await m['tree.kept'](of))?.tables), ['one'])
    assert.ok(!host.posts.some((x) => x.event === 'structure' && (x.payload as any).gone), 'the explorer is where it was')
    await m['ds.disconnect']({ id: 's' })
    assert.deepEqual(names((await m['tree.kept'](of))?.tables), ['two'])
  } finally {
    go()
    Object.assign(postgres, { connect, describe })
  }
})
test('two that wait for one read are both told that its line was cut, and none goes elsewhere', async () => {
  const k = key('both-wait'),
    [one, two] = [await server({ key: k, map: { 'inner:5432': db } }), await server({ key: k, map: { 'inner:5432': db } })],
    lead = (port: number) => config(`Host inner\n  HostName 127.0.0.1\n  Port ${port}\n  User u\n  IdentityFile ~/.ssh/both-wait\n`),
    { describe } = postgres
  let asked = 0
  try {
    lead(one.port)
    const { m } = await orca(),
      of = { ds: 's', schema: 'public' }
    await m['ds.save']({
      source: pg('s', { host: 'inner', ssh: { enabled: true, host: '', port: 22, user: '', auth: 'key', alias: 'inner' } }),
      secrets: { password: PW }
    })
    await m['tree.model'](of)
    postgres.describe = async (c) => {
      asked++
      lead(two.port)
      one.stop()
      while (c.open) await new Promise((ok) => setTimeout(ok, 20))
      throw new Error('cut')
    }
    const l = await Promise.allSettled([m['tree.model'](of), m['tree.model'](of)])
    assert.deepEqual(
      l.map((x) => x.status === 'rejected' && x.reason.message),
      ['cut', 'cut']
    )
    assert.deepEqual([asked, two.forwards.length], [1, 0])
  } finally {
    postgres.describe = describe
  }
})
test('a server that sends the plugin on to another address is followed from the machine, not from here', async () => {
  const k = key('onward'),
    mongo = at('mongo', 27017),
    a = await server({ key: k, map: { 'localhost:27017': mongo, 'elsewhere:9': db, 'localhost:5432': db } })
  config(`Host a\n  HostName 127.0.0.1\n  Port ${a.port}\n  User u\n  IdentityFile ~/.ssh/onward\n`)
  // Whatever a driver connects to while it is carried, in each of the ways Node knows.
  const ports: string[] = [],
    way = {
      port: 1,
      to: async (host: string, port: number) => {
        ports.push(`${host}:${port}`)
        if (port === 13) throw new Error('refused there')
        return (trap.address() as net.AddressInfo).port
      }
    },
    trap = net.createServer((s) => s.end('hello'))
  await new Promise<void>((ok) => trap.listen(0, '127.0.0.1', ok))
  const heard = (s: net.Socket) =>
    new Promise((ok, no) => {
      s.on('data', (d) => ok(String(d)))
      s.on('error', no)
    })
  const all = carried(way, () => [
    heard(net.connect({ host: 'elsewhere', port: 9 })),
    heard(net.connect(9, 'elsewhere')),
    heard(new net.Socket().connect(9, 'elsewhere', () => ports.push('told'))),
    new Promise((ok) => setTimeout(() => ok(heard(net.connect(9))), 5))
  ])
  assert.deepEqual(await Promise.all(all), Array(4).fill('hello'))
  assert.deepEqual(ports.sort(), ['elsewhere:9', 'elsewhere:9', 'elsewhere:9', 'localhost:9', 'told'])
  await assert.rejects(
    carried(way, () => heard(net.connect(13, 'elsewhere'))),
    /refused there/
  )
  // Drivers look a name up before they connect, but only the machine may know it.
  ports.length = 0
  await carried(way, async () => {
    const one = await dns.promises.lookup('db2.internal'),
      [two] = await dns.promises.lookup('db3.internal', { all: true })
    await heard(net.connect(9, one.address))
    await heard(net.connect(9, two!.address))
    await heard(net.connect(9, await new Promise<string>((ok) => dns.lookup('db2.internal', (_, x) => ok(x)))))
    assert.equal((await dns.promises.lookup('127.0.0.1')).address, '127.0.0.1')
  })
  assert.deepEqual(ports, ['db2.internal:9', 'db3.internal:9', 'db2.internal:9'])
  assert.match((await dns.promises.lookup('localhost')).address, /^(127\.0\.0\.1|::1)$/)
  trap.close()

  const { m } = await orca()
  await m['route.set']({ place: 'A', alias: 'a' })
  const mongodb = {
    id: 'm',
    name: 'm',
    kind: 'mongodb',
    host: 'localhost',
    port: 27017,
    user: 'root',
    options: { replicaSet: 'rs0' }
  } as DataSource
  await m['ds.save']({ source: { ...mongodb, id: 'm@A' }, secrets: { password: PW } })
  assert.ok((await m['tree.schemas']({ ds: 'm@A' })).length)
  assert.deepEqual([...new Set(a.forwards)], ['localhost:27017'], 'the one server that was named')
})
test('without a way out nothing connects, whatever is asked', async () => {
  let calls = 0
  const trap = net.createServer((s) => {
    calls++
    s.destroy()
  })
  await new Promise<void>((ok) => trap.listen(0, '127.0.0.1', ok))
  try {
    const { m, wait, service } = await orca(),
      port = (trap.address() as net.AddressInfo).port
    await m['ds.save']({ source: pg('s', { port }) })
    await m['ds.save']({ source: { id: 'l', name: 'l', kind: 'sqlite', file: ':memory:', options: { create: 'true' } } })
    for (const place of ['A', '?']) {
      const file = await m['file.put']({ data: btoa('select 1') }),
        ds = `s@${place}`,
        side = { ds, schema: 'public' },
        one = { ds, ref },
        lite = { ds: 'l', ref: { schema: 'main', name: 't', kind: 'table' as const } },
        source = pg(ds, { port }),
        console = { ds, session: 'c' }
      const asks: Partial<Record<keyof typeof m, () => Promise<unknown>>> = {
        'ds.test': () => m['ds.test']({ source }),
        'ds.databases': () => m['ds.databases']({ source }),
        'tree.catalogs': () => m['tree.catalogs']({ ds }),
        'tree.schemas': () => m['tree.schemas']({ ds }),
        'tree.objects': () => m['tree.objects'](side),
        'tree.table': () => m['tree.table'](one),
        'tree.model': () => m['tree.model'](side),
        ddl: () => m.ddl(one),
        'exec.start': () => m['exec.start']({ ...console, maxRows: 1, statements: [{ text: 'select 1' }] }),
        plan: () => m.plan({ ...console, sql: 'select 1', analyze: false }),
        'data.page': () => m['data.page']({ ...one, offset: 0, limit: 1 }),
        'data.count': () => m['data.count'](one),
        'data.values': () => m['data.values']({ ...one, column: { name: 'x', type: 'text', kind: 'text' } }),
        'data.enums': () => m['data.enums'](one),
        'data.cell': () => m['data.cell']({ ...one, key: { id: 1 }, column: 'x' }),
        'data.changes': () => m['data.changes']({ ...one, changes: [{ type: 'delete', key: { id: 1 } }] }),
        'export.start': () => m['export.start']({ ds, name: 'x', from: { type: 'table', ref }, options: { format: 'csv' } }),
        'script.start': () => m['script.start']({ ds, file }),
        'import.open': () => m['import.open']({ ...one, columns: ['a'] }),
        'copy.plan': () => m['copy.plan']({ from: one, to: lite, create: true }),
        'copy.start': () => m['copy.start']({ from: one, to: lite, create: true }),
        'copy.schema': () => m['copy.schema']({ from: side, to: { ds: 'l', schema: 'main' }, make: true, data: true }),
        'usages.start': () => m['usages.start']({ ...side, name: 't' }),
        'accounts.list': () => m['accounts.list']({ ds }),
        'accounts.grants': () => m['accounts.grants']({ ds, account: { name: 'a' } as any }),
        'accounts.plain': () => m['accounts.plain']({ ds, account: { name: 'a' } as any, schema: 'public', on: true }),
        'datadiff.start': () => m['datadiff.start']({ from: one, to: { ...one, ref: { ...ref, name: 'u' } } }),
        'search.start': () => m['search.start']({ ...side, text: 'x' })
      }
      for (const [name, f] of Object.entries(asks)) {
        const said = await f().then(
          async (r) => {
            if (typeof r !== 'string') return `answered ${JSON.stringify(r)}`
            const s = await wait(r)
            return s.error ?? s.statements[0]?.error ?? JSON.stringify(s)
          },
          (e) => e.message
        )
        assert.match(said, place === '?' ? /which machine/ : /on another machine/, `${name} at ${place}`)
      }
      // Any other that takes a source has to be thought of here.
      const known = new Set([...Object.keys(asks), 'hello', 'ddl', 'plan']),
        quiet =
          /^(data\.stop$|tree\.(kept|changed)$|ds\.(save|assign|url|duplicate|move|delete|disconnect|forgetHost|detect)|folder\.|project\.|route\.|ssh\.|jdbc\.|tx\.|session\.|result\.|job\.|file\.|import\.(rows|close)|datadiff\.(page|sql|apply)|history\.|workbench\.|kept\.|tabs\.|look\.|agents\.|marks\.|language\.)/
      assert.deepEqual(
        Object.keys(service.methods).filter((x) => !known.has(x) && !quiet.test(x)),
        []
      )
    }
    await assert.rejects(
      m['tx.mode']({ ds: 's@A', session: 'c', mode: 'manual' }).then(() => m['tree.schemas']({ ds: 's@A' })),
      code('NO_ROUTE')
    )
    // Nor is a password for localhost taken while nobody knows whose it is.
    await assert.rejects(m['ds.save']({ source: pg('s@A', { port, name: 'half' }), secrets: { password: 'x' } }), code('NO_ROUTE'))
    await assert.rejects(m['ds.save']({ source: pg('new@A', { port }), secrets: { password: 'x' } }), code('NO_ROUTE'))
    assert.deepEqual(
      (await m.hello()).sources.map((s) => s.name),
      ['s', 'l'],
      'nothing is saved by halves'
    )
    await m['ds.save']({ source: pg('s@A', { port, name: 'renamed' }) })
    assert.equal(calls, 0)
    // A file is on the machine of the workspace, unless it is said to be on this computer.
    await assert.rejects(m['tree.schemas']({ ds: 'l@A' }), code('NO_ROUTE'))
    await m['ds.save']({ source: { id: 'l', name: 'l', kind: 'sqlite', file: ':memory:', direct: true } })
    assert.ok((await m['tree.schemas']({ ds: 'l@A' })).length)
  } finally {
    trap.close()
  }
})
test('a password is never used after the machine was changed', async () => {
  const k = key('late'),
    a = await server({ key: k, map: { 'localhost:5432': db } })
  config(['x', 'y'].map((n) => `Host ${n}\n  HostName 127.0.0.1\n  Port ${a.port}\n  User u\n  IdentityFile ~/.ssh/late\n`).join(''))
  const { m, host } = await orca(),
    get = host.secrets.get
  await m['route.set']({ place: 'A', alias: 'x' })
  await m['ds.save']({ source: pg('s@A'), secrets: { password: PW } })
  host.secrets.get = async (n) => {
    await new Promise((ok) => setTimeout(ok, 30))
    return get(n)
  }
  const [r] = await Promise.allSettled([m['ds.test']({ source: pg('s@A') }), m['route.set']({ place: 'A', alias: 'y' })])
  assert.match(String((r as PromiseRejectedResult).reason), /changed meanwhile/)
  assert.deepEqual(a.forwards, [])
})
test('a password stays with the machine it was entered for', async () => {
  const { m, host } = await orca(),
    set = host.storage.set
  config('Host x\n  HostName 127.0.0.1\nHost y\n  HostName 127.0.0.1\n')
  await m['route.set']({ place: 'A', alias: 'x' })
  host.storage.set = async (k, v) => {
    if (k === 'dataSources') await new Promise((ok) => setTimeout(ok, 40))
    return set(k, v)
  }
  await Promise.all([m['ds.save']({ source: pg('s@A'), secrets: { password: PW } }), m['route.set']({ place: 'A', alias: 'y' })])
  assert.deepEqual([...host.secretData.keys()], ['s@x.password'])
})
test('what was seen before is remembered', async () => {
  const { m, host, spaces, see, service } = await orca()
  await see('B')
  // Orca does not say it this time.
  for (const w of spaces) w.place = undefined as any
  assert.deepEqual([(await see('B')).at.place, (await see('')).at.place], ['B', ''])
  // A paired server goes by what its workspace belongs to there, and is told of only while it is in view.
  const paired = (key: string) => ({
    id: key,
    path: '/',
    name: 'x',
    local: false,
    focused: true,
    place: key,
    project: { key, name: 'shop' }
  })
  host.workspaces = async () => [paired('far')]
  await m['ds.save']({ source: pg('s', { projects: [{ key: 'far', name: 'shop' }] }) })
  await m.hello()
  await service.stop()
  await service.start()
  host.workspaces = async () => [paired('other')]
  assert.deepEqual((await m.hello()).sources[0]!.projects, [{ key: 'far', name: 'shop' }], 'the first seen comes first, also later')
})
test('a window in the main area stays on its machine', async () => {
  const { m, host, see } = await orca()
  await see('B')
  host.data.set('workbenches', {
    fa: 'pA::/srv/shop',
    here: 'w',
    bot: 'folder:x',
    gone: 'identity:wt2:local:1',
    odd: 'identity:wt2:else:1'
  })
  const at = async (p: object) => (await m.hello(p)).at.place
  assert.deepEqual(
    [
      await at({ file: 'fa' }),
      await at({ file: 'here' }),
      await at({ file: 'bot' }),
      await at({ file: 'gone' }),
      await at({ file: 'odd' })
    ],
    ['A', '', 'folder:x', '', '?']
  )
  assert.deepEqual(
    [await at({}), await at({ file: 'new' }), await at({ file: 'new', place: 'A' }), await at({ place: '' })],
    ['B', 'B', 'A', '']
  )
  assert.deepEqual(
    [await at({ workspaceId: null }), await at({ workspaceId: 'wA' }), await at({ workspaceId: 'unheard of' })],
    ['', 'A', '?']
  )
  await see(null)
  assert.equal(await at({}), '')
  host.workspaces = async () => {
    throw new Error('host not reachable')
  }
  assert.equal(await at({}), '?', 'not taken for this computer')
})
test('all in a group have its color', async () => {
  const { m } = await orca(),
    shop = { key: 'p', name: 'shop' },
    colors = async () => Object.fromEntries((await m.hello()).sources.map((s) => [s.id, [s.folder, s.folderColor]]))
  for (const id of ['a', 'b', 'c']) await m['ds.save']({ source: pg(id, { projects: [shop] }) })
  await m['ds.save']({ source: pg('o', { folder: 'PRD', projects: [{ key: 'x', name: 'other' }] }) })
  await m['ds.move']({ ids: ['a', 'b'], folder: 'PRD', color: '#d64545' })
  const red = ['PRD', '#d64545']
  assert.deepEqual(await colors(), { a: red, b: red, c: [undefined, undefined], o: ['PRD', undefined] })
  await m['ds.move']({ ids: ['c'], folder: 'PRD' })
  await m['ds.save']({ source: pg('d', { folder: 'PRD', projects: [shop] }) })
  await m['ds.move']({ ids: ['a'], near: { id: 'b', after: true } })
  assert.deepEqual(await colors(), { a: red, b: red, c: red, d: red, o: ['PRD', undefined] })
  await m['ds.move']({ ids: ['a'], folder: 'STG' })
  await m['ds.save']({ source: { ...(await m.hello()).sources.find((s) => s.id === 'b')!, folder: '' } })
  assert.deepEqual(
    [(await colors())['a'], (await colors())['b']],
    [
      ['STG', undefined],
      [undefined, undefined]
    ]
  )
  await m['ds.move']({ ids: ['c', 'd'], folder: 'PRD', color: '' })
  assert.deepEqual((await colors())['c'], ['PRD', undefined])
})
test('the machine Orca shows is found without asking', async () => {
  const k = key('id_ed25519'),
    named = await server({ key: k, name: 'alpha', map: { 'localhost:5432': db } }),
    wrong = await server({ key: k, name: 'other' }),
    right = await server({ key: k, name: 'alpha.local', map: { 'localhost:5432': db } }),
    entry = (n: string, port: number) => `Host ${n}\n  HostName 127.0.0.1\n  Port ${port}\n`,
    projects = [{ key: 'p', name: 'shop' }],
    machines: Record<string, Machine | undefined> = {}
  let asked = 0
  const { m, host, see } = await orca(async (place) => {
    asked++
    return machines[place]
  })
  // Named as in the config.
  config(`Host Alpha\n  HostName 127.0.0.1\n  Port ${named.port}\n`)
  machines['A'] = { id: 'srv', name: 'alpha', self: 'alpha' }
  assert.deepEqual((await see('A')).at, { place: 'A', by: null, finding: true })
  await m['ds.save']({ source: pg('s@A', { projects }), secrets: { password: PW } })
  assert.deepEqual(named.forwards, [])
  assert.deepEqual((await see('A')).at, { place: 'A', by: 'Alpha', machine: 'alpha' })
  assert.ok((await m['tree.schemas']({ ds: 's@A' })).length)
  assert.deepEqual([...host.secretData.keys()], ['s@Alpha.password'])
  // Known only by an address, which several share: the one that says it is the machine.
  config(entry('beta', wrong.port) + entry('x', wrong.port) + entry('y', right.port))
  machines['B'] = { id: 'srv2', name: 'beta', address: '127.0.0.1', self: 'alpha', platform: 'darwin' }
  assert.equal((await see('B')).at.by, null)
  await m['ds.save']({ source: pg('s@B', { projects }), secrets: { password: PW } })
  assert.ok((await m['tree.schemas']({ ds: 's@B' })).length)
  assert.deepEqual((await see('B')).at, { place: 'B', by: 'y', machine: 'beta' })
  assert.deepEqual([wrong.forwards, right.forwards], [[], ['localhost:5432']])
  assert.ok(host.secretData.has('s@y.password'))
  // What somebody chooses comes first, for all of that machine, until it is left to the plugin again.
  await m['route.set']({ place: 'B', alias: 'x' })
  assert.deepEqual((await see('B')).at, { place: 'B', by: 'x' })
  assert.deepEqual((host.data.get('routes') as any).places, { srv2: 'x' })
  const n = right.tries.length
  await assert.rejects(m['tree.schemas']({ ds: 's@B' }), /SSH host cannot reach|asks for a password/)
  await m['route.set']({ place: 'B', alias: 'y' })
  assert.ok((await m['tree.schemas']({ ds: 's@B' })).length)
  const back = m['route.set']({ place: 'B', alias: null })
  for (let i = 0; i < 5; i++) await null
  assert.ok(!(await m.hello()).connected.includes('s@B'), 'nothing stays open on the way it had')
  await back
  assert.deepEqual((await see('B')).at, { place: 'B', by: 'y', machine: 'beta' })
  assert.equal(right.tries.length, n + 2, 'only for the schemas: what was proven once is not tried again')
  // Another project there has the same machine.
  await m['route.set']({ place: 'B', alias: 'x' })
  machines['C'] = machines['B']
  await assert.rejects(m['tree.schemas']({ ds: 's@C' }), /SSH host cannot reach|asks for a password/)
  assert.equal((await m.hello({ workspaceId: null, place: 'C' })).at.by, 'x')
  await m['route.set']({ place: 'C', alias: '' })
  assert.equal((await see('B')).at.by, '')
  assert.ok(asked < 8)
})
test('one name in the SSH config that leads to another machine later does not take the passwords along', async () => {
  const k = key('moved'),
    alpha = await server({ key: k, name: 'alpha', map: { 'localhost:5432': db } }),
    gamma = await server({ key: k, name: 'gamma', map: { 'localhost:5432': db } }),
    lead = (port: number) => config(`Host box\n  HostName 127.0.0.1\n  Port ${port}\n  User u\n  IdentityFile ~/.ssh/moved\n`)
  lead(alpha.port)
  const { m, host } = await orca(async (place) => ({ id: place, name: 'box', self: place === 'A' ? 'alpha' : 'gamma', platform: 'win32' }))
  await m['ds.save']({ source: pg('s@A'), secrets: { password: PW } })
  assert.ok((await m['tree.schemas']({ ds: 's@A' })).length)
  assert.deepEqual([...host.secretData.keys()], ['s@box.password'])
  lead(gamma.port)
  await assert.rejects(m['ds.test']({ source: pg('s@A') }), code('NO_ROUTE'))
  await m['ds.save']({ source: pg('s'), secrets: { password: 'here' } })
  await assert.rejects(m['tree.schemas']({ ds: 's@B' }), code('NO_PASSWORD'))
  await m['route.set']({ place: 'B', alias: 'box' })
  await assert.rejects(m['tree.schemas']({ ds: 's@B' }), code('NO_PASSWORD'))
  assert.deepEqual(gamma.forwards, [])
  lead(alpha.port)
  // A machine that was not found is not looked for again at once.
  await new Promise((ok) => setTimeout(ok, 3100))
  assert.ok((await m['ds.test']({ source: pg('s@A') })).version)
})
test('a machine that cannot be proven is asked for, with the reason', async () => {
  const k = key('id_rsa'),
    mute = await server({ key: k }),
    other = await server({ key: k, name: 'gamma' })
  config(
    `Host x\n  HostName 127.0.0.1\n  Port ${mute.port}\n  IdentityFile ~/.ssh/id_rsa\nHost y\n  HostName 127.0.0.1\n  Port ${other.port}\n  IdentityFile ~/.ssh/id_rsa\n`
  )
  const { m, see } = await orca(async (place) => ({
    id: 'srv',
    name: 'alpha',
    self: 'alpha',
    address: '127.0.0.1',
    // Nor can a terminal of Orca be used there.
    platform: 'win32',
    ...(place === 'B' ? { here: true } : {})
  }))
  await m['ds.save']({ source: pg('s', { projects: [{ key: 'p', name: 'shop' }] }), secrets: { password: PW } })
  await assert.rejects(m['tree.schemas']({ ds: 's@A' }), code('NO_ROUTE'))
  const { at } = await see('A')
  assert.deepEqual([at.by, at.machine, at.address, at.other, at.finding], [null, 'alpha', '127.0.0.1', undefined, undefined])
  assert.equal(at.why!.length, 3)
  assert.match(at.why!.join('\n'), /^.*\nSSH y leads to gamma, not to alpha\nSSH 127\.0\.0\.1:22: /)
  assert.deepEqual([mute.forwards, other.forwards], [[], []])
  await see('B')
  await m['ds.test']({ source: pg('s@B', { ...db }), secrets: { password: PW } })
  assert.deepEqual((await see('B')).at, { place: 'B', by: '', machine: 'alpha' }, 'a server on this computer is this computer')
  const silent = await orca(async () => Promise.reject(new Error('no orca')))
  await silent.m['ds.save']({ source: pg('s@A') })
  assert.deepEqual((await silent.see('A')).at, { place: 'A', by: null, why: ['no orca'] })
})
test('of several machines with one name none is taken, and one that never stops talking neither', async () => {
  const k = key('id_ecdsa'),
    one = await server({ key: k, name: 'alpha' }),
    two = await server({ key: k, name: 'alpha.local' }),
    loud = await server({ key: k, name: 'x'.repeat(100_000) }),
    entry = (n: string, port: number) => `Host ${n}\n  HostName 127.0.0.1\n  Port ${port}\n  IdentityFile ~/.ssh/id_ecdsa\n`
  config(entry('one', one.port) + entry('two', two.port))
  let answers = false
  const { m, host, see } = await orca(async (place) =>
    place === 'A' || answers ? { id: place, name: 'srv', self: 'alpha', address: '127.0.0.1', platform: 'win32' } : undefined
  )
  await m['ds.save']({ source: pg('s') })
  await assert.rejects(m['tree.schemas']({ ds: 's@A' }), code('NO_ROUTE'))
  const { at } = await see('A')
  assert.deepEqual([at.by, at.other, at.why], [null, true, ['Several machines are called alpha: one, two']])
  assert.equal(Object.keys(host.data.get('sshHosts') as object).filter((x) => !x.endsWith(':22')).length, 2, 'each key is remembered')
  // Orca did not know it yet: that is asked again when something connects.
  await assert.rejects(m['tree.schemas']({ ds: 's@B' }), code('NO_ROUTE'))
  answers = true
  config(entry('one', one.port) + entry('same', one.port) + entry('loud', loud.port))
  await new Promise((ok) => setTimeout(ok, 3100))
  await assert.rejects(m['tree.schemas']({ ds: 's@B' }), /SSH host cannot reach|asks for a password/)
  assert.equal((await see('B')).at.by, 'one', 'two entries for one machine are no question')
  config(entry('loud', loud.port))
  await assert.rejects(m['tree.schemas']({ ds: 's@A' }), code('NO_ROUTE'))
  assert.match((await see('A')).at.why!.join(), /^SSH loud leads to x{100}, not to alpha,/)
})
test('a choice that cannot be kept does not count', async () => {
  const { m, host, see } = await orca()
  await m['route.set']({ place: 'A', alias: 'x' })
  const { set } = host.storage
  host.storage.set = async () => Promise.reject(new Error('disk full'))
  await assert.rejects(m['route.set']({ place: 'A', alias: 'y' }), /disk full/)
  assert.equal((await see('A')).at.by, 'x')
  host.storage.set = set
  await m['route.set']({ place: 'A', alias: 'y' })
  assert.equal((await see('A')).at.by, 'y')
})
