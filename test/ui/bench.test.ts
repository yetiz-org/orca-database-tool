// A table in the main area: its menu, its toolbar, stopping it, and what the sidebar opens there.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import net from 'node:net'
import { after, before, describe, test } from 'node:test'
import type { Page } from 'playwright-core'
import { PW, at, connect, ok } from '../db/env.ts'
import { open } from './harness.ts'

const SHOTS = process.env['ODBT_SHOTS']
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const shot = (p: Page, name: string) => (SHOTS ? p.screenshot({ path: `${SHOTS}/${name}.png` }) : undefined)
const MY = { kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } } as const

describe('a table in the main area', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof open>>,
    side: Page,
    p: Page,
    my: Awaited<ReturnType<typeof connect>>,
    mute: net.Server
  const held = new Set<net.Socket>()
  const node = (q: Page, name: string) => q.locator('.node', { has: q.locator('.nm', { hasText: new RegExp(`^${name}$`) }) }).first(),
    tab = (name: string) => p.locator('.tabs:not(.conns) .tab', { hasText: new RegExp(`^${name}$`) }),
    pane = () => p.locator('[role=tabpanel]:visible'),
    cell = (r: number, c: number) => pane().locator('.grid .r').nth(r).locator('.c').nth(c),
    tool = (name: string | RegExp) => pane().locator('.bar').getByRole('button', { name }),
    item = (q: Page, name: string) => q.locator('.menu').last().getByRole('menuitem', { name, exact: true }),
    dlg = (q: Page) => q.locator('.dlg').last(),
    labels = async (q: Page) => {
      const l = await q.locator('.menu > button').evaluateAll((b) => b.map((x) => `${x.textContent}${(x as HTMLButtonElement).disabled ? ' off' : ''}`))
      await q.keyboard.press('Escape')
      return l
    },
    menuOf = async (name: string, entry: string) => {
      await tab(name).click({ button: 'right' })
      await item(p, entry).click()
    },
    until = async (what: string, f: () => Promise<boolean>) => {
      for (let i = 0; i < 100; i++) {
        if (await f()) return
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.fail(what)
    },
    tables = async () => (await my.rows("select table_name from information_schema.tables where table_schema = 'uc_bench' order by 1")).flat()
  before(async () => {
    // Takes a connection and never says a word.
    mute = net.createServer((s) => {
      held.add(s)
      s.on('error', () => {})
    })
    await new Promise<void>((r) => mute.listen(0, '127.0.0.1', r))
    mute.unref()
    my = await connect(MY)
    ok(
      await my.run(
        `drop database if exists uc_bench; create database uc_bench;
         create table uc_bench.big(id int primary key auto_increment, n varchar(20) not null);
         insert into uc_bench.big(n) with recursive s(i) as (select 1 union all select i + 1 from s where i < 1000) select concat('row ', i) from s;
         insert into uc_bench.big(n) select n from uc_bench.big limit 200;
         create table uc_bench.small(id int primary key, n varchar(20)); insert into uc_bench.small values (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd');
         create table uc_bench.wide(id int primary key, a text, b text, c text);
         insert into uc_bench.wide select id, repeat('x', 1900), repeat('y', 1900), repeat('z', 1900) from uc_bench.big where id <= 400;
         create view uc_bench.seen as select * from uc_bench.small`
      )
    )
    h = await open()
    await h.host.storage.set('dataSources', [
      { id: 'id-a', name: '甲', folder: '組', ...MY },
      { id: 'id-b', name: '乙', folder: '組', ...MY, session: { shared: true } },
      { id: 'id-c', name: '啞', kind: 'mysql', host: '127.0.0.1', port: (mute.address() as net.AddressInfo).port, user: 'root' }
    ])
    for (const id of ['id-a', 'id-b', 'id-c']) await h.host.secrets.set(`${id}.password`, PW)
    await h.reload()
    side = await h.page('panel', { width: 320, height: 900 })
    await h.show(side, 'w1')
    await node(side, '組').click()
    await node(side, '甲').click()
    await node(side, 'uc_bench').click()
    await node(side, '資料表').click()
    await node(side, 'small').dblclick()
    await side.getByText('「small」會在那裡開啟').waitFor()
    p = await h.page('workbench', { doc: { text: '' } })
    await cell(0, 1).filter({ hasText: 'a' }).waitFor()
  })
  after(async () => {
    for (const s of held) s.destroy()
    mute.close()
    await h.close()
    await my.run('drop database if exists uc_bench')
    await my.service.stop()
  })

  test('its tab has the menu it has in the sidebar', async () => {
    await tab('small').click({ button: 'right' })
    await shot(p, 'table-menu')
    const mine = await labels(p)
    await node(side, 'small').click({ button: 'right' })
    const there = await labels(side)
    assert.deepEqual(mine.slice(0, 3), ['關閉', '關閉其他', '全部關閉'])
    assert.deepEqual(mine.slice(3), there)
    assert.ok(there.length > 8)
    // Structure of the same table, which is a tab with the same menu.
    await menuOf('small', '結構與 DDL')
    await until('two tabs', async () => (await tab('small').count()) === 2)
    await tab('small').last().click({ button: 'right' })
    assert.deepEqual((await labels(p)).slice(3), there)
    await tab('small').last().getByRole('button', { name: '關閉' }).click()
    await until('one tab', async () => (await tab('small').count()) === 1)
  })
  test('what is done there shows on the tab', async () => {
    ok(await my.run("update uc_bench.small set n = 'news' where id = 1"))
    await menuOf('small', '重新整理')
    await cell(0, 1).filter({ hasText: 'news' }).waitFor()
    await menuOf('small', '重新命名…')
    await dlg(p).locator('input').fill('tiny')
    await dlg(p).getByRole('button', { name: '下一步' }).click()
    await dlg(p).getByRole('button', { name: '執行' }).click()
    await tab('tiny').waitFor()
    await cell(0, 1).filter({ hasText: 'news' }).waitFor()
    assert.equal(await pane().locator('.note.bad-t').count(), 0)
    // Also by the form, and with an edit that was not sent, which is asked about.
    await cell(1, 1).dblclick()
    await p.locator('.ed').fill('typed')
    await p.keyboard.press('Enter')
    await menuOf('tiny', '修改資料表…')
    await dlg(p).locator('.form .in').first().fill('small2')
    await dlg(p).getByRole('button', { name: '檢視 SQL' }).click()
    await dlg(p).getByRole('button', { name: '執行' }).click()
    await tab('small2').waitFor()
    await p.getByText('捨棄未送出的變更？').waitFor()
    await dlg(p).getByRole('button', { name: '取消' }).click()
    await cell(1, 1).filter({ hasText: 'typed' }).waitFor()
    await menuOf('small2', '重新整理')
    await dlg(p).getByRole('button', { name: '捨棄' }).click()
    await cell(1, 1).filter({ hasText: /^b$/ }).waitFor()
    await menuOf('small2', '清空資料…')
    await dlg(p).getByRole('button', { name: '執行' }).click()
    await until('no rows', async () => (await pane().locator('.grid .r').count()) === 0)
    assert.deepEqual(await tables(), ['big', 'seen', 'small2', 'wide'])
    await menuOf('small2', '刪除…')
    await dlg(p).getByRole('button', { name: '執行' }).click()
    await tab('small2').waitFor({ state: 'detached' })
    assert.deepEqual(await tables(), ['big', 'seen', 'wide'])
  })
  test('it reads 1000 rows at a time, and its tools are in one row, each with its name', async () => {
    await node(side, 'big').dblclick()
    await pane().locator('.status', { hasText: '1–1,000+' }).waitFor()
    assert.equal(await tool('更多').count(), 0)
    for (const name of ['匯出…', '匯入檔案…', '計算總列數', '在主控台開啟這個查詢', '複製查詢', '自動重新整理…', '每頁列數：1000…', '停止查詢'])
      assert.equal(await tool(name).getAttribute('title'), name)
    await shot(p, 'tools')
    await tool('計算總列數').click()
    await pane().locator('.status', { hasText: '/ 1,200' }).waitFor()
    await pane().getByRole('button', { name: '下一頁' }).click()
    await pane().locator('.status', { hasText: '1,001–1,200' }).waitFor()
    await pane().getByRole('button', { name: '上一頁' }).click()
    await pane().locator('.status', { hasText: '1–1,000' }).waitFor()
    await tool('自動重新整理…').click()
    await item(p, '每 60 秒').click()
    await tool('自動重新整理：每 60 秒').click()
    await item(p, '關閉').click()
    // In a narrow window they take more lines, and none is out of reach.
    await p.setViewportSize({ width: 360, height: 700 })
    assert.equal(
      await pane()
        .locator('.bar .btn')
        .evaluateAll((l) => l.every((b) => b.getBoundingClientRect().right <= innerWidth)),
      true
    )
    await p.setViewportSize({ width: 1280, height: 800 })
  })
  test('of a table with much in each row, the page before is the one that was there', async () => {
    await tab('big').getByRole('button', { name: '關閉' }).click()
    await node(side, 'wide').dblclick()
    const status = pane().locator('.status > span').first(),
      seen: string[] = []
    for (let i = 0; i < 4; i++) {
      // It says 0 until the first page is asked for.
      await until('its page', async () => {
        const now = await status.innerText()
        return now.includes('–') && !seen.includes(now) && (await tool(/^重新整理/).isEnabled())
      })
      seen.push(await status.innerText())
      if (i < 3) await pane().getByRole('button', { name: '下一頁' }).click()
    }
    assert.match(seen[0]!, /^1–1\d\d\+$/)
    // Orca loads the page again when its tab was out of sight.
    await p.waitForTimeout(400)
    const text = await p.evaluate(() => (window as any).docText as string)
    await p.close()
    p = await h.page('workbench', { doc: { text } })
    await pane().locator('.status > span').first().filter({ hasText: seen[3]! }).waitFor()
    for (const x of seen.slice(0, 3).reverse()) {
      await pane().getByRole('button', { name: '上一頁' }).click()
      await pane().locator('.status > span').first().filter({ hasText: x.replace('+', '') }).waitFor()
    }
    assert.equal(await pane().getByRole('button', { name: '上一頁' }).isDisabled(), true)
    await tab('wide').getByRole('button', { name: '關閉' }).click()
    await node(side, 'big').dblclick()
    await pane().locator('.status', { hasText: '1–1,000' }).waitFor()
  })
  test('many rows are selected without their text being marked', async () => {
    const marked = () => p.evaluate(() => getSelection()!.toString())
    const nr = (r: number) => pane().locator('.grid .r .rn').nth(r)
    await nr(0).click()
    await nr(5).click({ modifiers: ['Shift'] })
    assert.equal(await marked(), '')
    assert.equal(await pane().locator('.grid .r').nth(5).locator('.c.s').count(), 2)
    await cell(1, 0).click()
    await cell(4, 1).click({ modifiers: ['Shift'] })
    assert.equal(await marked(), '')
    const a = (await cell(1, 0).boundingBox())!,
      b = (await cell(3, 1).boundingBox())!
    await p.mouse.move(a.x + 5, a.y + 5)
    await p.mouse.down()
    await p.mouse.move(b.x + 9, b.y + 9, { steps: 5 })
    await p.mouse.up()
    assert.equal(await marked(), '')
    await shot(p, 'selected')
    // The text of a cell that is edited can be.
    await cell(2, 1).dblclick()
    await p.keyboard.press('Control+a')
    assert.equal(await p.locator('.ed').evaluate((e: HTMLTextAreaElement) => e.selectionEnd - e.selectionStart), 5)
    await p.keyboard.press('Escape')
  })
  test('a query that takes long is stopped, here and in the database', async () => {
    const where = pane().locator('.filter input').first(),
      running = async () =>
        (await my.rows("select id from information_schema.processlist where info like '%sleep(15)%' and id <> connection_id()")).length
    assert.equal(await tool('停止查詢').isDisabled(), true)
    await where.fill('sleep(15) = 7')
    await where.press('Enter')
    await until('it runs', async () => (await running()) === 1)
    await shot(p, 'running')
    await tool('停止查詢').click()
    await pane().getByText('查詢已停止，下面還是之前的資料。').waitFor({ timeout: 4000 })
    await cell(0, 1).filter({ hasText: 'row 1' }).waitFor()
    assert.equal(await running(), 0)
    await shot(p, 'stopped')
    assert.equal(await tool('停止查詢').isDisabled(), true)
    // Another filter takes the place of one that still runs.
    await where.fill('sleep(15) = 8')
    await where.press('Enter')
    await until('it runs again', async () => (await running()) === 1)
    await where.fill('id = 7')
    await where.press('Enter')
    await pane().locator('.status', { hasText: /1–1(?!,)/ }).waitFor({ timeout: 4000 })
    assert.equal(await running(), 0)
    assert.equal(await pane().getByText('查詢已停止').count(), 0)
    // So does closing the tab.
    await where.fill('sleep(15) = 9')
    await where.press('Enter')
    await until('it runs once more', async () => (await running()) === 1)
    await tab('big').getByRole('button', { name: '關閉' }).click()
    await until('it ends with its tab', async () => (await running()) === 0)
  })
  test('one in the session of an open transaction is stopped only after a question', async () => {
    await node(side, '乙').click({ button: 'right' })
    await item(side, '新增主控台').click()
    await p.locator('.tabs:not(.conns) .tab.on', { hasText: '乙' }).waitFor()
    await p.locator('.cm-content:visible').click()
    await p.keyboard.insertText('start transaction; update uc_bench.big set n = 5 where id = 5')
    await p.keyboard.press('Control+Shift+Enter')
    await dlg(p).getByRole('button', { name: '執行' }).click()
    await pane().locator('.log', { hasText: 'update' }).first().waitFor()
    await node(side, '乙').click()
    const last = (name: string) => side.locator('.node', { has: side.locator('.nm', { hasText: new RegExp(`^${name}$`) }) }).last()
    await until('its schemas', async () => (await side.locator('.nm', { hasText: /^uc_bench$/ }).count()) === 2)
    await last('uc_bench').click()
    await until('its tables', async () => (await side.locator('.nm', { hasText: /^資料表$/ }).count()) === 2)
    await last('資料表').click()
    await until('its table', async () => (await side.locator('.nm', { hasText: /^big$/ }).count()) === 2)
    await last('big').dblclick()
    await cell(4, 1).filter({ hasText: /^5$/ }).waitFor()
    const where = pane().locator('.filter input').first()
    await where.fill('sleep(3) = 7 and id = 1')
    await where.press('Enter')
    await until('it runs', async () => await tool('停止查詢').isEnabled())
    await p.waitForTimeout(200)
    await tool('停止查詢').click()
    await p.getByText('仍要停止').waitFor()
    await shot(p, 'stop-tx')
    await dlg(p).getByRole('button', { name: '仍要停止' }).click()
    await pane().getByText('查詢已停止').waitFor({ timeout: 2500 })
    await tab('big').getByRole('button', { name: '關閉' }).click()
    await p.locator('.conns .tab', { hasText: '乙' }).getByRole('button', { name: '關閉' }).click()
    await p.locator('.conns .tab', { hasText: '乙' }).waitFor({ state: 'detached' })
    await node(side, '乙').click({ button: 'right' })
    await item(side, '中斷連線').click()
    await side.getByRole('button', { name: '中斷並復原' }).click()
    await node(side, '乙').locator('.live').waitFor({ state: 'detached' })
  })
  test('settings asked for in the sidebar are shown over the main area', async () => {
    const mgr = p.locator('.mgr')
    await node(side, 'big').dblclick()
    await tab('big').waitFor()
    await node(side, '甲').click({ button: 'right' })
    await item(side, '設定…').click()
    await mgr.locator('header', { hasText: '資料來源設定 · 甲' }).waitFor()
    await shot(p, 'settings')
    assert.equal(await side.locator('.dlg').count(), 0)
    // Another one turns to it, and what was typed stays.
    await mgr.getByLabel('名稱', { exact: true }).or(mgr.locator('.edit:not([hidden]) .form .in').nth(1)).first().fill('甲2')
    await node(side, '乙').click()
    await side.locator('.btn[title=設定]').click()
    await mgr.locator('header', { hasText: '資料來源設定 · 乙' }).waitFor()
    assert.equal(await mgr.count(), 1)
    await mgr.getByRole('button', { name: '儲存' }).click()
    await mgr.waitFor({ state: 'detached' })
    await node(side, '甲2').waitFor()
    // The tree there is read again, though it was saved here.
    await node(side, 'uc_bench').waitFor()
    const text = await p.evaluate(() => (window as any).docText as string)
    assert.deepEqual(
      JSON.parse(text).tabs.map((x: any) => x.kind),
      ['data']
    )
  })
  test('without a main area to show them in, they open in the sidebar', async () => {
    await h.show(side, null)
    await side.locator('.btn[title=設定]').click()
    await side.locator('.mgr').waitFor()
    await side.keyboard.press('Escape')
    await side.locator('.mgr').waitFor({ state: 'detached' })
    // One that nobody took is not shown later.
    await h.show(side, 'w3')
    await node(side, '組').waitFor()
    await side.locator('.btn[title=設定]').click()
    await side.locator('.mgr').waitFor()
    await side.keyboard.press('Escape')
    const late = await h.page('workbench', { doc: { text: '' } })
    await late.locator('.btn').first().waitFor()
    await late.waitForTimeout(300)
    assert.equal(await late.locator('.mgr').count(), 0)
    await late.close()
    await h.show(side, 'w1')
  })
  test('a connection can be given up while it is being made', async () => {
    const bar = (name: string) => side.locator(`.bar .btn[title=${name}]`)
    await node(side, '啞').click()
    await bar('中斷連線').waitFor()
    assert.equal(await bar('中斷連線').isDisabled(), false)
    await shot(side, 'connecting')
    await node(side, '啞').click({ button: 'right' })
    assert.equal(await item(side, '連線').count(), 0)
    await item(side, '中斷連線').click()
    await bar('連線').waitFor({ timeout: 2000 })
    await node(side, '啞').locator('.spin').waitFor({ state: 'detached', timeout: 2000 })
    await bar('連線').click()
    await bar('中斷連線').click()
    await bar('連線').waitFor({ timeout: 2000 })
    assert.equal(await side.locator('.toast.error').count(), 0)
  })
  test('a group offers to disconnect while anything in it is connected', async () => {
    const bar = (name: string) => side.locator(`.bar .btn[title=${name}]`)
    if (await node(side, '乙').locator('.live').count()) {
      await node(side, '乙').click({ button: 'right' })
      await item(side, '中斷連線').click()
    }
    await node(side, '乙').locator('.live').waitFor({ state: 'detached' })
    await node(side, '甲2').locator('.live').waitFor()
    await node(side, '組').click()
    await bar('中斷連線').waitFor()
    assert.equal(await node(side, '乙').locator('.live').count(), 0)
    await shot(side, 'group')
    await bar('中斷連線').click()
    await bar('連線').waitFor()
    await bar('連線').click()
    await node(side, '甲2').locator('.live').waitFor()
    await node(side, '乙').locator('.live').waitFor()
    await bar('中斷連線').waitFor()
  })
  test('nothing was logged as an error', () => {
    assert.deepEqual(
      h.problems.filter((x) => !/Target.*closed/.test(x)),
      []
    )
  })
})
