import assert from 'node:assert/strict'
import { chmodSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { postgres } from '../../src/worker/drivers/postgres.ts'
import type { DataSource, DbKind } from '../../src/shared/types.ts'
import { diffSchemas } from '../../src/shared/diff.ts'
import { loadDriver } from '../../src/worker/drivers/index.ts'
import { Tunnels, openConnection } from '../../src/worker/sessions.ts'
import { Structures } from '../../src/worker/structure.ts'
import { PW, at, connect, each, ok } from './env.ts'

const pg = { kind: 'postgres' as const, user: 'postgres', database: 'postgres', ...at('postgres', 5432) }
/** The files of the structures, by their path. */
const files = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.json'))
const until = async (f: () => boolean | Promise<boolean>, what: string) => {
  for (let n = 0; !(await f()); n++) {
    if (n > 200) throw new Error(`still not: ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}
type Case = [string, Partial<DataSource> & { kind: DbKind }, string, string[], string, string[]]
const code = (c: string) => (e: any) => e.code === c || assert.fail(`${e.code}: ${e.message}`)
test('the structure of a database is kept from the first connection on, and read again when somebody asks for that', async () => {
  const eye = await connect(pg),
    h = await connect(pg),
    dir = h.host.structures!,
    S = 'st_a',
    names = async () => (await h.m['tree.kept']({ ds: h.ds, schema: S }))?.tables?.map((t) => [t.name, t.columns.map((c) => c.name)]),
    connected = () => h.service.sessions.stats().connected
  try {
    ok(
      await eye.run(
        `drop schema if exists ${S} cascade; create schema ${S}; create table ${S}.users(id int primary key, email text default 'DEFAULT-mark' check (email <> 'CHECK-mark'))`
      )
    )
    ok(await eye.run(`comment on column ${S}.users.email is 'COMMENT-mark'; create index on ${S}.users(id) where email = 'INDEX-mark'`))
    ok(await eye.run(`insert into ${S}.users values (1, 'secret-row@example.com')`))
    assert.equal(await h.m['tree.kept']({ ds: h.ds, schema: S }), null)
    assert.deepEqual(connected(), [], 'to look does not connect')
    // Whoever opens the connection lists its schemas.
    await h.m['tree.schemas']({ ds: h.ds })
    await until(async () => !!(await names()), 'read by itself')
    assert.deepEqual(await names(), [['users', ['id', 'email']]])
    await until(() => files(dir).some((f) => readFileSync(join(dir, f), 'utf8').includes('"users"')), 'written')
    for (const f of files(dir)) {
      assert.doesNotMatch(readFileSync(join(dir, f), 'utf8'), /secret-row|Odbt_Pass|-mark/)
      assert.equal(statSync(join(dir, f)).mode & 0o077, 0, 'for nobody else')
    }
    // Its own connection is gone again.
    await until(() => h.service.sessions.peek(h.ds, undefined, 'structure') === undefined, 'closed')

    // What others change shows once it is asked for, not before.
    ok(await eye.run(`alter table ${S}.users add nick text`))
    await h.m['tree.schemas']({ ds: h.ds })
    await new Promise((r) => setTimeout(r, 300))
    assert.deepEqual(await names(), [['users', ['id', 'email']]])
    h.host.posts.length = 0
    await h.m['tree.schemas']({ ds: h.ds, fresh: true })
    await until(async () => (await names())![0]![1]!.length === 3, 'read again')
    await until(() => h.host.posts.some((p) => p.event === 'structure' && (p.payload as { schema?: string }).schema === S), 'said so')
    ok(await eye.run(`create table ${S}.more(id int)`))
    await h.m['tree.objects']({ ds: h.ds, schema: S, fresh: true })
    await until(async () => (await names())!.length === 2, 'one schema read again')
    ok(await h.run(`drop table ${S}.more`))
    // A change may be about any schema: who shows one asks again.
    h.host.posts.length = 0
    await h.m['tree.changed']({ ds: h.ds })
    assert.deepEqual(h.host.posts.at(-1), { event: 'structure', payload: { ds: h.ds } })
    assert.equal((await h.m['tree.kept']({ ds: h.ds, schema: S }))!.old, true)
    await h.m['tree.model']({ ds: h.ds, schema: S })
    assert.equal((await names())!.length, 1)
    assert.equal((await h.m['tree.kept']({ ds: h.ds, schema: S }))!.old, false)

    // Without the connection it is still there; whoever disconnected stays so.
    await h.m['ds.disconnect']({ id: h.ds })
    assert.deepEqual(await names(), [['users', ['id', 'email', 'nick']]])
    assert.deepEqual(connected(), [])
    // Another address is another database.
    const s = (await h.m.hello({})).sources.find((x) => x.id === h.ds)!
    await h.m['ds.save']({ source: { ...s, name: 'only the name' } })
    assert.ok(await names())
    await h.m['ds.save']({ source: { ...s, database: 'template1' } })
    assert.equal(await names(), undefined)
    assert.deepEqual(files(dir), [])
    await h.m['ds.save']({ source: s })
    await h.m['tree.model']({ ds: h.ds, schema: S })
    assert.ok(files(dir).length)
    await h.m['ds.delete']({ id: h.ds })
    assert.deepEqual(files(dir), [])
  } finally {
    await h.service.stop()
    await eye.run(`drop schema if exists ${S} cascade`)
    await eye.service.stop()
  }
})
test('what is read late is neither connected for again nor kept', async () => {
  const eye = await connect(pg),
    h = await connect(pg),
    dir = h.host.structures!,
    S = 'st_b',
    { describe } = postgres,
    seen = { at: 0 }
  let go = () => {},
    wait: Promise<void> | undefined
  postgres.describe = async (c, s, t) => {
    const l = await describe(c, s, t)
    if (s === S) {
      seen.at++
      await wait
    }
    return l
  }
  const hold = () => (wait = new Promise((r) => (go = r))),
    reads = async () => {
      const n = seen.at
      await h.m['tree.schemas']({ ds: h.ds, fresh: true })
      await until(() => seen.at > n, 'being read')
    },
    none = () => {
      assert.deepEqual(h.service.sessions.stats().connected, [])
      assert.equal(h.service.sessions.peek(h.ds, undefined, 'structure'), undefined)
    }
  try {
    ok(await eye.run(`drop schema if exists ${S} cascade; create schema ${S}; create table ${S}.t(id int)`))
    const s = (await h.m.hello({})).sources.find((x) => x.id === h.ds)!
    // Disconnected while it is read, and somebody waits for the same.
    hold()
    await reads()
    const asked = h.m['tree.model']({ ds: h.ds, schema: S }).then(
      () => 'answered',
      (e) => e.code
    )
    await h.m['ds.disconnect']({ id: h.ds })
    go()
    assert.equal(await asked, 'CLOSED')
    await new Promise((r) => setTimeout(r, 300))
    none()
    // The address changes while it is read: what comes then is of the old one.
    hold()
    await reads()
    await h.m['ds.save']({ source: { ...s, database: 'template1' } })
    go()
    await new Promise((r) => setTimeout(r, 300))
    assert.deepEqual(files(dir), [])
    assert.equal(await h.m['tree.kept']({ ds: h.ds, schema: S }), null)
    // Deleted while it is read.
    await h.m['ds.save']({ source: s })
    hold()
    await reads()
    await h.m['ds.delete']({ id: h.ds })
    go()
    await new Promise((r) => setTimeout(r, 300))
    assert.deepEqual(files(dir), [])
    assert.deepEqual(h.service.sessions.stats().connected, [])
  } finally {
    go()
    postgres.describe = describe
    await h.service.stop()
    await eye.run(`drop schema if exists ${S} cascade`)
    await eye.service.stop()
  }
})
test('who disconnects while it is found out where to connect is not connected again', async () => {
  const h = await connect(pg),
    s = h.service as any,
    { connect: open } = postgres,
    { wayOf } = s
  let opened = 0,
    go = () => {}
  postgres.connect = (cfg) => (opened++, open.call(postgres, cfg))
  try {
    // Nothing of the explorer is connected, but a console is.
    ok(await h.run('select 1'))
    assert.equal(opened, 1)
    s.wayOf = async (x: unknown) => {
      await new Promise<void>((ok) => (go = ok))
      return wayOf.call(s, x)
    }
    const model = h.m['tree.model']({ ds: h.ds, schema: 'public' })
    await h.m['ds.disconnect']({ id: h.ds })
    go()
    await assert.rejects(model, code('CLOSED'))
    delete s.wayOf
    // While the line before is still being closed.
    let over = () => {}
    ;(h.service.sessions as any).ending.set(h.ds, new Promise<void>((ok) => (over = ok)))
    const list = h.m['tree.schemas']({ ds: h.ds })
    await until(() => h.service.sessions.stats().connecting.includes(h.ds), 'waiting for the end of the other')
    await h.m['ds.disconnect']({ id: h.ds })
    over()
    await assert.rejects(list, code('CLOSED'))
    await new Promise((r) => setTimeout(r, 300))
    assert.deepEqual([opened, h.service.sessions.stats().connected], [1, []])
  } finally {
    postgres.connect = open
    await h.service.stop()
  }
})
/** What Orca keeps for the plugin, or fails to. */
const paper = () => {
  const said = new Map<string, unknown>(),
    fails = { get: false, set: false },
    held: (() => void)[] = [],
    slow = { on: false }
  return {
    said,
    fails,
    held,
    slow,
    notes: {
      get: async (k: string) => {
        if (fails.get) throw new Error('busy')
        return said.get(k) ?? null
      },
      set: async (k: string, v: string) => {
        if (fails.set) throw new Error('full')
        if (slow.on) await new Promise<void>((ok) => held.push(ok))
        said.set(k, v)
      },
      delete: async (k: string) => {
        if (fails.set) throw new Error('full')
        said.delete(k)
      }
    }
  }
}
test('what was refused and cannot be removed counts no more, whatever fails on the way and whoever is the last to say so', async () => {
  const h = await connect(pg),
    dir = h.host.structures!,
    { said, fails, held, slow, notes } = paper(),
    w = (schema: string, id = 'x') => ({ id, ds: id, source: {}, way: '', catalog: undefined, schema }),
    [X, Y] = [w('x'), w('y')],
    table = (name: string) => [{ name, kind: 'table' as const, columns: [], indexes: [], foreignKeys: [] }],
    all: Structures[] = [],
    /** A window, or a start. */ start = (patience = 1000) => {
      const s = new Structures(dir, notes, patience, 50)
      all.push(s)
      return s
    },
    names = async (s: Structures) => [(await s.get(X))?.tables.map((t) => t.name), (await s.get(Y))?.tables.map((t) => t.name)],
    take = (s: Structures, at: typeof X, name: string) => s.keep(at, s.begin(at), table(name)),
    refuse = (s: Structures, at = X) => s.refused(at, s.begin(at)),
    lock = (on: boolean) => {
      for (const f of files(dir)) if (on) chmodSync(join(dir, f), 0o400)
      for (const d of [dirname(join(dir, files(dir)[0]!)), dir]) chmodSync(d, on ? 0o500 : 0o700)
      if (!on) for (const f of files(dir)) chmodSync(join(dir, f), 0o600)
    },
    keep = async (s = start()) => {
      await take(s, X, 'x')
      await take(s, Y, 'y')
      return s
    }
  try {
    await keep()
    assert.deepEqual(await names(start()), [['x'], ['y']])
    lock(true)
    // Where it can be said nowhere, a file that could not have been removed is not trusted, and it is tried again until it is done.
    fails.set = true
    const none = start()
    assert.equal(await refuse(none), true)
    // Whoever asks again and again is refused, and that is no news.
    for (let n = 0; n < 3; n++) assert.equal(await refuse(none), false)
    assert.equal(said.size, 0)
    assert.deepEqual(await names(start()), [undefined, undefined])
    fails.set = false
    await until(() => said.size === 1, 'said as soon as it can be')
    // It ended before the files could be written again: they are there, and that one is not shown.
    none.stop()
    lock(false)
    assert.match(readFileSync(join(dir, files(dir)[0]!), 'utf8') + readFileSync(join(dir, files(dir)[1]!), 'utf8'), /"name":"x"/)
    assert.deepEqual(await names(start()), [undefined, ['y']])
    // Two windows that had read it: what one is refused, the other shows no more, although it has it in its memory. Also a second time.
    const a = await keep(),
      b = await keep()
    for (let n = 0; n < 2; n++) {
      assert.deepEqual(await names(b), [['x'], ['y']])
      await refuse(a)
      assert.deepEqual(await names(b), [undefined, ['y']])
      await take(b, X, 'x')
    }
    // Nothing was there when it was refused, and the other window was reading it since before that.
    const Z = w('z'),
      early = b.begin(Z)
    await early.mark
    assert.equal(await refuse(a, Z), false)
    await b.keep(Z, early, table('early'))
    assert.deepEqual([await b.get(Z), await start().get(Z)], [undefined, undefined])
    await take(b, Z, 'z')
    assert.ok(await start().get(Z))
    // The first one to say so gets there last, after the other read it anew and was refused as well.
    lock(true)
    const [c, d] = [start(30), start()]
    slow.on = true
    await refuse(c)
    slow.on = false
    assert.ok(held.length)
    lock(false)
    await keep(d)
    assert.deepEqual((await names(start()))[0], ['x'])
    lock(true)
    await refuse(d)
    c.stop()
    for (const go of held.splice(0)) go()
    await new Promise((r) => setTimeout(r, 20))
    lock(false)
    assert.deepEqual(await names(start()), [undefined, ['y']])
    // Without an answer nothing counts, neither a file nor what is in memory. The database is asked then.
    await keep(d)
    fails.get = true
    assert.deepEqual(
      [await names(start()), await names(d)],
      [
        [undefined, undefined],
        [undefined, undefined]
      ]
    )
    fails.get = false
    assert.deepEqual(
      [await names(start()), await names(d)],
      [
        [['x'], ['y']],
        [['x'], ['y']]
      ]
    )
    // Who deletes the connection right after a start takes its marks along, and nobody else's.
    const O = w('x', 'other'),
      mine = () => [...said.keys()].length
    await take(start(), O, 'o')
    await refuse(start(), O)
    const before = mine()
    await start().forget('x')
    assert.equal(mine(), before, 'it only leads elsewhere')
    assert.deepEqual(await names(start()), [undefined, undefined])
    await start().forget('x', true)
    assert.equal(mine(), 1)
    // Where that fails it is done with the next start, and not for one that is still there.
    fails.set = true
    await start().forget('other', true)
    fails.set = false
    await start().sweep(['other'])
    assert.equal(mine(), 1)
    await start().sweep(['x'])
    assert.deepEqual([mine(), readdirSync(dir)], [0, []])
    // The same where another window deletes the connection meanwhile: no mark is left that nobody would find.
    const far = start(30)
    await take(far, O, 'o')
    slow.on = true
    await refuse(far, O)
    slow.on = false
    await start().forget('other', true)
    assert.deepEqual([mine(), readdirSync(dir)], [0, []])
    for (const go of held.splice(0)) go()
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(mine(), 0)
    // Nor is one forgotten that is still on its way when the connection goes.
    const late = start(30)
    await take(late, O, 'o')
    slow.on = true
    await refuse(late, O)
    slow.on = false
    // It asks nobody for a while after that.
    ;(late as any).hangs = 0
    await late.forget('other', true)
    for (const go of held.splice(0)) go()
    await until(() => mine() === 1, 'it is there after all')
    await start().sweep([])
    assert.deepEqual([mine(), readdirSync(dir)], [0, []])
    // Without a folder only the window that said so knows of a mark, and takes it along.
    const bare = new Structures(undefined, notes)
    all.push(bare)
    await take(bare, O, 'o')
    await refuse(bare, O)
    assert.equal(mine(), 1)
    assert.equal(await bare.get(O), undefined)
    await bare.forget('other', true)
    assert.equal(mine(), 0)
    // Also of one that is still on its way then.
    const gone = new Structures(undefined, notes, 30)
    all.push(gone)
    await take(gone, O, 'o')
    slow.on = true
    await refuse(gone, O)
    slow.on = false
    await gone.forget('other', true)
    for (const go of held.splice(0)) go()
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(mine(), 0)
    // And of one that got there late, though nobody waits for answers yet.
    const own = new Map<string, unknown>(),
      later: (() => void)[] = [],
      after = new Structures(
        undefined,
        {
          get: async (k) => own.get(k),
          set: (k, v) => new Promise<void>((ok) => later.push(() => (own.set(k, v), ok()))),
          delete: async (k) => void own.delete(k)
        },
        30
      )
    all.push(after)
    await take(after, O, 'o')
    await refuse(after, O)
    assert.equal(later.length, 1)
    later[0]!()
    // It is done with that before the connection goes, and still asks nobody.
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(own.size, 1)
    await after.forget('other', true)
    assert.equal(own.size, 0)
    // One that never answers keeps nobody waiting.
    const never = () => new Promise<never>(() => {}),
      five = new Structures(dir, { get: never, set: never, delete: never }, 100),
      from = Date.now()
    all.push(five)
    for (let n = 0; n < 2; n++) {
      assert.equal(await five.get(X), undefined)
      await take(five, X, 'x')
      await refuse(five)
    }
    await five.forget('x', true)
    assert.ok(Date.now() - from < 1000, `${Date.now() - from} ms`)
  } finally {
    for (const s of all) s.stop()
    if (files(dir).length) lock(false)
    await h.service.stop()
  }
})
test('a type is kept without the values it allows, however it is written', async () => {
  const h = await connect(pg),
    s = new Structures(h.host.structures),
    w = { id: 't', ds: 't', source: {}, way: '', catalog: undefined, schema: 's' },
    kept = async (type: string) => {
      await s.keep(w, s.begin(w), [
        { name: 't', kind: 'table', columns: [{ name: 'c', type, nullable: true }], indexes: [], foreignKeys: [] }
      ])
      return (await new Structures(h.host.structures).get(w))!.tables[0]!.columns[0]!.type
    }
  try {
    for (const [type, want] of [
      ["enum('a','b')", 'enum'],
      ["set ('it''s','x)','\\\\')", 'set'],
      ["Array(Enum8('a' = 1, '\\'' = 2))", 'Array(Enum8)'],
      ["Tuple(a Enum16('(' = 1), b Nullable(String))", 'Tuple(a Enum16, b Nullable(String))'],
      ['decimal(10,2)', 'decimal(10,2)'],
      ['character set utf8', 'character set utf8'],
      // One that does not end tells nothing.
      ["enum('secret", 'enum'],
      ["Map(Enum8('a' = 1), Enum8('secret", 'Map(Enum8, Enum8']
    ] as const)
      assert.equal(await kept(type), want, type)
    const from = Date.now()
    await kept("enum('\\".repeat(200_000))
    await kept(`enum('${"''".repeat(200_000)}`)
    assert.ok(Date.now() - from < 2000, `${Date.now() - from} ms`)
  } finally {
    s.stop()
    await h.service.stop()
  }
})
test('what fails while a structure is read is asked once more, and then not taken for nothing', async () => {
  const h = await connect(pg),
    { describe } = postgres,
    ref = { schema: 'st_p', name: 't', kind: 'table' as const },
    read = async (what: string, times: number) => {
      let n = 0
      postgres.describe = async (c, s, t) => {
        const run = c.run.bind(c)
        c.run = async (sql, ...more) => {
          if (sql.includes(what) && n++ < times) throw Object.assign(new Error('cache lookup failed'), { code: 'XX000' })
          return run(sql, ...more)
        }
        return describe(c, s, t).finally(() => (c.run = run))
      }
      const [t] = await h.m['tree.model']({ ds: h.ds, schema: 'st_p' }).finally(() => (postgres.describe = describe))
      return t!
    }
  try {
    ok(
      await h.run(
        'drop schema if exists st_p cascade; create schema st_p; create table st_p.t(a int primary key, b int unique check (b > 0), c int references st_p.t(a))'
      )
    )
    const whole = await read('nothing like that', 0)
    assert.deepEqual([whole.indexes.length, whole.foreignKeys.length, whole.checks!.length, whole.unknown], [1, 1, 1, undefined])
    for (const what of ['i.indisunique AS uq', 'FROM pg_constraint con']) {
      assert.deepEqual(await read(what, 1), whole, 'once is no matter')
      const some = await read(what, 9)
      assert.deepEqual(some.unknown, what.includes('indisunique') ? ['indexes'] : ['primary key', 'foreign keys', 'checks'])
      for (const [x, y] of [
        [some, whole],
        [whole, some]
      ] as const) {
        const [d] = diffSchemas('postgres', [x], [y], 'st_p')
        assert.deepEqual([d!.status, d!.sql, d!.after], ['same', [], []])
      }
    }
    // How tables are divided decides whose rows a dump holds.
    ok(
      await h.run(
        'create table st_p.p(a int) partition by range (a); create table st_p.p1 partition of st_p.p for values from (0) to (9); insert into st_p.p values (1)'
      )
    )
    const dump = async (dark: string, tables?: string[]) => {
      postgres.describe = async (c, s, t) => {
        const run = c.run.bind(c)
        c.run = async (sql, ...more) => {
          if (dark && sql.includes(dark)) throw Object.assign(new Error('cache lookup failed'), { code: 'XX000' })
          return run(sql, ...more)
        }
        return describe(c, s, t).finally(() => (c.run = run))
      }
      const e = await h
        .wait(
          await h.m['export.start']({
            ds: h.ds,
            name: 'd.sql',
            from: { type: 'dump', schema: 'st_p', ddl: true, data: true, empty: false, ...(tables ? { tables } : {}) },
            options: { format: 'sql-insert' }
          })
        )
        .finally(() => (postgres.describe = describe))
      return (
        e.error ?? Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 600000 })).data, 'base64').toString()
      )
    }
    assert.match(await dump(''), /PARTITION BY[^]*PARTITION OF/)
    for (const tables of [undefined, ['p'], ['t', 'p']])
      assert.match(await dump('pg_get_partkeydef', tables), /^How the tables are divided could not be read/)
    // That is nothing to one that has none.
    assert.match(await dump('pg_get_partkeydef', ['t']), /-- Could not be read of t: how it is divided\.[^]*CREATE TABLE/)
    assert.match(await dump('i.indisunique AS uq'), /-- Could not be read of t: its indexes\./)
    // Nor is a key that could not be read one that is not there.
    postgres.describe = async (c, s, t) => (await describe(c, s, t)).map(({ primaryKey: _, ...x }) => ({ ...x, unknown: ['primary key'] }))
    await assert.rejects(
      h.m['data.changes']({ ds: h.ds, ref, changes: [{ type: 'update', key: { a: 1 }, values: { b: 2 } }] }),
      /The key of this table could not be read/
    )
  } finally {
    postgres.describe = describe
    await h.run('drop schema if exists st_p cascade')
    await h.service.stop()
  }
})
test('what was read before another window was refused is not kept, however late the mark comes', async () => {
  const h = await connect(pg),
    { storage } = h.host,
    { get } = storage,
    { describe } = postgres,
    seen: string[] = []
  try {
    ok(await h.run('drop schema if exists st_q cascade; create schema st_q; create table st_q.t(a int)'))
    storage.get = async (k) => {
      if (k.startsWith('structureMark.')) {
        await new Promise((r) => setTimeout(r, 200))
        seen.push('mark')
      }
      return get(k)
    }
    postgres.describe = async (c, s, t) => {
      seen.push('read')
      return describe(c, s, t)
    }
    await h.m['tree.model']({ ds: h.ds, schema: 'st_q' })
    assert.deepEqual(seen.slice(0, 2), ['mark', 'read'])
  } finally {
    storage.get = get
    postgres.describe = describe
    await h.run('drop schema if exists st_q cascade')
    await h.service.stop()
  }
})
test('who shows a schema is told once that it is refused, also when that was found out beside', async () => {
  const eye = await connect(pg),
    h = await connect(pg),
    { describe } = postgres,
    told = () => h.host.posts.filter((p) => p.event === 'structure' && (p.payload as { schema?: string }).schema === 'st_t').length,
    refresh = async (...first: string[]) => {
      h.host.posts.length = 0
      let n = 0
      postgres.describe = async (c, s, t) => {
        if (s !== 'st_t') return describe(c, s, t)
        n++
        for (const sql of first) await c.run(sql, { columns() {}, rows: () => true })
        return describe(c, s, t)
      }
      await h.m['tree.schemas']({ ds: h.ds, fresh: true })
      await until(() => n > 0 && h.service.sessions.peek(h.ds, undefined, 'structure') === undefined, 'read beside')
      postgres.describe = describe
    }
  try {
    ok(await eye.run('create schema st_t; create table st_t.a(i int); drop role if exists st_v; create role st_v'))
    await h.m['tree.model']({ ds: h.ds, schema: 'st_t' })
    // An error says nothing about it, but what is shown was to be read again.
    await refresh('select 1 / 0')
    assert.ok(told())
    assert.ok(await h.m['tree.kept']({ ds: h.ds, schema: 'st_t' }))
    await h.m['tree.model']({ ds: h.ds, schema: 'st_t' })
    await refresh('set role st_v', 'select * from st_t.a')
    assert.equal(told(), 1)
    assert.equal(await h.m['tree.kept']({ ds: h.ds, schema: 'st_t' }), null)
    // Who asks then is refused, and nobody has to ask again for that.
    postgres.describe = async (c, s, t) => {
      await c.run('set role st_v', { columns() {}, rows: () => true })
      await c.run('select * from st_t.a', { columns() {}, rows: () => true })
      return describe(c, s, t)
    }
    h.host.posts.length = 0
    await assert.rejects(h.m['tree.model']({ ds: h.ds, schema: 'st_t' }), code('42501'))
    assert.equal(told(), 0)
  } finally {
    postgres.describe = describe
    await h.service.stop()
    await eye.run('drop schema if exists st_t cascade; drop role if exists st_v')
    await eye.service.stop()
  }
})
test('a structure from a file is only a beginning, and one that was just read is whole', async () => {
  const S = 'st_c',
    eye = await connect(pg),
    one = await connect(pg)
  try {
    ok(await eye.run(`drop schema if exists ${S} cascade; create schema ${S}; create table ${S}.t(id int)`))
    ok(await eye.run(`comment on table ${S}.t is 'said'`))
    await one.m['tree.model']({ ds: one.ds, schema: S })
    const k = (await one.m['tree.kept']({ ds: one.ds, schema: S }))!
    assert.deepEqual([k.old, k.tables![0]!.comment], [false, 'said'])
    assert.deepEqual(await one.m['tree.kept']({ ds: one.ds, schema: S, have: k.at }), { at: k.at, old: false })
    // Another start of Orca.
    const store = new Structures(one.host.structures),
      w = await (one.service as any).whereIs(one.ds, undefined, S),
      again = (await store.get(w))!
    assert.deepEqual([again.old, again.asked, again.tables[0]!.name, again.tables[0]!.comment], [true, false, 't', undefined])
    // From another machine it is another database.
    assert.equal(await store.get({ ...w, way: 'elsewhere' }), undefined)
    // What began to be read earlier does not take the place of what is newer.
    // Even where both began in one moment, and long after.
    const early = store.begin(w),
      late = store.begin(w)
    await store.keep(w, late, [])
    await store.keep(w, early, again.tables)
    assert.deepEqual((await store.get(w))!.tables, [])
    ;(store as any).recent.clear()
    await store.keep(w, early, again.tables)
    assert.deepEqual((await store.get(w))!.tables, [])
    store.stop()
    assert.deepEqual((await new Structures(one.host.structures).get(w))!.tables, [], 'in the file as well')
  } finally {
    await one.service.stop()
    await eye.run(`drop schema if exists ${S} cascade`)
    await eye.service.stop()
  }
})
test('one schema that cannot be read does not keep the others, and nothing is read twice', async () => {
  const eye = await connect(pg),
    h = await connect(pg),
    { describe } = postgres,
    seen: string[] = []
  let go = () => {}
  const wait = new Promise<void>((r) => (go = r))
  postgres.describe = async (c, s, t) => {
    seen.push(s)
    if (s === 'st_d1') throw new Error('permission denied')
    if (s === 'st_d3') await wait
    return describe(c, s, t)
  }
  try {
    ok(
      await eye.run(
        'create schema st_d1; create schema st_d2; create table st_d2.t(id int); create schema st_d3; create table st_d3.t(id int)'
      )
    )
    // Somebody was first, on the connection of the explorer.
    const first = h.m['tree.model']({ ds: h.ds, schema: 'st_d3' })
    await until(() => seen.includes('st_d3'), 'being read')
    const other = h.m['tree.model']({ ds: h.ds, schema: 'st_d3' })
    h.m['tree.schemas']({ ds: h.ds }).catch(() => {})
    go()
    assert.deepEqual([(await first).length, (await other).length], [1, 1])
    await until(async () => !!(await h.m['tree.kept']({ ds: h.ds, schema: 'st_d2' })), 'the next one was read')
    await until(() => h.service.sessions.peek(h.ds, undefined, 'structure') === undefined, 'closed')
    assert.equal(await h.m['tree.kept']({ ds: h.ds, schema: 'st_d1' }), null)
    assert.equal(seen.filter((x) => x === 'st_d3').length, 1)
    // However many databases it has, no more than fifty wait.
    const s = h.service as any,
      l = (of: string) => Array.from({ length: 60 }, (_, i) => ({ name: `${of}${i}`, current: false })),
      waiting = () => [...s.unread.values()].reduce((n: number, x: Set<string>) => n + x.size, 0)
    s.learn(h.ds, 'one', l('a'))
    s.learn(h.ds, 'two', l('b'))
    s.learn(h.ds, 'one', l('c'))
    assert.equal(waiting(), 50)
    // From another machine it is one, also when it is asked for again meanwhile.
    s.unread.clear()
    s.learn(`${h.ds}@far`, undefined, l('d'), true)
    h.host.posts.length = 0
    s.learn(`${h.ds}@far`, undefined, [{ name: 'another', current: true }], true)
    assert.equal(waiting(), 1)
    assert.deepEqual(h.host.posts, [{ event: 'structure', payload: { ds: `${h.ds}@far` } }], 'it is asked for by whoever shows it')
  } finally {
    go()
    postgres.describe = describe
    await h.service.stop()
    await eye.run('drop schema if exists st_d1, st_d2, st_d3 cascade')
    await eye.service.stop()
  }
})
test('one that somebody else was refused does not keep the others either', async () => {
  const eye = await connect(pg),
    h = await connect(pg),
    { describe } = postgres
  let go = () => {},
    asked = 0
  const wait = new Promise<void>((r) => (go = r))
  postgres.describe = async (c, s, t) => {
    if (s !== 'st_e1') return describe(c, s, t)
    asked++
    await wait
    throw new Error('permission denied')
  }
  try {
    ok(await eye.run('create schema st_e1; create schema st_e2; create table st_e2.t(id int)'))
    await h.m['tree.schemas']({ ds: h.ds })
    await until(() => (h.service as any).unread.size === 0 || asked > 0, 'the first time is over')
    go()
    await until(() => (h.service as any).unread.size === 0, 'over')
    await (h.service as any).structures.forget(h.ds)
    asked = 0
    const again = new Promise<void>((r) => (go = r))
    postgres.describe = async (c, s, t) => {
      if (s !== 'st_e1') return describe(c, s, t)
      asked++
      await again
      throw new Error('permission denied')
    }
    // The explorer asks first, then the background joins it.
    const first = h.m['tree.model']({ ds: h.ds, schema: 'st_e1' }).then(
      () => 'answered',
      (e) => e.message
    )
    await until(() => asked === 1, 'being read')
    ;(h.service as any).learn(h.ds, undefined, [
      { name: 'st_e1', current: true },
      { name: 'st_e2', current: false }
    ])
    await new Promise((r) => setTimeout(r, 50))
    go()
    assert.match(await first, /permission denied/)
    await until(async () => !!(await h.m['tree.kept']({ ds: h.ds, schema: 'st_e2' })), 'the next one was read')
    assert.equal(asked, 1)
  } finally {
    go()
    postgres.describe = describe
    await h.service.stop()
    await eye.run('drop schema if exists st_e1, st_e2 cascade')
    await eye.service.stop()
  }
})
test('a line that is cut leaves what was kept, and a refusal takes it away', async () => {
  const eye = await connect(pg),
    h = await connect(pg),
    { describe } = postgres,
    keys = async () => (await h.m['tree.kept']({ ds: h.ds, schema: 'st_f' }))?.tables?.map((t) => t.foreignKeys.length)
  try {
    ok(await eye.run('create schema st_f; create table st_f.a(id int primary key); create table st_f.b(id int references st_f.a(id))'))
    await h.m['tree.model']({ ds: h.ds, schema: 'st_f' })
    assert.deepEqual(await keys(), [0, 1])
    // Cut before the keys are asked for.
    postgres.describe = async (c, s, t) => {
      const [[pid]] = (await new Promise<any[][]>((ok, no) => {
          const l: any[][] = []
          c.run('select pg_backend_pid()', { columns() {}, rows: (r) => (l.push(...r), true) }).then(() => ok(l), no)
        })) as [[number]],
        run = c.run.bind(c)
      c.run = async (sql, ...more) => {
        if (sql.includes('pg_constraint')) await eye.run(`select pg_terminate_backend(${pid})`)
        return run(sql, ...more)
      }
      return describe(c, s, t)
    }
    await assert.rejects(h.m['tree.model']({ ds: h.ds, schema: 'st_f' }))
    postgres.describe = describe
    assert.deepEqual(await keys(), [0, 1])
    assert.deepEqual((await h.m['tree.model']({ ds: h.ds, schema: 'st_f' })).length, 2, 'it connects again')
    // One that is too slow says nothing about what is there.
    const first = async (sql: string) => {
      postgres.describe = async (c, s, t) => {
        await c.run(sql, { columns() {}, rows: () => true })
        return describe(c, s, t)
      }
      await h.m['tree.schemas']({ ds: h.ds })
    }
    await first('set statement_timeout = 100')
    await h.m['tree.model']({ ds: h.ds, schema: 'st_f' })
    await first('select pg_sleep(5)')
    await assert.rejects(h.m['tree.model']({ ds: h.ds, schema: 'st_f' }), code('57014'))
    assert.deepEqual(await keys(), [0, 1])
    ok(await eye.run('drop role if exists st_u; create role st_u'))
    await first('set role st_u')
    await h.m['tree.model']({ ds: h.ds, schema: 'st_f' })
    await first('select * from st_f.a')
    await assert.rejects(h.m['tree.model']({ ds: h.ds, schema: 'st_f' }), code('42501'))
    assert.equal(await keys(), undefined)
  } finally {
    postgres.describe = describe
    await h.service.stop()
    await h.m['ds.disconnect']({ id: h.ds, force: true }).catch(() => {})
    await eye.run('drop schema if exists st_f cascade; drop role if exists st_u')
    await eye.service.stop()
  }
})
test('a read that is refused forgets what was read before it, and nothing that came later', async () => {
  const h = await connect(pg),
    dir = h.host.structures!,
    { said, notes } = paper(),
    all = new Structures(dir, notes),
    w = { id: 'x', ds: 'x', source: {}, way: '', catalog: undefined, schema: 's' },
    table = (name: string) => [{ name, kind: 'table' as const, columns: [], indexes: [], foreignKeys: [] }],
    names = async () => [
      (await all.get(w))?.tables.map((t) => t.name),
      (await new Structures(dir, notes).get(w))?.tables.map((t) => t.name)
    ]
  try {
    const old = all.begin(w),
      late = all.begin(w)
    await all.keep(w, late, table('late'))
    await all.refused(w, old)
    assert.deepEqual(await names(), [['late'], ['late']])
    await all.refused(w, all.begin(w))
    assert.deepEqual(await names(), [undefined, undefined])
    await all.keep(w, all.begin(w), table('two'))
    assert.deepEqual(await names(), [['two'], ['two']])
    // While something else is still written, and where the file cannot be removed.
    let go = () => {}
    void (all as any).next('x', () => new Promise<void>((ok) => (go = ok)))
    const gone = all.refused(w, all.begin(w))
    assert.equal(await all.get(w), undefined)
    const [f] = files(dir)
    chmodSync(join(dir, f!, '..'), 0o500)
    go()
    await gone
    assert.equal(await all.get(w), undefined)
    chmodSync(join(dir, f!, '..'), 0o700)
    assert.equal(await new Structures(dir).get(w), undefined, 'it was emptied')
    await all.keep(w, all.begin(w), table('three'))
    assert.deepEqual(await names(), [['three'], ['three']])
    // Refused while an earlier one was just written, and once more where nothing can be done to the file.
    const slow = all.begin(w),
      { valid } = all as any
    let asked = 0
    ;(all as any).valid = (x: unknown, key: string, turn: unknown) => {
      if (turn === slow && ++asked === 3) void all.refused(w, all.begin(w))
      return valid.call(all, x, key, turn)
    }
    const written = all.keep(w, slow, table('slow'))
    await written
    assert.equal(asked, 3)
    assert.equal(await all.get(w), undefined)
    await all.keep(w, all.begin(w), table('four'))
    chmodSync(join(dir, f!), 0o400)
    chmodSync(join(dir, f!, '..'), 0o500)
    chmodSync(dir, 0o500)
    await all.refused(w, all.begin(w))
    assert.equal(await all.get(w), undefined, 'though the file is there')
    assert.match(readFileSync(join(dir, f!), 'utf8'), /four/)
    const next = new Structures(dir, notes)
    assert.equal(await next.get(w), undefined, 'nor after a start')
    assert.equal(await new Structures(dir, { ...notes, get: async () => Promise.reject(new Error('busy')) }).get(w), undefined)
    // What is read then is shown, and written once that can be done.
    await next.keep(w, next.begin(w), table('next'))
    assert.deepEqual(
      (await next.get(w))?.tables.map((t) => t.name),
      ['next']
    )
    assert.equal(await new Structures(dir, notes).get(w), undefined)
    chmodSync(dir, 0o700)
    chmodSync(join(dir, f!, '..'), 0o700)
    const last = new Structures(dir, notes)
    await last.keep(w, last.begin(w), table('last'))
    assert.deepEqual([said.size, (await new Structures(dir, notes).get(w))?.tables.map((t) => t.name)], [1, ['last']])
    await all.keep(w, all.begin(w), table('again'))
    assert.deepEqual(await names(), [['again'], ['again']])
    // What was refused and read anew while the file was read is not what the file said.
    await all.keep(w, all.begin(w), table('five'))
    ;(all as any).recent.clear()
    const early = all.get(w)
    void all.refused(w, all.begin(w))
    const six = all.keep(w, all.begin(w), table('six'))
    assert.deepEqual(
      (await early)?.tables.map((t) => t.name),
      ['six']
    )
    await six
    // One of a connection that is on its way out, too.
    void (all as any).next('x', () => new Promise<void>((ok) => (go = ok)))
    await null
    const left = all.forget('x')
    assert.equal(await all.get(w), undefined)
    go()
    await left
    assert.equal(await all.get(w), undefined)
  } finally {
    all.stop()
    await h.service.stop()
  }
})
const low = { user: 'st_low' }
for (const [name, source, password, before, sql, after] of [
  [
    'PostgreSQL',
    pg,
    PW,
    ['create table st_no(i int)', `create role st_low login password '${PW}'`],
    'select * from st_no',
    ['drop table st_no', 'drop role st_low']
  ],
  [
    'CockroachDB',
    { kind: 'cockroachdb', user: 'root', database: 'defaultdb', ...at('cockroach', 26257) },
    '',
    ['create table st_no(i int)', 'create user st_low'],
    'select * from st_no',
    ['drop table st_no', 'drop user st_low']
  ],
  ...(['mysql', 'mariadb'] as const).map((kind): Case => [
    kind,
    { kind, user: 'root', ...at(kind, 3306), options: { allowPublicKeyRetrieval: 'true' } },
    PW,
    ['create database st_no', 'create table st_no.t(i int)', `create user st_low identified by '${PW}'`],
    'select * from st_no.t',
    ['drop database st_no', 'drop user st_low']
  ]),
  [
    'SQL Server',
    { kind: 'sqlserver', user: 'sa', ...at('mssql', 1433) },
    PW,
    ['create database st_no', `create login st_low with password = '${PW}'`],
    'select * from st_no.sys.tables',
    ['drop database st_no', 'drop login st_low']
  ],
  [
    'Oracle',
    { kind: 'oracle', user: 'system', database: 'FREEPDB1', ...at('oracle', 1521) },
    PW,
    // Without any right it would only be said not to exist, as of one that does not.
    [
      'create table st_no(i int)',
      `create user st_low identified by "${PW}"`,
      'grant create session to st_low',
      'grant insert on st_no to st_low'
    ],
    'select * from system.st_no',
    ['drop table st_no purge', 'drop user st_low cascade']
  ],
  [
    'ClickHouse',
    { kind: 'clickhouse', user: 'default', ...at('clickhouse', 8123) },
    PW,
    ['create table st_no(i int) engine = Memory', `create user st_low identified by '${PW}'`],
    'select * from default.st_no',
    ['drop table st_no', 'drop user st_low']
  ],
  [
    'Cassandra',
    { kind: 'cassandra', user: 'cassandra', ...at('cassandra5', 9042), options: { localDataCenter: 'datacenter1' } },
    'cassandra',
    [
      "create keyspace st_no with replication = {'class':'SimpleStrategy','replication_factor':1}",
      'create table st_no.t(i int primary key)',
      `create role st_low with password = '${PW}' and login = true`
    ],
    'select * from st_no.t',
    ['drop keyspace st_no', 'drop role st_low']
  ]
] as Case[])
  test(`${name}: what was kept goes when it says that this may not be read, and for no other error`, async () => {
    const h = await connect(source, password),
      eye = await connect({ ...source, ...low }, password ? PW : ''),
      d = await loadDriver({ id: 'x', name: 'x', ...source }),
      { describe } = d,
      at = { ds: eye.ds, schema: 'st_none' },
      first = (sql: string) => {
        d.describe = async (c, s, t) => {
          await c.run(sql, { columns() {}, rows: () => true })
          return describe(c, s, t)
        }
      }
    try {
      await each(h, before)
      const o = await openConnection(
        { id: 'x', name: 'x', ...source, ...low },
        password ? { password: PW } : {},
        undefined,
        null,
        new Tunnels({} as any)
      )
      try {
        const run = (text: string) =>
          o.conn.run(text, { columns() {}, rows: () => true }).then(
            () => 'read',
            (e) => e.code
          )
        assert.match(await run(sql), o.driver.denied!)
        for (const x of ['select nothing at all', 'select * from st_nowhere']) assert.doesNotMatch(await run(x), o.driver.denied!)
      } finally {
        await o.conn.close()
        o.release()
      }
      await eye.m['tree.model'](at)
      first('select nothing at all')
      await assert.rejects(eye.m['tree.model'](at))
      assert.ok(await eye.m['tree.kept'](at), 'kept')
      first(sql)
      await assert.rejects(eye.m['tree.model'](at))
      assert.equal(await eye.m['tree.kept'](at), null)
      d.describe = describe
      await eye.m['tree.model'](at)
      assert.ok(await eye.m['tree.kept'](at), 'there again')
    } finally {
      d.describe = describe
      await eye.service.stop()
      for (const x of after) await h.run(x)
      await h.service.stop()
    }
  })
test('MySQL answers after its line was cut between two statements', async () => {
  const h = await connect({ kind: 'mariadb', user: 'root', ...at('mariadb', 3306) }),
    d = await loadDriver({ id: 'x', name: 'x', kind: 'mariadb' }),
    c = await d.connect({
      source: { id: 'x', name: 'x', kind: 'mariadb' },
      ...at('mariadb', 3306),
      user: 'root',
      password: PW,
      options: {},
      tunneled: false,
      timeoutMs: 5000
    })
  try {
    let id: unknown
    await c.run('select connection_id()', { columns() {}, rows: (r) => ((id = r[0]![0]), true) })
    ok(await h.run(`kill ${id}`))
    await until(() => !c.open, 'cut')
    await assert.rejects(c.run('select 1', { columns() {}, rows: () => true }), code('LOST'))
  } finally {
    await c.close()
    await h.service.stop()
  }
})
