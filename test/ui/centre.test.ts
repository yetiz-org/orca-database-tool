import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { Page } from 'playwright-core'
import { PW, at, connect, ok } from '../db/env.ts'
import { open } from './harness.ts'

const SHOTS = process.env['ODBT_SHOTS']
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const shot = (p: Page, name: string) => (SHOTS ? p.screenshot({ path: `${SHOTS}/${name}.png` }) : undefined)
const MY = { kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } } as const

const dir = mkdtempSync(join(tmpdir(), 'odbt-ui-'))

describe('the main area, what is kept, submitting and formats', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof open>>, side: Page, p: Page, my: Awaited<ReturnType<typeof connect>>
  const node = (q: Page, name: string) => q.locator('.node', { has: q.locator('.nm', { hasText: new RegExp(`^${name}$`) }) }).first(),
    cell = (r: number, c: number) => p.locator('.col[role=tabpanel]:visible .grid .r').nth(r).locator('.c').nth(c),
    copied = () => p.evaluate(() => (window as any).clip as string),
    names = async () => (await my.rows('select n from uc_m.t order by id')).map((r) => r[0])
  const spy = (q: Page) =>
    q.evaluate(() => {
      addEventListener('copy', () => ((window as any).clip = (document.activeElement as HTMLTextAreaElement).value), true)
    })
  /** Orca closes the page of a tab that goes out of sight, and loads it again from the file. */
  const away = async () => {
    await p.waitForTimeout(400)
    const text = await p.evaluate(() => (window as any).docText as string)
    await p.close()
    p = await h.page('workbench', { doc: { text } })
    await spy(p)
  }
  before(async () => {
    my = await connect(MY)
    ok(
      await my.run(
        "drop database if exists uc_m; create database uc_m; create table uc_m.t(id int primary key auto_increment, n varchar(20) not null, len int as (length(n))); insert into uc_m.t(n) values ('a'), ('b'), ('c')"
      )
    )
    h = await open({ w2: dir })
    await h.host.storage.set('dataSources', [{ id: 'a', name: '甲', ...MY }])
    await h.host.secrets.set('a.password', PW)
    await h.reload()
    side = await h.page('panel', { width: 320, height: 700 })
    await h.show(side, 'w1')
    await node(side, '甲').click()
    await node(side, 'uc_m').click()
    await node(side, '資料表').click()
  })
  after(async () => {
    await h.close()
    rmSync(dir, { recursive: true })
    await my.run('drop database if exists uc_m')
    await my.service.stop()
  })

  test('a table opened in the sidebar is shown in the main area, with the tree put away', async () => {
    await node(side, 't').dblclick()
    await side.getByText('「t」會在那裡開啟').waitFor()
    await shot(side, 'centre-away')
    p = await h.page('workbench', { doc: { text: '' } })
    await spy(p)
    await cell(0, 1).filter({ hasText: 'a' }).waitFor()
    await side.getByText('「t」會在那裡開啟').waitFor({ state: 'detached' })
    assert.equal(await side.locator('.tab').count(), 0)
    assert.equal(await p.locator('.side').isVisible(), false)
    await shot(p, 'centre')
    // The next one goes straight there; the same one is only brought to the front.
    await node(side, 'uc_m').click({ button: 'right' })
    await side.locator('.menu').getByRole('menuitem', { name: '新增主控台' }).click()
    await p.locator('.tab.on', { hasText: '甲' }).waitFor()
    await node(side, 't').dblclick()
    await p.locator('.tab.on', { hasText: /^t$/ }).waitFor()
    assert.equal(await p.locator('.tab').count(), 2)
    await p.locator('.btn[title=顯示總管]').click()
    await node(p, '甲').waitFor()
    await p.locator('.btn[title=隱藏總管]').click()
    assert.equal(await p.locator('.side').isVisible(), false)
  })
  test('several edits wait, stay when the page is closed, and go together', async () => {
    for (const [r, v] of ['x', 'y', 'z'].entries()) {
      await cell(r, 1).dblclick()
      await p.locator('.ed').fill(v)
      await p.keyboard.press(r === 2 ? 'Tab' : 'Enter')
    }
    assert.deepEqual(await names(), ['a', 'b', 'c'])
    await away()
    await p.getByRole('button', { name: /送出 3 個變更/ }).waitFor()
    assert.deepEqual([await cell(0, 1).innerText(), await cell(2, 1).innerText()], ['x', 'z'])
    // Ctrl+Enter while typing takes that cell too, sends all, and opens no other cell.
    await cell(1, 1).dblclick()
    await p.locator('.ed').fill('yy')
    await p.keyboard.press('Control+Enter')
    await p.locator('.toast', { hasText: '已送出 3 個變更' }).waitFor()
    await p.locator('.c.chg').first().waitFor({ state: 'detached' })
    assert.equal(await p.locator('.ed').count(), 0)
    assert.deepEqual(await Promise.all([0, 1, 2].map((r) => cell(r, 1).innerText())), ['x', 'yy', 'z'])
    assert.deepEqual(await names(), ['x', 'yy', 'z'])
    await cell(0, 1).click()
    await p.keyboard.press('Control+Enter')
    await p.waitForTimeout(200)
    assert.equal(await p.locator('.ed').count(), 0, 'nor with nothing to send')
    await away()
    await cell(0, 1).filter({ hasText: 'x' }).waitFor()
    assert.equal(await p.getByRole('button', { name: /送出/ }).count(), 0)
  })
  test('one that fails takes the others back', async () => {
    await cell(0, 1).dblclick()
    await p.locator('.ed').fill('good')
    await p.keyboard.press('Enter')
    await p.keyboard.press('Delete')
    await p.keyboard.press('Control+Enter')
    await p.locator('.toast.error').waitFor()
    assert.deepEqual(await names(), ['x', 'yy', 'z'])
    assert.equal(await p.locator('.c.chg').count(), 2)
    await p.locator('.toast.error').click()
    for (let i = 0; i < 2; i++) await p.getByRole('button', { name: '復原' }).click()
    assert.equal(await p.locator('.c.chg').count(), 0)
  })
  test('the format chosen is what copying gives', async () => {
    const pick = async (name: string) => {
      await p.locator('.btn[title=複製與匯出的格式]:visible').click()
      await shot(p, 'formats')
      await p.locator('.menu').getByRole('menuitem', { name, exact: true }).click()
    }
    const rows = async () => {
      await cell(0, 0).click()
      await cell(1, 1).click({ modifiers: ['Shift'] })
      await p.keyboard.press('Control+c')
      return copied()
    }
    assert.equal(await rows(), '1\tx\n2\tyy\n')
    await pick('INSERT，每列一句')
    // The computed column takes no values.
    assert.equal(
      await rows(),
      "INSERT INTO `uc_m`.`t` (`id`, `n`) VALUES (1, 'x');\nINSERT INTO `uc_m`.`t` (`id`, `n`) VALUES (2, 'yy');\n"
    )
    await p.locator('.btn[title=複製與匯出的格式]:visible').click()
    await p.locator('.menu').getByRole('menuitem', { name: '格式設定…' }).click()
    await p.getByLabel('略過自動編號的欄位').check()
    await p.locator('.dlg select').selectOption('|')
    await shot(p, 'format-options')
    await p.locator('.dlg').getByRole('button', { name: '儲存' }).click()
    assert.equal(await rows(), "INSERT INTO `uc_m`.`t` (`n`) VALUES ('x');\nINSERT INTO `uc_m`.`t` (`n`) VALUES ('yy');\n")
    await cell(0, 1).click()
    await p.keyboard.press('Control+c')
    assert.equal(await copied(), 'x', 'a single cell is its value')
    await away()
    await cell(0, 1).waitFor()
    await pick('CSV')
    assert.equal(await rows(), 'id|n\n1|x\n2|yy\n')
    await pick('WHERE 條件')
    assert.equal(await rows(), "(id IN (1, 2)) AND (n IN ('x', 'yy'))")
    await cell(0, 0).click({ button: 'right' })
    await p.locator('.menu').getByRole('menuitem', { name: '複製為' }).click()
    await p.locator('.menu').last().getByRole('menuitem', { name: 'JSON', exact: true }).click()
    assert.equal(await copied(), '[\n  {"id":1,"n":"x"},\n  {"id":2,"n":"yy"}\n]\n')
    // The selection as a file.
    await cell(0, 0).click()
    await cell(1, 1).click({ modifiers: ['Shift'] })
    await p.locator('.btn[title=複製與匯出的格式]:visible').click()
    await p.locator('.menu').getByRole('menuitem', { name: '匯出選取的列…' }).click()
    await p.locator('.dlg select').first().selectOption('sql-update')
    await p.locator('.dlg').getByRole('button', { name: '匯出' }).click()
    await p.locator('.dlg').getByRole('button', { name: '另存新檔…' }).click()
    await p.locator('.dlg').waitFor({ state: 'detached' })
    assert.deepEqual(await p.evaluate(() => (window as any).saved.map((x: any) => [x.name, x.text])), [
      ['t.sql', "SET NAMES utf8mb4;\nUPDATE `uc_m`.`t` SET `n` = 'x' WHERE `id` = 1;\nUPDATE `uc_m`.`t` SET `n` = 'yy' WHERE `id` = 2;\n"]
    ])
  })
  test('the results of a console are there again, also of one that was running', async () => {
    await p.locator('.tab', { hasText: '甲' }).click()
    await p.locator('.cm-content:visible').click()
    await p.keyboard.insertText('select 41 + 1 as answer; select sleep(2), 7 as late;')
    await p.keyboard.press('Control+Shift+Enter')
    await p.waitForTimeout(900)
    await away()
    await p.locator('.grid .c:visible', { hasText: '7' }).waitFor()
    await away()
    await p.locator('.grid .c:visible', { hasText: '7' }).waitFor()
    await shot(p, 'centre-console')
    assert.equal(await p.locator('.btn[title=複製與匯出的格式]:visible').count(), 1)
  })
  test('the own file is written by the plugin: Orca sees a change only while there are edits to submit', async () => {
    const at = join(dir, '.orca/database-tool/workbench.orcadb'),
      file = () => readFileSync(at, 'utf8'),
      tabs = () => JSON.parse(file()).tabs.map((x: any) => x.title),
      buffer = () => p.evaluate(() => (window as any).docText as string),
      until = async (f: () => boolean | Promise<boolean>) => {
        for (let i = 0; !(await f()); i++) {
          assert.ok(i < 60, `never: ${f}`)
          await side.waitForTimeout(50)
        }
      }
    await p.close()
    await h.show(side, 'w2')
    await node(side, 't').dblclick()
    await until(() => existsSync(at))
    const made = file()
    p = await h.page('workbench', { doc: { text: made } })
    await cell(0, 1).waitFor()
    await until(() => tabs().length === 1)
    assert.equal(await buffer(), made)
    // Orca reads it again; that changes nothing here.
    await p.evaluate((x) => (window as any).outside(x), file())
    const clean = file()
    await cell(0, 1).dblclick()
    await p.keyboard.press('Control+a')
    await p.keyboard.type('zz')
    await p.keyboard.press('Enter')
    await until(async () => JSON.parse(await buffer()).unsent === true)
    assert.equal(file(), clean)
    await p.keyboard.press('Control+Enter')
    await until(async () => (await buffer()) === clean)
    assert.equal((await names())[0], 'zz')
    await p.locator('.tab', { hasText: 't' }).locator('.x, .btn').first().click()
    await until(() => tabs().length === 0)
    assert.equal(await buffer(), clean)
    // Changed by someone else, it is shown.
    await p.evaluate((x) => (window as any).outside(x), clean.replace('"title": "t"', '"title": "other"'))
    await p.locator('.tab', { hasText: 'other' }).waitFor()
    // Consoles are numbered where they are, not where they come from.
    for (const n of [1, 2]) {
      await side.locator('.btn[title*=主控台]').first().click()
      await p.locator('.tab', { hasText: `甲 ${n}` }).waitFor()
    }
  })
  test('nothing was logged as an error', () => {
    assert.deepEqual(
      h.problems.filter((x) => !/Target.*closed/.test(x)),
      []
    )
    assert.deepEqual(h.logs, [])
  })
})
