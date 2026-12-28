import assert from 'node:assert/strict'
import { test } from 'node:test'
import { splitStatements } from '../../src/shared/split.ts'
import type { DbKind } from '../../src/shared/types.ts'
import { type Connection, DbError } from '../../src/worker/drivers/base.ts'
import { Script, fromBytes, moved, unowned } from '../../src/worker/script.ts'

/** A connection that keeps what it is told, and refuses what has `bad` in it. */
const fake = (ran: string[]) =>
  ({
    open: true,
    run: async (sql: string) => {
      if (/bad/.test(sql)) throw new Error('no such thing')
      ran.push(sql)
    },
    begin: async () => void ran.push('begin'),
    commit: async () => void ran.push('commit'),
    rollback: async () => void ran.push('rollback')
  }) as unknown as Connection
async function run(kind: DbKind, text: string, size = text.length, o?: ConstructorParameters<typeof Script>[2]) {
  const ran: string[] = [],
    s = new Script(fake(ran), kind, o)
  // As if the pieces were large ones.
  for (let i = 0; i < text.length; i += size) {
    ;(s as any).wait = 0
    await s.write(text.slice(i, i + size))
  }
  await s.end()
  return { ran, s }
}

const FILES: [DbKind, string][] = [
  [
    'mysql',
    "SET a = 1;\n-- it's; no\nDELIMITER $$\nCREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN SET @a = 1; END$$\nDELIMITER ;\nINSERT INTO x VALUES ('a;\nb'),\n(2);\n/*!40000 ALTER TABLE x DISABLE KEYS */;\nselect 1"
  ],
  [
    'postgres',
    "create function f() returns int language sql as $x$ select 1; select 2 $x$;\ninsert into t values (E'\\';', ';');\nselect 3;\n"
  ],
  ['sqlserver', 'create table a(i int);\nGO\ncreate procedure p as\nselect 1;\nselect 2;\nGO 2\nselect 4; select 5\nGO\nselect 6'],
  ['oracle', "create table a(i number);\nbegin\n  null;\nend;\n/\ninsert into a values ('/\n');\ncommit;\n"],
  ['sqlite', 'create trigger g after insert on p begin insert into l values (1); end;\nselect 1;\n'],
  ['cassandra', 'BEGIN BATCH INSERT INTO a (b) VALUES (1); APPLY BATCH;\nselect * from a;'],
  ['mongodb', 'db.a.find({\n a: 1 })\ndb.b.find()\n'],
  ['redis', 'SET a 1\nGET a\n']
]
test('a script runs the same in pieces of any size', async () => {
  for (const [kind, text] of FILES) {
    const whole = splitStatements(text, kind).flatMap((s) => Array.from({ length: s.repeat ?? 1 }, () => s.text))
    assert.ok(whole.length > 1, kind)
    for (let size = 1; size <= text.length; size++) assert.deepEqual((await run(kind, text, size)).ran, whole, `${kind}, ${size}`)
  }
})
test('it stops at an error and says where, or passes over it', async () => {
  const text = 'select 1;\n\n-- two\nselect bad;\nselect 3;\n'
  for (const size of [1, 7, 99]) {
    await assert.rejects(run('postgres', text, size), /^DbError: Line 4: no such thing\nselect bad$/)
    const { ran, s } = await run('postgres', text, size, { optional: /^/ })
    assert.deepEqual(ran, ['select 1', 'select 3'])
    assert.match(s.failed.join(), /^Line 4: no such thing/)
  }
})
test('a file of pg_dump: its rows come as COPY', async () => {
  const text =
    '\\restrict k3y\n\nSET x = 0;\nCOPY public.t (a, "b c") FROM stdin;\n1\tit\'s\\ttab; \\\\N\n\\N\t\n\\.\n\n\nCOPY public.none (a) FROM stdin;\n\\.\n\nselect 1;\n\n\\unrestrict k3y\n'
  for (let size = 1; size <= text.length; size++)
    assert.deepEqual(
      (await run('postgres', text, size)).ran.flatMap((s) =>
        s.replace(/^INSERT INTO public\.t \(a, "b c"\) OVERRIDING SYSTEM VALUE VALUES /, '').split(/(?<=\)), (?=\()/)
      ),
      ['SET x = 0', 'begin', "('1', 'it''s\ttab; \\N')", "(NULL, '')", 'commit', 'begin', 'commit', 'select 1'],
      String(size)
    )
  // All of a COPY or nothing, whatever comes after it.
  const { ran, s } = await run('postgres', 'COPY t (a) FROM stdin;\nbad\n2\n\\.\nselect 1;\n', 1, { optional: /^/ })
  assert.deepEqual([ran, s.failed.length], [['begin', 'rollback', 'select 1'], 1])
  await assert.rejects(run('postgres', 'COPY t (a) FROM stdin;\n1\n'), /do not end/)
  await assert.rejects(run('postgres', 'COPY t FROM stdin WITH (FORMAT csv);\n1\n\\.\n'), /without options/)
  await assert.rejects(run('postgres', 'select 1;\n\\connect x\n'), /Line 2: only psql knows \\connect/)
})
test('binary values of mysqldump, between text', () => {
  const bytes = (...l: (string | number[])[]) => Buffer.concat(l.map((x) => Buffer.from(x as string))).toString('latin1')
  assert.equal(
    fromBytes(bytes("INSERT INTO `t` VALUES ('王 _binary ',_binary '\\0", [0xff, 0xe7], "\\'\\\\''\\Z','é',_binary '')")),
    "INSERT INTO `t` VALUES ('王 _binary ',_binary 0x00ffe7275c271a,'é',_binary '')"
  )
  for (const x of [
    ["INSERT INTO `t` VALUES ('", [0xff], "')"],
    ['-- ', [0xe7]]
  ])
    assert.throws(() => fromBytes(bytes(...x)), /not UTF-8/)
})
test('names move to another schema, and text stays', () => {
  const my = (s: string) => moved(s, 'mysql', 'a', 'b-c'),
    pg = (s: string) => moved(s, 'postgres', 'a', 'b')
  assert.equal(my("INSERT INTO `a`.`t` VALUES ('`a`.x')"), "INSERT INTO `b-c`.`t` VALUES ('`a`.x')")
  assert.equal(my('USE `a`'), 'USE `b-c`')
  assert.equal(
    my("CREATE VIEW `a`.`v` AS select `x`.`a`.`q`, 'a.b' from a.t -- a.t"),
    "CREATE VIEW `b-c`.`v` AS select `x`.`a`.`q`, 'a.b' from `b-c`.t -- a.t"
  )
  assert.equal(
    pg("ALTER TABLE a.t ADD x int DEFAULT nextval('a.s'::regclass), y \"a\".kind DEFAULT 'a.s'"),
    'ALTER TABLE "b".t ADD x int DEFAULT nextval(\'"b".s\'::regclass), y "b".kind DEFAULT \'a.s\''
  )
  assert.equal(
    pg('SELECT setval(pg_get_serial_sequence(\'"a"."t"\', \'a\'), 5)'),
    'SELECT setval(pg_get_serial_sequence(\'"b"."t"\', \'a\'), 5)'
  )
  assert.equal(
    pg("CREATE FUNCTION a.f() RETURNS int\n LANGUAGE sql\n SET search_path TO 'a', 'public'\nAS $function$ select a.g('a.x') $function$"),
    "CREATE FUNCTION \"b\".f() RETURNS int\n LANGUAGE sql\n SET search_path TO 'b', 'public'\nAS $function$ select \"b\".g('a.x') $function$"
  )
  assert.equal(
    unowned('CREATE ALGORITHM=UNDEFINED DEFINER=`ro``ot`@`%` SQL SECURITY DEFINER VIEW `a`.`v` AS select 1', 'mysql'),
    'CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `a`.`v` AS select 1'
  )
  assert.equal(unowned('CREATE DEFINER=`r`@`h` FUNCTION f() RETURNS int RETURN 1', 'mariadb'), 'CREATE FUNCTION f() RETURNS int RETURN 1')
})

