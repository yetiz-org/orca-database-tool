import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Files, sweep } from '../../src/worker/transfer.ts'
import { inOrder, mentions } from '../../src/worker/dump.ts'
import { test } from 'node:test'
import { noSuch } from '../../src/worker/drivers/jdbc.ts'
import { createAccount, dropAccount, grant, recompile, setPassword, toggles, toggleTrigger } from '../../src/shared/admin.ts'
import { formatRows } from '../../src/shared/formats.ts'
import { dots, ticks } from '../../src/shared/chart.ts'
import { isHex, literal } from '../../src/shared/dialects.ts'
import { diffRows, pairColumns } from '../../src/shared/rowdiff.ts'
import { canon } from '../../src/worker/datadiff.ts'
import { bounds, parseGeo } from '../../src/shared/geo.ts'
import type { Column, TableInfo } from '../../src/shared/types.ts'

test('geometry in every form databases write it', () => {
  const p = (v: string) => parseGeo(v)
  assert.deepEqual(p('POINT(1 2)'), { shapes: [{ type: 'point', paths: [[[1, 2]]] }] })
  assert.deepEqual(p('SRID=4326;POINT Z (1 2 3)'), { shapes: [{ type: 'point', paths: [[[1, 2]]] }], srid: 4326 })
  assert.deepEqual(p('POINTZ(1.5 -2e1 3)')!.shapes[0]!.paths, [[[1.5, -20]]])
  assert.equal(p('POLYGON((0 0, 4 0, 4 4, 0 0), (1 1, 2 1, 2 2, 1 1))')!.shapes[0]!.paths.length, 2)
  assert.equal(p('MULTIPOINT((1 1), (2 2))')!.shapes.length, 2)
  assert.equal(p('MULTIPOINT(1 1, 2 2)')!.shapes.length, 2)
  assert.deepEqual(
    p('GEOMETRYCOLLECTION(POINT(1 1), LINESTRING(0 0, 1 1))')!.shapes.map((s) => s.type),
    ['point', 'line']
  )
  assert.equal(p('MULTIPOLYGON(((0 0,1 0,1 1,0 0)),((5 5,6 5,6 6,5 5)))')!.shapes.length, 2)
  // POINT(1 2): as PostGIS prints it, as plain WKB, and with MySQL's SRID in front.
  assert.deepEqual(p('0101000020E6100000000000000000F03F0000000000000040'), { shapes: [{ type: 'point', paths: [[[1, 2]]] }], srid: 4326 })
  assert.deepEqual(p('0x0101000000000000000000F03F0000000000000040')!.shapes[0]!.paths, [[[1, 2]]])
  assert.deepEqual(p('0xE61000000101000000000000000000F03F0000000000000040'), {
    shapes: [{ type: 'point', paths: [[[1, 2]]] }],
    srid: 4326
  })
  assert.deepEqual(p('{"type":"Feature","geometry":{"type":"LineString","coordinates":[[0,0],[2,3]]}}')!.shapes[0]!.type, 'line')
  for (const no of [
    'hello world',
    '0x0011223344556677889900',
    'POINT(1)',
    'POINT EMPTY',
    'POLYGON((0 0, 1 1)',
    '{"a":1}',
    '12345678901234567890'
  ])
    assert.equal(p(no), null, no)
  assert.deepEqual(bounds(p('LINESTRING(3 9, -1 2)')!.shapes), { x0: -1, y0: 2, x1: 3, y1: 9 })
})
test('a template of one’s own', () => {
  const columns: Column[] = [
      { name: 'id', type: 'integer', kind: 'number' },
      { name: 'Name', type: 'text', kind: 'text' }
    ],
    go = (row: string) =>
      formatRows(
        {
          format: 'template',
          columns,
          template: { head: '<\\n', row, between: ',\\n', foot: '\\n>' },
          sql: { kind: 'mysql', ref: { name: 't', kind: 'table' } }
        },
        [
          [1, 'a\'"<\\'],
          [2, null]
        ]
      )
  assert.equal(go('${#}:${id}=${name}'), '<\n1:1=a\'"<\\,\n2:2=\n>')
  assert.equal(go('${Name|json}'), `<\n${JSON.stringify('a\'"<\\')},\nnull\n>`)
  assert.equal(go('${name|sql}'), "<\n'a''\"<\\\\',\nNULL\n>")
  assert.equal(go('${name|html}'), "<\na'&quot;&lt;\\,\n\n>")
  assert.throws(() => go('${nope}'), /nope/)
  assert.throws(() => go('${id|exec}'), /filter/)
})
test('accounts, grants and switches', () => {
  const a = { name: 'a"b', password: "p'w", login: true }
  assert.deepEqual(createAccount('postgres', a), [`CREATE ROLE "a""b" LOGIN PASSWORD 'p''w'`])
  assert.deepEqual(createAccount('mysql', { ...a, name: "x'", host: '10.%' }), ["CREATE USER 'x'''@'10.%' IDENTIFIED BY 'p''w'"])
  assert.equal(createAccount('sqlserver', a).length, 2)
  assert.throws(() => createAccount('oracle', { name: 'A', password: 'a"b', login: true }))
  assert.deepEqual(setPassword('oracle', { name: 'A' }, 'x'), ['ALTER USER "A" IDENTIFIED BY "x"'])
  assert.deepEqual(dropAccount('mysql', { name: 'r', host: '%', login: false, notes: [] }), ["DROP ROLE 'r'"])
  assert.deepEqual(grant('postgres', true, ['SELECT', 'DROP DATABASE x'], { schema: 's' }, { name: 'u' }), [
    'GRANT USAGE ON SCHEMA "s" TO "u"',
    'GRANT SELECT ON ALL TABLES IN SCHEMA "s" TO "u"'
  ])
  assert.deepEqual(grant('mysql', false, ['INSERT'], { schema: 's', table: 't' }, { name: 'u', host: '%' }), [
    "REVOKE INSERT ON `s`.`t` FROM 'u'@'%'"
  ])
  assert.deepEqual(grant('oracle', true, ['SELECT'], { schema: 'S' }, { name: 'U' }, ['A', 'B']).length, 2)
  const t: TableInfo = {
    schema: 'S',
    name: 'T',
    kind: 'table',
    columns: [],
    indexes: [],
    foreignKeys: [{ name: 'F', columns: ['a'], refTable: 'x', refColumns: ['a'] }]
  }
  assert.deepEqual(toggles('oracle', t).find((x) => x.what === 'constraints' && !x.on)!.sql, ['ALTER TABLE "S"."T" DISABLE CONSTRAINT "F"'])
  assert.deepEqual(toggles('mysql', t), [])
  assert.deepEqual(toggleTrigger('postgres', { schema: 's', name: 'g', kind: 'trigger', detail: 't' }, false), [
    'ALTER TABLE "s"."t" DISABLE TRIGGER "g"'
  ])
  assert.deepEqual(recompile('oracle', { schema: 'S', name: 'V', kind: 'view' }), ['ALTER VIEW "S"."V" COMPILE'])
  assert.equal(recompile('postgres', { name: 'V', kind: 'view' }), undefined)
})

