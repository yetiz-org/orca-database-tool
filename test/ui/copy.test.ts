import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import type { Page } from 'playwright-core'
import { PW, at, connect, ok } from '../db/env.ts'
import { open } from './harness.ts'

const SHOTS = process.env['ODBT_SHOTS']
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const shot = (p: Page, name: string) => (SHOTS ? p.screenshot({ path: `${SHOTS}/${name}.png` }) : undefined)
const MY = { kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } } as const,
  PG = { kind: 'postgres', ...at('postgres', 5432), user: 'postgres' } as const,
  MO = { kind: 'mongodb', ...at('mongo', 27017), user: 'root', database: 'uc_m', options: { authSource: 'admin' } } as const,
  CLEAN = ['uc_a', 'uc_b', 'uc_c', 'uc_d'].map((n) => `drop database if exists ${n}`).join('; ')

describe('order, DDL, SQL files and copies', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof open>>, p: Page, my: Awaited<ReturnType<typeof connect>>
  const node = (name: string) => p.locator('.node', { has: p.locator('.nm', { hasText: new RegExp(`^${name}$`) }) }).first(),
    names = () => p.locator('.node[aria-level="1"] .nm').allInnerTexts()
  const menu = async (n: string, ...path: string[]) => {
    await node(n).click({ button: 'right' })
    for (const x of path) await p.locator('.menu').last().getByRole('menuitem', { name: x, exact: true }).click()
  }
  const box = () => p.locator('.dlg'),
    press = (name: string) => box().getByRole('button', { name, exact: true }).click(),
    copied = () => p.evaluate(() => (window as any).clip as string)
  const parts = async () =>
    (await box().getByRole('group', { name: '一起複製' }).locator('label').allInnerTexts()).map((x) => x.replace(/\s+/g, ''))
  const file = async (text: string) => {
    await box()
      .locator('input[type=file]')
      .setInputFiles({ name: 'a.sql', mimeType: 'application/sql', buffer: Buffer.from(text) })
    await press('執行')
  }
  before(async () => {
    my = await connect(MY)
    ok(
      await my.run(
        `${CLEAN}; create database uc_a; create table uc_a.p(id int primary key, n varchar(20), key k(n)); insert into uc_a.p values (1, '王'), (2, 'b'); create table uc_a.kid(id int primary key, p int, constraint k1 foreign key (p) references uc_a.p(id)); create view uc_a.v as select id from uc_a.p`
      )
    )
    h = await open()
    await h.host.storage.set('dataSources', [
      { id: 'a', name: '甲', ...MY },
      { id: 'b', name: '乙', ...PG },
      { id: 'c', name: '丙', ...MY, readOnly: true },
      { id: 'd', name: '丁', ...MY, folder: '別處' },
      { id: 'e', name: '戊', ...MO, folder: '別處' }
    ])
    for (const id of ['a', 'b', 'c', 'd', 'e']) await h.host.secrets.set(`${id}.password`, PW)
    await h.reload()
    p = await h.page('workbench', { doc: { text: '' }, width: 1200 })
    await p.evaluate(() => {
      addEventListener('copy', () => ((window as any).clip = (document.activeElement as HTMLTextAreaElement).value), true)
    })
    await node('甲').waitFor()
  })
  after(async () => {
    await shot(p, 'copy-last')
    await h.close()
    await my.run(CLEAN)
    await my.service.stop()
  })

  test('connections are put in an order by hand, and stay so', async () => {
    assert.deepEqual(await names(), ['別處', '甲', '乙', '丙'])
    const box = (await node('甲').boundingBox())!
    await node('丙').hover()
    await p.mouse.down()
    await p.mouse.move(box.x + 60, box.y + 14, { steps: 4 })
    await p.mouse.move(box.x + 60, box.y + 5, { steps: 4 })
    assert.equal(await p.locator('.node[data-drop=before] .nm').innerText(), '甲')
    await shot(p, 'order')
    await p.mouse.up()
    await p.waitForFunction(() => document.querySelectorAll('.node[aria-level="1"] .nm')[1]?.textContent === '丙')
    assert.deepEqual(await names(), ['別處', '丙', '甲', '乙'])
    await node('甲').click()
    await p.keyboard.press('Alt+ArrowDown')
    await p.waitForFunction(() => document.querySelectorAll('.node[aria-level="1"] .nm')[2]?.textContent === '乙')
    await p.keyboard.press('Alt+ArrowDown')
    await p.waitForTimeout(200)
    assert.deepEqual(await names(), ['別處', '丙', '乙', '甲'])
    assert.deepEqual(
      ((await h.host.storage.get('dataSources')) as { id: string }[]).map((s) => s.id),
      ['c', 'b', 'a', 'd', 'e']
    )
  })
  test('two clicks close what is open, and open what is closed', async () => {
    const open_ = (n: string) => node(n).getAttribute('aria-expanded')
    await node('uc_a').waitFor()
    await node('甲').dblclick()
    await node('uc_a').waitFor({ state: 'detached' })
    assert.equal(await open_('甲'), 'false')
    await p.waitForTimeout(600)
    await node('甲').dblclick()
    await node('uc_a').waitFor()
    assert.equal(await open_('甲'), 'true')
    await node('uc_a').dblclick()
    await node('資料表').dblclick()
    await node('p').waitFor()
    await p.waitForTimeout(600)
    await node('資料表').dblclick()
    await node('p').waitFor({ state: 'detached' })
    await node('甲').dblclick()
    await node('uc_a').waitFor({ state: 'detached' })
    await node('甲').click()
    await node('資料表').waitFor()
  })
  test('the DDL of a table, or of all there is', async () => {
    await node('資料表').click()
    await node('p').click({ button: 'right' })
    await p.getByRole('menuitem', { name: '產生 SQL' }).hover()
    await p.getByRole('menuitem', { name: '複製 DDL' }).waitFor()
    await shot(p, 'submenu')
    await p.getByRole('menuitem', { name: '複製 DDL' }).click()
    await p.locator('.toast', { hasText: '已複製' }).waitFor()
    assert.match(await copied(), /^CREATE TABLE `uc_a`\.`p`[\s\S]*KEY `k`/)
    // The same by keys, and one step back.
    await node('p').click({ button: 'right' })
    const on = () => p.evaluate(() => document.activeElement!.textContent)
    while ((await on()) !== '產生 SQL') await p.keyboard.press('ArrowDown')
    await p.keyboard.press('ArrowRight')
    assert.equal(await on(), 'SELECT')
    await p.keyboard.press('ArrowLeft')
    assert.equal(await on(), '產生 SQL')
    assert.equal(await p.locator('.menu').count(), 1)
    await p.keyboard.press('Escape')
    assert.equal(await p.locator('.menu').count(), 0)
    await menu('p', '產生 SQL', '在主控台開啟 DDL')
    await p.locator('.cm-content:visible', { hasText: 'CREATE TABLE' }).waitFor()
    await menu('uc_a', '產生 DDL…')
    await box().locator('pre', { hasText: 'VIEW' }).waitFor()
    await shot(p, 'ddl')
    await press('複製')
    const all = await copied()
    assert.match(all, /CREATE TABLE `uc_a`\.`kid`[\s\S]*VIEW `uc_a`\.`v`/)
    assert.doesNotMatch(all, /INSERT INTO/)
    await press('關閉')
  })
  test('a menu within a menu fits a narrow sidebar', async () => {
    const q = await h.page('panel', { width: 300, height: 600 })
    await q.locator('.node', { hasText: '甲' }).click()
    // Beside its entry and over nothing, wherever that menu was opened and the pointer came in.
    const beside = async (name: string, entry: string, width: number, x: number) => {
      await q.setViewportSize({ width, height: 600 })
      await q
        .locator('.node', { hasText: name })
        .first()
        .click({ button: 'right', position: { x, y: 8 } })
      const on = q.locator('.menu').first().getByRole('menuitem', { name: entry, exact: true })
      for (const part of [0.05, 0.5, 0.97]) {
        const e = (await on.boundingBox())!,
          px = e.x + e.width * part
        await q.mouse.move(px, e.y + e.height / 2)
        await q.locator('.menu .menu').waitFor()
        const main = (await q.locator('.menu').first().boundingBox())!,
          its = (await q.locator('.menu .menu').boundingBox())!,
          about = JSON.stringify({ entry, width, x, part, main, its })
        assert.ok(main.x >= 0 && main.x + main.width <= width && its.x >= 0 && its.x + its.width <= width && its.y >= 0, about)
        assert.ok(its.y + its.height <= 600, about)
        assert.ok(its.x >= main.x + main.width - 6 || its.x + its.width <= main.x + 6, about)
        assert.ok(px < its.x || px >= its.x + its.width, about)
        assert.ok(its.y < e.y + e.height && its.y + its.height > e.y, about)
        // Nothing sticks out of it.
        assert.ok(await q.locator('.menu .menu').evaluate((m) => m.scrollWidth <= m.clientWidth), about)
        if (part === 0.5) await shot(q, `submenu-${width}-${x}-${entry}`)
        await q.keyboard.press('Escape')
        await q.locator('.menu .menu').waitFor({ state: 'detached' })
        await q.mouse.move(e.x + 5, 2)
      }
      await q.keyboard.press('Escape')
      await q.locator('.menu').waitFor({ state: 'detached' })
    }
    const all = (await h.host.storage.get('dataSources')) as { id: string; folder?: string }[]
    for (const folder of ['', '正式環境資料庫', 'Production 正式環境', 'Production-Reporting-Cluster-Asia-Pacific']) {
      if (folder)
        await h.host.storage.set(
          'dataSources',
          all.map((s) => (s.folder ? { ...s, folder } : s))
        )
      await h.reload()
      await q.reload()
      await q.locator('.node', { hasText: '甲' }).waitFor()
      for (const [width, x] of [
        [240, 60],
        [280, 150],
        [300, 280],
        [340, 60],
        [440, 420],
        [900, 60]
      ] as const)
        await beside('甲', '群組', width, x)
    }
    await h.host.storage.set('dataSources', all)
    await h.reload()
    await q.reload()
    await q.locator('.node', { hasText: '甲' }).click()
    await q.locator('.node .nm', { hasText: 'uc_a' }).waitFor()
    for (const width of [280, 300, 340]) await beside('uc_a', '匯出與匯入', width, 60)
    // Without room below it the menu moves, and an entry comes under the mouse: that is not pointing at it.
    let met = 0
    for (let height = 600; height > 200 && met < 2; height -= 12) {
      await q.setViewportSize({ width: 300, height })
      await q.locator('.node .nm', { hasText: 'uc_a' }).click({ button: 'right' })
      await q.locator('.menu').first().waitFor()
      await q.waitForTimeout(150)
      const under = q.locator('.menu > button:hover[aria-haspopup]')
      assert.equal(await q.locator('.menu .menu').count(), 0, `height ${height}`)
      if (await under.count()) {
        met++
        const e = (await under.boundingBox())!
        await q.mouse.move(e.x + 9, e.y + e.height / 2)
        await q.locator('.menu .menu').waitFor()
      }
      await q.keyboard.press('Escape')
      await q.keyboard.press('Escape')
      await q.locator('.menu').waitFor({ state: 'detached' })
    }
    assert.equal(met, 2)
    await q.setViewportSize({ width: 300, height: 600 })
    await q.locator('.node .nm', { hasText: 'uc_a' }).click({ button: 'right' })
    await q.locator('.menu button', { hasText: '匯出與匯入' }).click()
    await q.getByRole('menuitem', { name: '執行 SQL 檔…' }).waitFor()
    const b = (await q.locator('.menu').last().boundingBox())!
    assert.ok(b.x >= 0 && b.x + b.width <= 300, JSON.stringify(b))
    const on = (await q.locator('.menu button.on').boundingBox())!
    assert.ok(b.x >= on.x + on.width - 1 || b.x + b.width <= on.x + 1, 'not over the entry that opened it')
    await shot(q, 'submenu-narrow')
    await q.getByRole('menuitem', { name: '執行 SQL 檔…' }).click()
    await q.locator('.dlg').waitFor()
    assert.equal(await q.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await q.close()
  })
  test('an SQL file runs, and says where it stopped', async () => {
    await menu('uc_a', '匯出與匯入', '執行 SQL 檔…')
    await file('create table made(id int);\ninsert into made values (1), (2);\n\nselect nothing;\ninsert into made values (3);\n')
    await box().locator('.bad-t', { hasText: '第 4 行：' }).waitFor()
    await shot(p, 'file')
    await box().getByLabel('遇到錯誤仍繼續').check()
    await file('create table made(id int);\ninsert into made values (4);\n')
    await box().getByText('已執行 1 個敘述。').waitFor()
    await box().locator('pre', { hasText: 'already exists' }).waitFor()
    await press('關閉')
    await node('made').waitFor()
    assert.deepEqual(await my.rows('select id from uc_a.made order by 1'), [[1], [2], [4]])
    await my.run('drop table uc_a.made')
  })
  test('a schema goes to another connection', async () => {
    const pg = await connect(PG),
      gone = 'drop schema if exists uc_a cascade; drop schema if exists uc_z cascade'
    ok(await pg.run(gone))
    await menu('uc_a', '匯出與匯入', '複製到其他連線…')
    const to = box().locator('select').first()
    await to.locator('option', { hasText: '丁' }).waitFor({ state: 'attached' })
    assert.deepEqual(await to.locator('option').allInnerTexts(), ['…', '乙', '甲', '丁', '戊'], 'not to one that is read-only')
    await to.selectOption({ label: '丁' })
    assert.deepEqual(await parts(), ['索引', '外鍵', '檢查條件', '觸發程序', '檢視表', '函式與程序'])
    await box().getByLabel('新名稱').fill('uc_b')
    await shot(p, 'copy')
    await press('複製')
    await p.locator('.toast', { hasText: '到 丁' }).waitFor()
    assert.deepEqual(await my.rows('select id, n from uc_b.p order by 1'), [
      [1, '王'],
      [2, 'b']
    ])
    assert.deepEqual(await my.rows('select id from uc_b.v order by 1'), [[1], [2]])
    assert.match(JSON.stringify(await my.rows('show create table uc_b.kid')), /REFERENCES `p`/)
    // Chosen tables, into one that is there: refused as a whole when one is there too.
    await menu('uc_a', '匯出與匯入', '複製到其他連線…')
    await to.selectOption({ label: '丁' })
    await box().getByLabel('建立新的資料庫').uncheck()
    await box().getByLabel('Schema').selectOption('uc_b')
    await press('複製')
    await box().locator('.bad-t', { hasText: 'uc_b 裡已經有這些資料表：kid, p。沒有複製任何東西。' }).waitFor()
    // Another kind of database gets the tables.
    await to.selectOption({ label: '乙' })
    assert.deepEqual(await parts(), ['索引', '外鍵'])
    await box().getByLabel('建立新的 schema').check()
    await box().getByLabel('新名稱').fill('uc_a')
    await box().getByLabel('全部 2 張').waitFor()
    await box().getByRole('group').first().getByLabel('p', { exact: true }).check()
    await box().getByLabel('包含資料').uncheck()
    await press('複製')
    await box().getByText('已複製 1 張資料表到 乙。').waitFor()
    await box().getByText('沒有複製：v').waitFor()
    await press('關閉')
    await menu('uc_a', '匯出與匯入', '複製到其他連線…')
    await to.selectOption({ label: '乙' })
    await box().getByLabel('新名稱').fill('uc_z')
    await press('複製')
    await box().getByText('沒有複製：v').waitFor()
    await press('關閉')
    try {
      assert.deepEqual(
        await pg.rows('select (select count(*) from uc_a.p), (select count(*) from uc_z.p), (select count(*) from uc_z.kid)'),
        [[0, 2, 0]]
      )
    } finally {
      await pg.run(gone)
      await pg.service.stop()
    }
  })
  test('a table goes to another kind of database, with the columns and types chosen for it', async () => {
    const pg = await connect(PG),
      to = () => box().locator('select').first(),
      cell = (c: string, what: string) => box().getByLabel(`${c} → ${what}`)
    try {
      ok(await pg.run('drop schema if exists uc_t cascade; create schema uc_t'))
      ok(
        await my.run(
          "create table uc_a.wide(id int auto_increment primary key, p int, name varchar(30), flag tinyint(1), memo text, key named(name), key fits(flag, memo(5)), constraint k9 foreign key (p) references uc_a.p(id)); insert into uc_a.wide(p, name, flag, memo) values (1, '甲', 1, 'x'), (2, 'b', 0, null)"
        )
      )
      await node('uc_a').click()
      await p.keyboard.press('F5')
      await node('wide').waitFor()
      await menu('wide', '匯出與匯入', '複製到其他資料庫…')
      await to().selectOption({ label: '乙' })
      await box().getByLabel('Schema').selectOption('uc_t')
      await cell('flag', '型別').waitFor()
      assert.deepEqual(await parts(), ['索引2', '外鍵1'])
      // The nearest types are filled in, and each can be changed.
      assert.deepEqual(await Promise.all(['id', 'name', 'flag', 'memo'].map((c) => cell(c, '型別').inputValue())), [
        'integer',
        'varchar(30)',
        'smallint',
        'text'
      ])
      await cell('flag', '型別').fill('boolean')
      await cell('name', '目標欄位').fill('id')
      await box().getByText('有兩個欄位寫入同一處').waitFor()
      assert.ok(await box().getByRole('button', { name: '複製', exact: true }).isDisabled())
      await cell('name', '目標欄位').fill('title')
      await box().locator('tr', { hasText: 'memo' }).getByRole('checkbox').uncheck()
      await box().getByText('4 / 5 個欄位').waitFor()
      await shot(p, 'copy-map')
      await press('複製')
      // The key refers to a table that is not there.
      await box().getByText('已複製 2 列到 乙。').waitFor()
      await box().getByText('沒有複製：wide.fits').waitFor()
      assert.match(await box().locator('pre').innerText(), /FOREIGN KEY[\s\S]*uc_t\.p/)
      await shot(p, 'copy-outcome')
      await press('關閉')
      assert.deepEqual(await pg.rows('select * from uc_t.wide order by 1'), [
        [1, 1, '甲', true],
        [2, 2, 'b', false]
      ])
      const q = await h.page('panel', { width: 320, height: 700 })
      for (const n of ['甲', 'uc_a', '資料表'])
        await q.locator('.node', { has: q.locator('.nm', { hasText: new RegExp(`^${n}$`) }) }).click()
      await q.locator('.node .nm', { hasText: /^wide$/ }).click({ button: 'right' })
      for (const n of ['匯出與匯入', '複製到其他資料庫…']) await q.locator('.menu').last().getByRole('menuitem', { name: n }).click()
      await q.locator('.dlg select').first().selectOption({ label: '乙' })
      await q.getByLabel('Schema').selectOption('uc_t')
      await q.getByLabel('memo → 型別').scrollIntoViewIfNeeded()
      await shot(q, 'copy-narrow')
      assert.equal(await q.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      await q.close()
      // Next to itself: triggers and views are there already.
      await menu('p', '匯出與匯入', '複製到其他資料庫…')
      await to().selectOption({ label: '甲' })
      await box().getByLabel('Schema').selectOption('uc_b')
      await box().getByRole('checkbox', { name: '檢視表' }).waitFor()
      await box().getByLabel('Schema').selectOption('uc_a')
      await box().getByRole('checkbox', { name: '檢視表' }).waitFor({ state: 'detached' })
      await box().getByLabel('資料表名稱').fill('p2')
      await press('複製')
      await p.locator('.toast', { hasText: '已複製 2 列到 甲' }).waitFor()
      ok(await my.run('drop table uc_a.p2'))
      // Into the one that is there now: the columns are matched, and the rest is chosen.
      await menu('wide', '匯出與匯入', '複製到其他資料庫…')
      await to().selectOption({ label: '乙' })
      await box().getByLabel('Schema').selectOption('uc_t')
      await box().getByLabel('建立新資料表').uncheck()
      await cell('name', '目標欄位').waitFor()
      assert.deepEqual(await Promise.all(['id', 'name', 'memo'].map((c) => cell(c, '目標欄位').inputValue())), ['id', '', ''])
      ok(await pg.run('delete from uc_t.wide'))
      await cell('name', '目標欄位').selectOption('title')
      await press('複製')
      await p.locator('.toast', { hasText: '已複製 2 列到 乙' }).waitFor()
      assert.deepEqual(await pg.rows('select count(*), min(title) from uc_t.wide'), [[2, 'b']])
      // One table of a schema that goes as a whole.
      ok(await pg.run('drop schema uc_t cascade'))
      await menu('uc_a', '匯出與匯入', '複製到其他連線…')
      await to().selectOption({ label: '乙' })
      await box().getByLabel('新名稱').fill('uc_t')
      await box().getByLabel('調整資料表的欄位').selectOption('wide')
      await box().last().getByLabel('flag → 型別').fill('boolean')
      await box().last().getByRole('button', { name: '確定' }).click()
      await box().getByText('已調整：wide').waitFor()
      await box().getByRole('checkbox', { name: '索引' }).uncheck()
      await shot(p, 'copy-schema')
      await press('複製')
      await box().getByText('已複製 3 張資料表到 乙。').waitFor()
      await press('關閉')
      assert.deepEqual(await pg.rows('select flag from uc_t.wide order by id'), [[true], [false]])
      assert.deepEqual(
        await pg.rows("select conname from pg_constraint where contype = 'f' and connamespace = 'uc_t'::regnamespace order by 1"),
        [['k1'], ['k9']]
      )
      assert.deepEqual(await pg.rows("select count(*) from pg_indexes where schemaname = 'uc_t' and indexname not like '%pkey'"), [[0]])
    } finally {
      await pg.run('drop schema if exists uc_t cascade')
      await pg.service.stop()
      await my.run('drop table if exists uc_a.wide')
    }
  })
  test('a table goes into a collection, new or not, with all its columns', async () => {
    const mo = await connect(MO as Parameters<typeof connect>[0])
    try {
      ok(await mo.run('db.other.insertOne({ a: 1 })', { schema: 'uc_m' }))
      for (const n of [2, 4]) {
        await menu('p', '匯出與匯入', '複製到其他資料庫…')
        await box().locator('select').first().selectOption({ label: '戊' })
        await box().getByLabel('Schema').selectOption('uc_m')
        await box().getByRole('button', { name: '複製', exact: true }).click()
        await p.locator('.toast', { hasText: '已複製 2 列到 戊' }).waitFor()
        await p.locator('.toast', { hasText: '已複製 2 列到 戊' }).waitFor({ state: 'detached' })
        assert.equal((await mo.rows('db.p.find({})', 'uc_m')).length, n)
      }
    } finally {
      await mo.run('db.dropDatabase()', { schema: 'uc_m' }).catch(() => {})
      await mo.service.stop()
    }
  })
  test('a new database; an open transaction is not lost without a word', async () => {
    await menu('甲', '新增資料庫…')
    await box().locator('input').fill('uc_c')
    await press('下一步')
    await press('執行')
    await node('uc_c').waitFor()
    await menu('uc_a', '新增主控台')
    await p.getByRole('button', { name: '自動提交' }).last().click()
    await p.locator('.menu button', { hasText: '手動提交' }).click()
    await p.locator('.cm-content:visible').click()
    await p.keyboard.insertText("update p set n = 'x' where id = 1")
    await p.keyboard.press('Control+Enter')
    await press('執行')
    await p.getByRole('button', { name: '提交', exact: true }).waitFor()
    await node('甲').click()
    await p.locator('.btn[title=中斷連線]').click()
    await box().getByText('還有未提交的交易').waitFor()
    await press('取消')
    await p.locator('.btn[title=中斷連線]').click()
    await press('中斷並復原')
    await p.locator('.btn[title=連線]').waitFor()
    assert.deepEqual(await my.rows('select n from uc_a.p where id = 1'), [['王']])
  })
  test('nothing was logged as an error', () => {
    assert.deepEqual(h.problems, [])
    assert.deepEqual(h.logs, [])
  })
})
