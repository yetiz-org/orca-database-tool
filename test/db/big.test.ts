// Values of several megabytes, and text that SQL*Plus would take for its own, through every way out and back.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { DataSource, DbKind } from '../../src/shared/types.ts'
import { PW, at, connect, ok } from './env.ts'

type Src = Partial<DataSource> & { kind: DbKind }
const dir = mkdtempSync(join(tmpdir(), 'odbt-big-')),
  N = 5 * 1048576,
  my: Src = { kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } }
/** Everything a client may trip over, then plain text up to the size. */
const ODD = "R&D 'x'\n/\n\n; -\r\n~^|`#@%$!* 王😀\\n\\\n.\n",
  TEXT = ODD + '😀王a'.repeat(300_000),
  BYTES = '0x' + '89504e47ff00'.repeat(Math.ceil(N / 6))
const CASES: [string, Src, string | undefined, string, string, string, string[], string[]][] = [
  [
    'PostgreSQL',
    { kind: 'postgres', ...at('postgres', 5432), user: 'postgres' },
    undefined,
    'dv_g',
    'text',
    'bytea',
    ['drop schema if exists dv_g cascade'],
    ['create schema dv_g']
  ],
  ['MySQL', my, undefined, 'dv_g', 'longtext', 'longblob', ['drop database if exists dv_g'], ['create database dv_g']],
  [
    'MariaDB',
    { ...my, kind: 'mariadb', ...at('mariadb', 3306) },
    undefined,
    'dv_g',
    'longtext',
    'longblob',
    ['drop database if exists dv_g'],
    ['create database dv_g']
  ],
  [
    'SQL Server',
    { kind: 'sqlserver', ...at('mssql', 1433), user: 'sa', ssl: { mode: 'require' } },
    undefined,
    'dv_g',
    'nvarchar(max)',
    'varbinary(max)',
    ['drop table if exists dv_g.t2', 'drop table if exists dv_g.t', 'drop schema if exists dv_g'],
    ['create schema dv_g']
  ],
  [
    'Oracle',
    { kind: 'oracle', ...at('oracle', 1521), user: 'system', database: 'FREEPDB1' },
    undefined,
    'DV_G',
    'clob',
    'blob',
    ['drop user DV_G cascade'],
    [`create user DV_G identified by "${PW}" quota unlimited on users`]
  ],
  [
    'SQLite',
    { kind: 'sqlite', file: join(dir, 'big.db'), options: { create: 'true' } },
    undefined,
    'main',
    'text',
    'blob',
    ['drop table if exists t2', 'drop table if exists t'],
    []
  ],
  [
    'ClickHouse',
    { kind: 'clickhouse', ...at('clickhouse', 8123), user: 'default' },
    undefined,
    'dv_g',
    'String',
    'String',
    ['drop database if exists dv_g'],
    ['create database dv_g']
  ]
]
/** What clients take for their own commands, and lengths where a type changes. Short, long, plain and Unicode text go into one INSERT. */
const TRICKS = [
  'a\nGO\nb',
  'a\n  go 5\nb',
  '$(HOME) $(x)',
  ':r file\n:setvar x 1\n!!ls\n:exit',
  "'".repeat(3000),
  'x'.repeat(4000),
  'x'.repeat(4001),
  '王'.repeat(1333),
  '王'.repeat(1334),
  '&\n'.repeat(2000),
  'a\nDELIMITER $$\nb;\n$$\n\\g \\G \\q\n\\. x\n\\',
  '.quit\n.bail on\n;\n',
  '--c\n/* x\n*/ # y',
  '\u2028\u00a0\ufeff\t',
  "it''s ''",
  '\\\n\\\r\n\\',
  'EXIT\nQUIT;\nSPOOL x\n@file\n-\n--',
  'x -\ny',
  '"`[]',
  "\\copy t from program 'x'\n\\!ls\n:v :'v'",
  'a\rb\r\rc',
  '%s ${x} %%',
  '\\\rx\\\r\r\n\\\n\r\n\\\r\n\n\\\\\r\n\\\r\\\r\n',
  "// a@b.c #1\n$(document).ready(function(){ var x = ~~(5 % 3) ^ 2 | 1; if (!x) $('#id').val(`a${x*2}`); });",
  '#!/bin/bash\r\nfor f in $(ls *.txt | sort); do echo "~$f" & done; [ ! -e @x ] && x=`date +%s`^1 # $(HOME)\r\n',
  // Nothing plain is left to stand in for another character here.
  `$(A)&\r\n${String.fromCharCode(...Array.from({ length: 126 }, (_, i) => i + 1))}`,
  `\ue000$(A)&\r\n\ue001${String.fromCharCode(...Array.from({ length: 126 }, (_, i) => i + 1))}王`,
  '$($($(x$)$'.repeat(900) + '~^|`#@%!*0123456789'
]
// The same pieces in every order, always the same ones.
{
  const bits = [
    '$(',
    '$(HOME)',
    '$',
    ')',
    '&',
    '\n',
    '\r\n',
    '\r',
    '\n/\n',
    '\n\n',
    "'",
    '\\',
    '\\\n',
    '\\\r\n',
    '\\\r',
    '\nGO\n',
    ';',
    '--',
    '/*',
    ...'~^|`#@%!*0123456789',
    '王',
    '😀',
    '\ue000',
    ' ',
    'a',
    '\x01',
    '\t',
    '"',
    '\x1a'
  ]
  let seed = 7
  const next = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return Math.floor((seed / 2147483648) * n)
  }
  for (let i = 0; i < 120; i++) TRICKS.push(Array.from({ length: i % 40 ? 1 + next(60) : 3000 }, () => bits[next(bits.length)]).join(''))
}
/** Says where two values part, without printing megabytes. */
const same = (x: unknown[], y: unknown[], what: string) =>
  x.forEach((r, i) =>
    (r as string[]).forEach((v, j) => {
      const w = (y[i] as string[])[j]!
      if (v === w) return
      let n = 0
      while (v?.[n] === w[n]) n++
      assert.fail(
        `${what}: row ${i + 1}, column ${j + 2} differs at ${n} of ${w.length}/${v?.length}: ${JSON.stringify(v?.slice(Math.max(0, n - 9), n + 9))} for ${JSON.stringify(w.slice(Math.max(0, n - 9), n + 9))}`
      )
    })
  )