test('grants: a database name is no pattern, and a MariaDB role has no host', () => {
  assert.deepEqual(grant('mysql', true, ['SELECT'], { schema: 'a_b%c' }, { name: 'u', host: 'h' }), [
    "GRANT SELECT ON `a\\_b\\%c`.* TO 'u'@'h'"
  ])
  assert.deepEqual(grant('mysql', true, ['SELECT'], { schema: 'a_b', table: 't_1' }, { name: 'u' }), [
    "GRANT SELECT ON `a_b`.`t_1` TO 'u'@'%'"
  ])
  assert.deepEqual(grant('mariadb', false, ['SELECT'], { schema: 's' }, { name: 'r', login: false }), ["REVOKE SELECT ON `s`.* FROM 'r'"])
})

test('names a piece of SQL refers to', () => {
  const see = (sql: string) => [...mentions(sql, 'S')].sort()
  assert.deepEqual(
    see('select o.total, total, count(*) from s.orders o join "Odd ""x""" on total = 1 where note = \'from fake\' -- from gone'),
    ['count', 'odd "x"', 'orders']
  )
  assert.deepEqual(see('select a, b from t1, [t 2] where x in (select y from `t``3`)'), ['t 2', 't1', 't`3'])
  assert.deepEqual(see('begin insert into log values (f(1)); update z set n = 1; exec p1; end'), ['f', 'log', 'p1', 'z'])
  assert.deepEqual(
    inOrder([{ name: 'a' }, { name: 'B' }, { name: 'c' }], (x) => ({ a: ['b'], B: ['c'], c: ['a'] })[x.name] ?? []).map((x) => x.name),
    ['c', 'B', 'a']
  )
})

