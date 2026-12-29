import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DIALECTS, literal, prettyId, quoteId, written } from '../../src/shared/dialects.ts'
import { diffSchemas, diffScript } from '../../src/shared/diff.ts'
import { createFormatter, formatRows, guessTypes, parseDelimited, parseJsonRows } from '../../src/shared/formats.ts'
import { splitParts } from '../../src/shared/rpc.ts'
import { alterTable, changeSql, createTable, dropObject, refreshView } from '../../src/shared/sqlgen.ts'
import type { Column, DbKind, TableInfo } from '../../src/shared/types.ts'
import { parseUrl } from '../../src/shared/url.ts'
import { splitStatements } from '../../src/shared/split.ts'

test('hostile names and values stay inside their quotes', () => {
  const evil = `a"b]c\`d'; DROP TABLE x; --`
  for (const kind of Object.keys(DIALECTS) as DbKind[]) {
    if (!DIALECTS[kind].sql) continue
    if (written(kind) === 'oracle') {
      assert.throws(() => quoteId(kind, evil))
      continue
    }
    const sql = `${dropObject(kind, { schema: evil, name: evil, kind: 'table' })}; SELECT ${literal(kind, `it's \\'; DROP TABLE x; --`)}`
    const list = splitStatements(sql, kind)
    assert.equal(list.length, 2, `${kind}: ${sql}`)
  }
  assert.throws(() => quoteId('postgres', 'a\0b'))
  assert.equal(prettyId('postgres', 'Users'), '"Users"')
  assert.equal(prettyId('postgres', 'users'), 'users')
  assert.equal(prettyId('mysql', 'order'), '`order`')
})
test('a name gets quotes where the database would read something else', () => {
  // What each database really refuses is tried in test/db/reserved.test.ts.
  for (const [kinds, quoted, plain] of [
    ['postgres cockroachdb redshift greenplum jdbcpg', 'collation array authorization only both current_date current_user session_user localtime', 'comment file name status type groups interval system'],
    ['mysql mariadb', 'interval condition change groups system schema usage current_date current_user utc_time returning', 'comment name status type file plan'],
    ['sqlserver', 'plan percent file open close function schema public current_timestamp session_user label', 'comment name status type groups interval'],
    ['oracle', 'ACCESS COMMENT FILE RESOURCE SHARE INITIAL SYSDATE CURRENT_DATE ROWNUM SYSTIMESTAMP', 'NAME STATUS TYPE GROUPS PLAN'],
    ['jdbcms', 'PLAN PERCENT', 'STATUS'],
    ['jdbcora', 'COMMENT SYSDATE', 'STATUS'],
    ['cassandra keyspaces', 'token schema entries', 'comment name type'],
    ['sqlite', 'transaction current_date', 'comment token'],
    ['cockroachdb', 'family', '']
  ] as const)
    for (const kind of kinds.split(' ') as DbKind[]) {
      for (const x of quoted.split(' ')) assert.equal(prettyId(kind, x), quoteId(kind, x), `${kind} ${x}`)
      for (const x of plain.split(' ').filter(Boolean)) assert.equal(prettyId(kind, x), x, `${kind} ${x}`)
    }
})
test('row changes bind values and need a key', () => {
  const ref = { schema: 's', name: 't', kind: 'table' as const }
  assert.deepEqual(
    changeSql('postgres', ref, { type: 'update', key: { id: 1 }, values: { a: "x'y", b: null } }, { id: 'integer', a: 'text' }, 'dollar'),
    {
      sql: 'UPDATE "s"."t" SET "a" = $1::text, "b" = NULL WHERE "id" = $2::integer',
      params: [
        { value: "x'y", type: 'text', kind: 'text' },
        { value: 1, type: 'integer', kind: 'number' }
      ]
    }
  )
  assert.equal(
    changeSql('mysql', ref, { type: 'delete', key: { id: null, k: 'a' } }, {}, 'inline').sql,
    "DELETE FROM `s`.`t` WHERE `id` IS NULL AND `k` = 'a'"
  )
  assert.throws(() => changeSql('mysql', ref, { type: 'delete', key: {} }, {}, 'inline'))
  // A cast to a type with a length cuts what is too long, and says nothing.
  for (const [type, cast] of [
    ['character varying(5)', 'character varying'],
    ['varchar( 5 )', 'varchar'],
    ['VarChar (5) [ ]', 'VarChar [ ]'],
    ['character  varying\n( 5 ) []', 'character  varying []'],
    ['pg_catalog.varchar(5)', 'pg_catalog.varchar'],
    ['national character varying(5)', 'national character varying'],
    ['character( 5 )', 'bpchar'],
    ['pg_catalog . char (5)', 'bpchar'],
    ['nchar(5)[3]', 'bpchar[3]'],
    ['character', 'bpchar'],
    ['bit( 3 )', 'varbit'],
    ['BIT', 'varbit'],
    ['bit varying(3)', 'bit varying'],
    ['STRING(5)', 'STRING'],
    ['"char"', '"char"'],
    ['"s"."odd (5) name"', '"s"."odd (5) name"'],
    ['numeric(4, 1)', 'numeric'],
    ['timestamp(3) with time zone', 'timestamp with time zone']
  ] as const)
    assert.equal(
      changeSql('postgres', ref, { type: 'insert', values: { a: 'x' } }, { a: type }, 'dollar').sql,
      `INSERT INTO "s"."t" ("a") VALUES ($1::${cast})`
    )
  assert.match(
    changeSql('redshift', ref, { type: 'insert', values: { a: 'x' } }, { a: 'character varying(5)' }, 'dollar').sql,
    /\$1::varchar\(65535\)/
  )
  assert.equal(
    changeSql('postgres', ref, { type: 'insert', values: { a: { default: true } } }, {}, 'inline').sql,
    'INSERT INTO "s"."t" DEFAULT VALUES'
  )
})
const table: TableInfo = {
  schema: 'public',
  name: 't',
  kind: 'table',
  columns: [
    { name: 'id', type: 'integer', nullable: false },
    { name: 'a', type: 'text', nullable: true }
  ],
  primaryKey: { name: 't_pkey', columns: ['id'] },
  indexes: [{ name: 'i', columns: ['a'], unique: false }],
  foreignKeys: []
}
test('alter table', () => {
  const to = structuredClone({
    ...table,
    columns: [
      { ...table.columns[0]!, was: 'id' },
      { name: 'b', type: 'varchar(10)', nullable: false, was: 'a' },
      { name: 'c', type: 'int', nullable: true }
    ],
    indexes: [{ name: 'i', columns: ['b'], unique: false }]
  })
  assert.deepEqual(alterTable('postgres', table, to), [
    'ALTER TABLE "public"."t" RENAME COLUMN "a" TO "b"',
    'ALTER TABLE "public"."t" ALTER COLUMN "b" TYPE varchar(10) USING "b"::varchar',
    'ALTER TABLE "public"."t" ALTER COLUMN "b" SET NOT NULL',
    'ALTER TABLE "public"."t" ADD COLUMN "c" int'
  ])
  assert.deepEqual(alterTable('postgres', table, { ...table, columns: table.columns.map((c) => ({ ...c, was: c.name })) }), [])
  assert.throws(() => alterTable('sqlite', table, { ...table, columns: table.columns.map((c) => ({ ...c, was: c.name, type: 'BLOB' })) }))
})
test('a name is never more than a name', () => {
  const ref = { schema: 'S', name: "x'); EXECUTE IMMEDIATE 'DROP TABLE T'; END; --", kind: 'matview' as const }
  assert.equal(
    refreshView('oracle', ref),
    `BEGIN DBMS_MVIEW.REFRESH('"S"."x''); EXECUTE IMMEDIATE ''DROP TABLE T''; END; --"'); END;`
  )
  assert.equal(refreshView('oracle', { ...ref, name: 'V' }), `BEGIN DBMS_MVIEW.REFRESH('"S"."V"'); END;`)
})
test('schema comparison', () => {
  const b = structuredClone(table)
  b.columns.push({ name: 'old', type: 'text', nullable: true })
  const d = diffSchemas('postgres', [table, { ...table, name: 'n' }], [b, { ...table, name: 'gone' }], 'public')
  assert.deepEqual(
    d.map((x) => [x.name, x.status]),
    [
      ['gone', 'removed'],
      ['n', 'added'],
      ['t', 'changed']
    ]
  )
  assert.deepEqual(d[2]!.sql, ['ALTER TABLE "public"."t" DROP COLUMN "old"'])
  assert.equal(diffSchemas('postgres', [table], [table])[0]!.status, 'same')
  // What one account may not see is not dropped for another, nor made twice.
  const seen: TableInfo = { ...table, indexes: [{ name: 'i', columns: ['a'], unique: false }] },
    unseen: TableInfo = { ...table, indexes: [], unknown: ['indexes'] }
  for (const [x, y] of [
    [seen, unseen],
    [unseen, seen],
    [unseen, unseen]
  ] as const)
    assert.deepEqual(diffSchemas('clickhouse', [x], [y]), [
      { name: 't', status: 'same', notes: [], sql: [], after: [], refs: [], unknown: ['indexes'] }
    ])
  assert.match(diffSchemas('clickhouse', [{ ...seen, indexes: [] }], [seen])[0]!.sql.join(), /DROP INDEX/)
  // Another difference is still found, and only that.
  assert.deepEqual(
    diffSchemas('clickhouse', [{ ...unseen, columns: [...table.columns, { name: 'n', type: 'Int32', nullable: false }] }], [seen])[0]!.sql.map((x) =>
      /ADD COLUMN|INDEX/.exec(x)?.[0]
    ),
    ['ADD COLUMN']
  )
  // An index of ClickHouse is made where the table is, and is the same one there.
  const skips = (schema: string): TableInfo => ({
    ...table,
    schema,
    indexes: [{ name: 'i', columns: ['id'], unique: false, def: `ALTER TABLE \`${schema}\`.\`t\` ADD INDEX \`i\` id TYPE minmax GRANULARITY 2` }]
  })
  assert.match(diffSchemas('clickhouse', [skips('a $& b')], [], 'c')[0]!.sql.join(), /ALTER TABLE `c`\.`t` ADD INDEX `i` id TYPE minmax GRANULARITY 2$/)
  assert.equal(diffSchemas('clickhouse', [skips('a $& b')], [skips('c')], 'c')[0]!.status, 'same')
  // A key has a direction where the database keeps one.
  const down = (desc?: string[]): TableInfo => ({
    ...table,
    columns: ['a', 'b'].map((name) => ({ name, type: 'int', nullable: false })),
    primaryKey: { name: 'k', columns: ['a', 'b'], ...(desc ? { desc } : {}) }
  })
  assert.match(createTable('sqlserver', down(['b']))[0]!, /PRIMARY KEY \(\[a\], \[b\] DESC\)/)
  assert.match(createTable('mysql', down(['a']))[0]!, /PRIMARY KEY \(`a` DESC, `b`\)/)
  assert.match(createTable('postgres', down(['b']))[0]!, /PRIMARY KEY \("a", "b"\)/)
  assert.equal(diffSchemas('sqlserver', [down(['b'])], [down(['b'])])[0]!.status, 'same')
  assert.deepEqual(diffSchemas('sqlserver', [down(['b'])], [down()])[0]!.sql, [
    'ALTER TABLE [public].[t] DROP CONSTRAINT [k]',
    'ALTER TABLE [public].[t] ADD CONSTRAINT [k] PRIMARY KEY ([a], [b] DESC)'
  ])
  // One that does not tell the direction is no reason to make the key anew, nor to guess one.
  const dim = (l: string[]): TableInfo => ({ ...down(), primaryKey: { name: 'k', columns: l }, unknown: ['direction'] })
  for (const [x, y] of [
    [dim(['a', 'b']), down(['b'])],
    [down(['b']), dim(['a', 'b'])]
  ] as const)
    assert.deepEqual([diffSchemas('sqlserver', [x], [y])[0]!.status, diffSchemas('sqlserver', [x], [y])[0]!.sql], ['same', []])
  const moved = diffSchemas('sqlserver', [dim(['b', 'a'])], [down(['b'])])[0]!
  assert.deepEqual([moved.sql, moved.after], [[], []])
  assert.match(moved.error!, /direction of the primary key could not be read/)
  // A server that never tells is no reason not to make a table, but it is said what may be missing.
  const [made] = diffSchemas('sqlserver', [{ ...down(), unknown: ['foreign keys', 'primary key'] }], [])
  assert.match(made!.sql[0]!, /^-- Could not be read: its foreign keys, its primary key\.\nCREATE TABLE /)
  assert.deepEqual([made!.status, made!.notes[1], made!.error], ['added', 'Could not be read: its foreign keys, its primary key', undefined])
  // The same for keys that could not be read at all.
  const bare: TableInfo = { ...down(), foreignKeys: [], unknown: ['primary key', 'foreign keys'] },
    whole: TableInfo = { ...down(['b']), foreignKeys: [{ name: 'f', columns: ['a'], refTable: 't', refColumns: ['a'] }] }
  delete bare.primaryKey
  for (const [x, y] of [
    [bare, whole],
    [whole, bare]
  ] as const) {
    const [d] = diffSchemas('sqlserver', [x], [y])
    assert.deepEqual([d!.status, d!.sql, d!.after], ['same', [], []])
  }
  const serial = (schema: string): TableInfo => ({
    ...table,
    schema,
    columns: [{ name: 'id', type: 'integer', nullable: false, default: `nextval('${schema}.t_id_seq'::regclass)` }],
    indexes: []
  })
  assert.equal(diffSchemas('postgres', [serial('one')], [serial('two')], 'two')[0]!.status, 'same')
  const a = { ...table, name: 'a', foreignKeys: [{ name: 'f', columns: ['id'], refTable: 'z', refColumns: ['id'] }] },
    z = { ...table, name: 'z' }
  const add = diffScript(diffSchemas('postgres', [a, z], [], 'public')),
    drop = diffScript(diffSchemas('postgres', [], [z, a], 'public'))
  assert.match(add.at(-1)!, /ADD CONSTRAINT "f" FOREIGN KEY/)
  assert.equal(add.filter((s) => /FOREIGN KEY/.test(s)).length, 1)
  assert.deepEqual(drop, ['DROP TABLE "public"."a"', 'DROP TABLE "public"."z"'])
  assert.match(createTable('mysql', table)[0]!, /PRIMARY KEY \(`id`\)/)
})
const cols: Column[] = [
  { name: 'n', type: 'int', kind: 'number' },
  { name: 't', type: 'text', kind: 'text' }
]
test('CSV round trip keeps NULL, empty text, quotes and line breaks', () => {
  const rows = [
    [1, null],
    [2, ''],
    [3, 'a "q", b\r\nc'],
    [null, ' x ']
  ]
  const csv = formatRows({ format: 'csv', columns: cols }, rows)
  assert.deepEqual(
    parseDelimited(csv).rows,
    rows.map((r) => r.map((c) => (typeof c === 'number' ? String(c) : c)))
  )
  assert.deepEqual(parseDelimited('a;b\n1;2\n').rows, [['1', '2']])
  assert.throws(() => parseDelimited('a,b\n"x,1'))
})
test('JSON and SQL exports', () => {
  assert.deepEqual(
    JSON.parse(
      formatRows({ format: 'json', columns: cols }, [
        [1, 'a'],
        ['12345678901234567890', null]
      ])
    ),
    [
      { n: 1, t: 'a' },
      { n: '12345678901234567890', t: null }
    ]
  )
  assert.deepEqual(JSON.parse(formatRows({ format: 'json', columns: cols }, [])), [])
  assert.equal(
    formatRows({ format: 'sql-insert', columns: cols, sql: { kind: 'postgres', ref: { name: 't', kind: 'table' } } }, [
      [1, "it's"],
      [2, null]
    ]),
    `INSERT INTO "t" ("n", "t") VALUES\n  (1, 'it''s'),\n  (2, NULL);\n`
  )
  assert.throws(() =>
    createFormatter({ format: 'sql-update', columns: cols, sql: { kind: 'postgres', ref: { name: 't', kind: 'table' } } })
  )
  assert.deepEqual(guessTypes(parseJsonRows('[{"a":1,"b":"2024-01-01"},{"a":2.5,"c":true}]')), ['number', 'date', 'bool'])
})
test('connection URLs', () => {
  assert.deepEqual(parseUrl('postgresql://u:p%40ss@h:5433/db?sslmode=require'), {
    source: { kind: 'postgres', name: 'db', host: 'h', port: 5433, database: 'db', user: 'u', ssl: { mode: 'require' } },
    password: 'p@ss'
  })
  assert.deepEqual(parseUrl('jdbc:sqlserver://h:1444;databaseName=x;user=sa;password=y'), {
    source: { kind: 'sqlserver', name: 'x', host: 'h', port: 1444, database: 'x', user: 'sa' },
    password: 'y'
  })
  assert.equal(parseUrl('jdbc:oracle:thin:@//h:1521/svc')!.source.database, 'svc')
  assert.equal(parseUrl('sqlite:///abs/a.db')!.source.file, '/abs/a.db')
  assert.equal(parseUrl('jdbc:sqlite:rel.db')!.source.file, 'rel.db')
  assert.equal(parseUrl('mongodb+srv://c.example.net/x')!.source.options!['srv'], 'true')
  assert.equal(parseUrl('jdbc:db2://h/x')!.source.kind, 'jdbc')
  assert.equal(parseUrl('hello'), null)
  assert.equal(parseUrl('https://example.com'), null)
})
test('long answers split under the limit and join back', () => {
  const s = JSON.stringify({ a: '"\\\u0001é漢😀'.repeat(60000) }),
    parts = splitParts(s)
  assert.ok(parts.length > 1)
  assert.equal(parts.join(''), s)
  for (const p of parts) assert.ok(Buffer.byteLength(JSON.stringify({ s: p })) < 1024 * 1024)
})