describe('large values', { concurrency: 4 }, () => {
  for (const [name, src, pw, S, text, blob, gone, make] of CASES)
    test(`${name}: values of several megabytes`, async () => {
      const h = await connect(src, pw),
        up = name === 'Oracle',
        T = up ? 'T' : 't',
        T2 = up ? 'T2' : 't2',
        [id, a, b] = up ? ['ID', 'A', 'B'] : ['id', 'a', 'b'],
        click = name === 'ClickHouse',
        ref = (n: string) => ({ schema: S, name: n, kind: 'table' as const })
      const table = (n: string) =>
        `create table ${S}.${n}(${id} ${click ? 'Int32' : up ? 'number(9)' : 'int'} ${click ? '' : 'primary key'}, ${a} ${text}, ${b} ${blob})${click ? ` engine = MergeTree order by ${id}` : ''}`
      const seen = async (n: string) => {
        const out: unknown[] = []
        for (const k of [1, 2]) {
          const v: unknown[] = []
          for (const column of [a, b]) v.push(await h.m['data.cell']({ ds: h.ds, ref: ref(n), column: column!, key: { [id!]: k } }))
          out.push(v)
        }
        return out
      }
      const file = async (from: any, format: string) => {
        const e = await h.wait(
          await h.m['export.start']({ ds: h.ds, name: 'd.sql', from, options: { format, ref: ref(T), key: [id!] } as any })
        )
        assert.equal(e.error, undefined)
        const { file: f, size } = e.value as any,
          l: Buffer[] = []
        for (let o = 0; o < size; o += 640000)
          l.push(Buffer.from((await h.m['file.read']({ id: f, offset: o, length: 640000 })).data, 'base64'))
        return Buffer.concat(l).toString()
      }
      try {
        for (const x of gone) await h.run(x)
        for (const x of [...make, table(T), table(T2)]) ok(await h.run(x))
        // An edit, as the value editor sends it.
        const rows: [number, string, string][] = [
            [1, TEXT, click ? 'b'.repeat(N) : BYTES],
            [2, ODD, click ? 'x' : '0x00ff']
          ],
          was = rows.map((r) => r.slice(1))
        await h.m['data.changes']({
          ds: h.ds,
          ref: ref(T),
          changes: rows.map((r) => ({ type: 'insert', values: { [id!]: r[0], [a!]: r[1], [b!]: r[2] } }))
        })
        assert.ok(
          (await seen(T)).every((r, i) => (r as string[]).every((v, j) => v === was[i]![j])),
          'edited'
        )
        const c = await h.wait(await h.m['copy.start']({ from: { ds: h.ds, ref: ref(T) }, to: { ds: h.ds, ref: ref(T2) }, create: false }))
        assert.equal(c.error, undefined)
        same(await seen(T2), was, 'copied')
        const inserts = await file({ type: 'table', ref: ref(T) }, 'sql-insert'),
          whole = await file({ type: 'dump', schema: S, tables: [T], ddl: true, data: true, empty: false }, 'sql-insert')
        for (const script of [inserts, whole]) {
          ok(await h.run(script === whole ? `drop table ${S}.${T}` : `${click ? 'truncate table' : 'delete from'} ${S}.${T}`))
          const s = await h.run(script, { session: `x${script.length}` })
          assert.equal(s.statements.at(-1)!.error?.slice(0, 300), undefined)
          same(await seen(T), was, script === whole ? 'dumped' : 'inserted')
        }
        if (!click) {
          const u = await file({ type: 'table', ref: ref(T) }, 'sql-update')
          ok(await h.run(`update ${S}.${T} set ${a} = null, ${b} = null`))
          ok(await h.run(u))
          same(await seen(T), was, 'updated')
        }
        // Text that means something to a client, copied and written out.
        ok(await h.run(`${click ? 'truncate table' : 'delete from'} ${S}.${T}`))
        ok(await h.run(`${click ? 'truncate table' : 'delete from'} ${S}.${T2}`))
        await h.m['data.changes']({
          ds: h.ds,
          ref: ref(T),
          changes: TRICKS.map((v, i) => ({ type: 'insert', values: { [id!]: i, [a!]: v } }))
        })
        const texts = async (n: string) => {
            const out: unknown[] = []
            for (let i = 0; i < TRICKS.length; i++)
              out.push([await h.m['data.cell']({ ds: h.ds, ref: ref(n), column: a!, key: { [id!]: i } })])
            return out
          },
          tricks = TRICKS.map((v) => [v])
        same(await texts(T), tricks, 'tricks edited')
        const d = await h.wait(await h.m['copy.start']({ from: { ds: h.ds, ref: ref(T) }, to: { ds: h.ds, ref: ref(T2) }, create: false }))
        assert.equal(d.error, undefined)
        same(await texts(T2), tricks, 'tricks copied')
        if (!click) {
          const u = await file({ type: 'table', ref: ref(T) }, 'sql-update')
          ok(await h.run(`update ${S}.${T} set ${a} = null`))
          ok(await h.run(u))
          same(await texts(T), tricks, 'tricks updated')
        }
        const plain = await file({ type: 'table', ref: ref(T) }, 'sql-insert')
        ok(await h.run(`${click ? 'truncate table' : 'delete from'} ${S}.${T}`))
        const p = await h.run(plain, { session: 'tricks' })
        assert.equal(p.statements.find((x) => x.error)?.error?.slice(0, 300), undefined)
        same(await texts(T), tricks, 'tricks written out')
      } finally {
        for (const x of gone) await h.run(x)
        await h.service.stop()
        if (name === 'SQLite') rmSync(dir, { recursive: true, force: true })
      }
    })
})