test('chart: dots, sums and round steps', () => {
  const r = [
    ['a', 1],
    ['b', '2.5'],
    ['a', 3],
    [null, null],
    ['c', 'x']
  ]
  assert.deepEqual(dots(r, 0, 1, 'none'), [
    { x: 'a', y: 1 },
    { x: 'b', y: 2.5 },
    { x: 'a', y: 3 }
  ])
  assert.deepEqual(dots(r, 0, 1, 'sum'), [
    { x: 'a', y: 4 },
    { x: 'b', y: 2.5 }
  ])
  assert.deepEqual(dots(r, 0, 1, 'avg')[0], { x: 'a', y: 2 })
  assert.deepEqual(
    dots(r, 0, 1, 'count').map((d) => d.y),
    [2, 1, 1, 1]
  )
  for (const [x, y, z] of [
    [1e16, 1e16 + 4, false],
    [1238218657225965569, 1238218657225965825, false],
    [5e-324, 1e-323, false],
    [5e-324, 1e-323, true],
    [-1e300, 1e300, false],
    [1e300, 1e300, true],
    [-1e16 - 4, -1e16, false],
    [1e16, 1e16 + 4, true]
  ] as const) {
    const t = ticks(x, y, z)
    assert.ok(
      t.length > 1 &&
        t.length < 17 &&
        t.every(Number.isFinite) &&
        new Set(t).size === t.length &&
        t[0]! <= x &&
        t.at(-1)! >= y - Math.abs(y) * 1e-9,
      `${x} ${y}: ${t}`
    )
  }
  assert.deepEqual(dots([['a', 1.7e308]], 0, 1, 'none'), [])
  assert.deepEqual(ticks(3, 97, true), [0, 20, 40, 60, 80, 100])
  assert.deepEqual(ticks(-5, 5, true), [-6, -4, -2, 0, 2, 4, 6])
  for (const [a, b, z] of [
    [0, 0, true],
    [7, 7, false],
    [0.0001, 0.0003, false],
    [-1e300, 1e300, true],
    [1e-300, 2e-300, true]
  ] as const) {
    const t = ticks(a, b, z)
    assert.ok(t.length > 1 && t.length < 15 && t[0]! <= a && t.at(-1)! >= b, String(t))
  }
})
test('two results: rows on one side only, and cells that differ', () => {
  const a = [
      [1, 'x', null],
      [2, 'y', 'n'],
      [2, 'y', 'n']
    ],
    b = [
      [2, 'y', 'n'],
      [1, 'X', ''],
      [3, 'z', null]
    ]
  assert.deepEqual(pairColumns(['id', 'total', 'ID', 'x'], ['total', 'id', 'y', 'id', 'id']), {
    pairs: [
      [0, 1],
      [1, 0],
      [2, 3]
    ],
    alone: ['x', 'y', 'id']
  })
  assert.deepEqual(
    diffRows(a, b, []).map((r) => r.status),
    ['only-b', 'only-b', 'only-a', 'only-a']
  )
  assert.deepEqual(diffRows(a, b, [0]), [
    { status: 'changed', a: a[0], b: b[1], at: [1, 2] },
    { status: 'only-b', b: b[2] },
    { status: 'only-a', a: a[2] }
  ])
  assert.deepEqual(diffRows(a, [...a].reverse(), []), [])
})
test('values of many megabytes can be written out, and odd characters survive a client', () => {
  const big = `0x${'ab'.repeat(20e6)}`
  assert.ok(isHex(big))
  assert.ok(!isHex('0xabc'))
  assert.equal(literal('postgres', big, 'bytea', 'binary').length, big.length + 2)
  assert.equal(
    canon(`{"a": "${'\\"x '.repeat(4e6)}", "b" : 1}`, 'json')!
      .toString()
      .slice(-6),
    '","b":1}'.slice(-6)
  )
  assert.equal(literal('mysql', 'a\r\n\0\x1a\\'), "'a\\r\n\\0\\Z\\\\'")
  assert.equal(literal('sqlite', "it's\r~"), "REPLACE('it''s^~', '^', char(13))")
  assert.equal(literal('sqlserver', 'a\\\nb\\\r\nc\\d'), "REPLACE('a~\nb~\r\nc\\d' COLLATE Latin1_General_BIN2, N'~', N'\\')")
  const o = formatRows(
    {
      format: 'sql-insert',
      columns: [{ name: 'A', type: 'CLOB', kind: 'text' }],
      sql: { kind: 'oracle', ref: { name: 'T', kind: 'table' } }
    },
    [['R&D\n/\n'], ['x'.repeat(9000)]]
  )
  assert.match(o, /VALUES \(REPLACE\(REPLACE\('R~D\^\/\^', '~', CHR\(38\)\), '\^', CHR\(10\)\)\);\nDECLARE\n/)
  assert.ok(o.split('\n').every((l) => l.length < 1000))
  assert.ok(
    formatRows(
      {
        format: 'sql-insert',
        columns: [{ name: 'A', type: 'VARCHAR2(4000)', kind: 'text' }],
        sql: { kind: 'oracle', ref: { name: 'T', kind: 'table' } }
      },
      [["'".repeat(3000)]]
    )
      .split('\n')
      .every((l) => l.length < 1100)
  )
  assert.ok(!/^\/$|&|^$/m.test(o.split('DECLARE')[0]!.trim()))
})
test('folders of exports that nobody comes for any more are cleared, and nothing else', async () => {
  const at = await mkdtemp(join(tmpdir(), 'odbt-sweep-')),
    id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    old = new Date(Date.now() - 25 * 60 * 60_000)
  try {
    for (const [dir, file, age] of [
      ['orca-db-aaaaaa', undefined, old],
      ['orca-db-bbbbbb', id, old],
      ['orca-db-cccccc', undefined, new Date()],
      ['orca-db-dddddd', 'notes.txt', old],
      ['orca-db-other-x', undefined, old],
      // One that is still written: only its file is new.
      ['orca-db-eeeeee', id, new Date()]
    ] as const) {
      await mkdir(join(at, dir))
      if (file) {
        await writeFile(join(at, dir, file), 'x')
        await utimes(join(at, dir, file), age, age)
      }
      const its = dir === 'orca-db-eeeeee' ? old : age
      await utimes(join(at, dir), its, its)
    }
    // A folder in it, of whatever name and age, is nothing of ours; nor is what a link leads to.
    const inner = join(at, 'orca-db-ffffff', id)
    await mkdir(inner, { recursive: true })
    await writeFile(join(inner, 'new'), 'x')
    await utimes(inner, old, old)
    await symlink(join(at, 'orca-db-dddddd'), join(at, 'orca-db-gggggg'))
    await mkdir(join(at, 'orca-db-hhhhhh'))
    await symlink(join(at, 'orca-db-dddddd', 'notes.txt'), join(at, 'orca-db-hhhhhh', id))
    for (const dir of ['orca-db-ffffff', 'orca-db-hhhhhh']) await utimes(join(at, dir), old, old)
    await sweep(at)
    assert.deepEqual((await readdir(at)).sort(), [
      'orca-db-cccccc',
      'orca-db-dddddd',
      'orca-db-eeeeee',
      'orca-db-ffffff',
      'orca-db-gggggg',
      'orca-db-hhhhhh',
      'orca-db-other-x'
    ])
  } finally {
    await rm(at, { recursive: true, force: true })
  }
})
test('the folder of the exports goes with the last of them, and comes again', async () => {
  const files = new Files()
  const [a, b] = await Promise.all([files.create('a'), files.create('b')]),
    dir = dirname(a.path)
  assert.equal(dirname(b.path), dir)
  await files.append(a.id, Buffer.from('x'))
  await files.drop(a.id)
  await files.append(b.id, Buffer.from('y'))
  // One that begins while the last one goes finds a folder all the same.
  const [, c] = await Promise.all([files.drop(b.id), files.create('c')])
  await files.append(c.id, Buffer.from('z'))
  assert.equal(Buffer.from((await files.read(c.id, 0, 9)).data, 'base64').toString(), 'z')
  await files.drop(c.id)
  assert.ok(!existsSync(dir) && !existsSync(dirname(c.path)))
})
test('a driver that has no word for keys is told from one that could not read them', () => {
  for (const [code, message] of [
    ['0A000', 'whatever it says'],
    ['', 'Method not supported'],
    ['', 'Not implemented.'],
    ['', 'This operation is not yet supported']
  ])
    assert.equal(noSuch({ code: code!, message: message! }), true, message)
  for (const message of [
    "SELECT command denied for table 'unsupported_items'",
    'Not supported while the server starts',
    'The line was cut'
  ])
    assert.equal(noSuch({ code: '42000', message }), false, message)
})