test('CockroachDB asks to do a statement again, which is done outside a transaction only', async () => {
  let asks = 0,
    tx = false,
    over = false,
    keepGoing = false
  const ran: string[] = [],
    conn = {
      open: true,
      inTx: () => tx,
      run: async (sql: string) => {
        ran.push(sql)
        if (asks-- > 0) {
          if (over) tx = false
          throw new DbError('restart transaction', { code: '40001' })
        }
        return {}
      }
    } as unknown as Connection,
    go = async (kind: 'cockroachdb' | 'postgres', step = () => {}) => {
      // Whatever may fail: a stop is no failure.
      const s = new Script(conn, kind, { step, ...(keepGoing ? { optional: /^/ } : {}) })
      await s.write('insert into a values (1);\n')
      await s.end()
      return s.statements
    }
  asks = 3
  assert.equal(await go('cockroachdb'), 1)
  assert.equal(ran.length, 4)
  asks = 1
  await assert.rejects(go('postgres'), /restart/)
  asks = 1
  tx = true
  await assert.rejects(go('cockroachdb'), /restart/)
  // Refused, a COMMIT leaves no transaction behind.
  asks = 1
  tx = true
  ran.length = 0
  over = true
  await assert.rejects(go('cockroachdb'), /restart/)
  assert.equal(ran.length, 1)
  over = false
  // Stopped while it waits to do it again.
  for (keepGoing of [false, true]) {
    asks = 99
    tx = false
    ran.length = 0
    await assert.rejects(
      go('cockroachdb', () => {
        if (ran.length) throw new DbError('Cancelled')
      }),
      /Cancelled/
    )
    assert.equal(ran.length, 1)
  }
  keepGoing = false
  asks = 99
  ran.length = 0
  await assert.rejects(go('cockroachdb'), /restart/)
  assert.equal(ran.length, 10)
})
