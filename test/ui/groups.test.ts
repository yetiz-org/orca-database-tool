import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import type { Page } from 'playwright-core'
import type { DataSource } from '../../src/shared/types.ts'
import { PW, at } from '../db/env.ts'
import { open } from './harness.ts'

const SHOTS = process.env['ODBT_SHOTS']
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const shot = (p: Page, name: string) => (SHOTS ? p.screenshot({ path: `${SHOTS}/${name}.png` }) : undefined)
const PG = { kind: 'postgres', ...at('postgres', 5432), user: 'postgres', database: 'postgres' } as const,
  shop = { key: 'p1', name: 'shop' },
  blog = { key: 'p2', name: 'blog' }

describe('groups, whole projects and the page of all connections', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof open>>, p: Page
  const has = (name: string) => p.locator('.nm', { hasText: new RegExp(`^${name}$`) }),
    node = (name: string) => p.locator('.node', { has: has(name) }).first(),
    ent = (name: string, nth = 0) => p.locator('.ent', { has: has(name) }).nth(nth),
    bar = (title: string) => p.locator(`.side .bar .btn[title=${title}]`),
    dlg = () => p.locator('.dlg').last(),
    press = (name: string) => dlg().getByRole('button', { name, exact: true }).click(),
    field = (l: string) => p.locator(`.edit:not([hidden]) label:text-is("${l}") + input`)
  const menu = async (...path: string[]) => {
    for (const x of path) await p.locator('.menu').last().getByRole('menuitem', { name: x, exact: true }).click()
  }
  const stored = async () => (await h.host.storage.get('dataSources')) as DataSource[],
    one = async (id: string) => (await stored()).find((s) => s.id === id)!,
    until = async (f: () => Promise<boolean>) => {
      for (let i = 0; i < 60; i++) {
        if (await f()) return
        await p.waitForTimeout(50)
      }
      assert.fail(`not so: ${f}`)
    }
  before(async () => {
    h = await open()
    await h.host.storage.set('dataSources', [
      { id: 'sp', name: 'Shop_PRD', ...PG, projects: [shop] },
      { id: 'sd', name: 'Shop_DEV', ...PG, projects: [shop] },
      { id: 'bp', name: 'Billing_PRD', ...PG, projects: [shop, blog] },
      { id: 'bl', name: 'Blog', ...PG, projects: [blog] },
      { id: 'al', name: 'Everywhere', ...PG }
    ])
    for (const s of await stored()) await h.host.secrets.set(`${s.id}.password`, PW)
    await h.reload()
    await h.host.storage.set('centre', false)
    p = await h.page('panel', { width: 1100 })
    await h.show(p, 'w1')
    await p.locator('.proj', { hasText: 'shop' }).waitFor()
    await node('Shop_PRD').waitFor()
  })
  after(async () => {
    await shot(p, 'groups-last')
    await h.close()
  })

  test('a group takes those with the same ending', async () => {
    await node('Shop_PRD').click({ button: 'right' })
    await menu('群組', '新群組…')
    assert.equal(await dlg().getByLabel('名稱').inputValue(), 'PRD')
    assert.deepEqual(await dlg().locator('.chk:has(input:checked)').allInnerTexts(), ['Shop_PRD', 'Billing_PRD'])
    await shot(p, 'group-new')
    await press('儲存')
    await node('PRD').waitFor()
    assert.deepEqual([(await one('sp')).folder, (await one('bp')).folder, (await one('sd')).folder], ['PRD', 'PRD', undefined])
    assert.deepEqual(await p.locator('.node[aria-level="1"] .nm').allInnerTexts(), ['PRD', 'Shop_DEV', 'Everywhere'])
  })
  test('a group connects and disconnects as one', async () => {
    await node('PRD').click()
    await bar('連線').click()
    await node('PRD').locator('.live').waitFor()
    assert.deepEqual(await Promise.all(['Shop_PRD', 'Billing_PRD', 'Shop_DEV'].map((n) => node(n).locator('.live').count())), [1, 1, 0])
    await shot(p, 'group-on')
    await bar('中斷連線').click()
    await until(async () => !(await p.locator('.live').count()))
    await bar('連線').waitFor()
  })
  test('connected again, it shows no error of before, wherever that is', async () => {
    const q = await h.page('panel', { width: 1100 }),
      conn = (n: string) => p.locator('.conns .tab', { hasText: n }),
      fold = async (on: boolean) => {
        if ((await node('PRD').getAttribute('aria-expanded')) !== String(on)) await node('PRD').locator('.tw').click()
      }
    let broken = '',
      read: string[] = []
    await node('PRD').click()
    await bar('連線').click()
    await node('PRD').locator('.live').waitFor()
    await h.show(q, 'w1')
    await q.locator('.node', { hasText: 'PRD' }).first().click()
    await p.route('**/*', async (r) => {
      const body = r.request().postData() ?? ''
      if (/tree\./.test(body)) read.push(body)
      if (broken && body.includes(broken)) await r.fulfill({ json: { error: { message: 'gone', code: 'action_failed' } } })
      else await r.fallback()
    })
    for (const n of ['Shop_PRD', 'Shop_DEV']) {
      await node(n).click({ button: 'right' })
      await menu('新增主控台')
    }
    await node('Shop_PRD').click()
    await node('public').click()
    for (const layer of ['tree.schemas', 'tree.objects'])
      for (const shown of [true, false])
        for (const from of ['group', 'tab']) {
          const about = `${layer} ${shown} ${from}`
          await fold(true)
          if ((await node('Shop_PRD').getAttribute('aria-expanded')) !== 'true') await node('Shop_PRD').locator('.tw').click()
          await node('public').waitFor()
          if ((await node('public').getAttribute('aria-expanded')) !== 'true') await node('public').locator('.tw').click()
          broken = layer
          await node('Shop_PRD').click({ button: 'right' })
          await menu('重新整理')
          await p.locator('.node .bad-t', { hasText: 'gone' }).waitFor()
          broken = ''
          // Elsewhere, so that it stays open here.
          await q.locator('.node', { hasText: 'Shop_PRD' }).first().click({ button: 'right' })
          await q.getByRole('menuitem', { name: '中斷連線', exact: true }).click()
          await node('PRD').locator('.live').waitFor({ state: 'detached' })
          await fold(shown)
          read = []
          if (from === 'group') {
            await node('PRD').click({ button: 'right' })
            await menu('全部連線')
          } else {
            await conn('Shop_PRD').click({ button: 'right' })
            await menu('連線')
          }
          await node('PRD').locator('.live').waitFor()
          await until(async () => !(await node('PRD').locator('.spin').count()))
          await fold(true)
          await node('Shop_PRD').waitFor()
          await p.waitForTimeout(150)
          assert.equal(await p.locator('.node .bad-t').count(), 0, about)
          assert.deepEqual(
            read.filter((x) => /"ds\W+bp/.test(x)),
            [],
            about
          )
        }
    await p.unroute('**/*')
    await q.close()
    await conn('Shop_DEV').click({ button: 'right' })
    await menu('全部關閉')
    await p.locator('.proj').click({ button: 'right' })
    await menu('全部中斷連線')
    await until(async () => !(await p.locator('.live').count()))
  })
  test('an open transaction in a group is not lost without a word', async () => {
    await node('PRD').click()
    await bar('連線').click()
    await node('PRD').locator('.live').waitFor()
    await node('Billing_PRD').click({ button: 'right' })
    await menu('新增主控台')
    await p.getByRole('button', { name: '自動提交' }).last().click()
    await p.locator('.menu button', { hasText: '手動提交' }).click()
    await p.locator('.cm-content:visible').click()
    await p.keyboard.insertText('create temp table odbt_g(i int)')
    await p.keyboard.press('Control+Enter')
    await p.getByRole('button', { name: '提交', exact: true, disabled: false }).waitFor()
    await node('PRD').click()
    await bar('中斷連線').click()
    await dlg().getByText('中斷 Billing_PRD？').waitFor()
    await press('取消')
    await node('Shop_PRD').locator('.live').waitFor({ state: 'detached' })
    assert.equal(await node('Billing_PRD').locator('.live').count(), 1)
    await node('PRD').click({ button: 'right' })
    await menu('全部中斷連線')
    await press('中斷並復原')
    await until(async () => !(await p.locator('.live').count()))
    // Loaded again, it would connect by itself.
    await p.locator('.tabs:not(.conns) .tab.on').getByRole('button', { name: '關閉' }).click()
    await press('捨棄並關閉')
    await p.locator('.tabs:not(.conns) .tab').waitFor({ state: 'detached' })
    await until(async () => !((await h.host.storage.get('panel')) as { tabs: unknown[] }).tabs.length)
  })
  test('so does the project, and tells which could not', async () => {
    const good = await one('sd')
    await h.host.storage.set(
      'dataSources',
      (await stored()).map((s) => (s.id === 'sd' ? { ...s, port: 1 } : s))
    )
    await h.reload()
    await p.reload()
    await h.show(p, 'w1')
    await p.locator('.proj', { hasText: 'shop' }).click()
    await bar('連線').click()
    await p.locator('.toast', { hasText: '沒有連上' }).waitFor()
    assert.match(await p.locator('.toast').innerText(), /Shop_DEV/)
    assert.doesNotMatch(await p.locator('.toast').innerText(), /Billing|Everywhere/)
    assert.equal(await p.locator('.proj .live').count(), 0, 'one of them is not')
    await h.host.storage.set(
      'dataSources',
      (await stored()).map((s) => (s.id === 'sd' ? good : s))
    )
    await h.reload()
    await p.reload()
    await h.show(p, 'w1')
    await p.locator('.proj', { hasText: 'shop' }).click()
    await bar('連線').click()
    await p.locator('.proj .live').waitFor()
    await shot(p, 'project-on')
    await p.locator('.proj').click({ button: 'right' })
    await menu('全部中斷連線')
    await until(async () => !(await p.locator('.live').count()))
  })
  test('dragging puts it into a group and out again', async () => {
    await node('Shop_DEV').dragTo(node('PRD'))
    await until(async () => (await one('sd')).folder === 'PRD')
    await node('PRD').click()
    await node('Shop_DEV').waitFor()
    await node('Shop_DEV').dragTo(node('Everywhere'), { targetPosition: { x: 60, y: 3 } })
    await until(async () => (await one('sd')).folder === undefined)
    assert.deepEqual(
      (await stored()).map((s) => s.id),
      ['sp', 'bp', 'bl', 'sd', 'al']
    )
  })
  test('one page has the connections of every project, and keeps what was typed', async () => {
    await node('Shop_DEV').click()
    await bar('設定').click()
    assert.equal(await field('名稱').inputValue(), 'Shop_DEV')
    assert.deepEqual(await p.locator('.ent .nm').allInnerTexts(), [
      ...['shop', 'PRD', 'Shop_PRD', 'Billing_PRD', 'Shop_DEV'],
      ...['blog', 'PRD', 'Billing_PRD', 'Blog'],
      ...['所有專案共用', 'Everywhere']
    ])
    await field('名稱').fill('Shop_TEST')
    await ent('Blog').click()
    assert.equal(await field('名稱').inputValue(), 'Blog')
    await field('名稱').fill('Blog 2')
    await ent('Shop_DEV').click()
    assert.equal(await field('名稱').inputValue(), 'Shop_TEST')
    await shot(p, 'manager')
    await press('套用')
    await ent('Shop_TEST').waitFor()
    await ent('Blog 2').waitFor()
    assert.deepEqual([(await one('sd')).name, (await one('bl')).name], ['Shop_TEST', 'Blog 2'])
    assert.equal(await dlg().getByRole('button', { name: '套用' }).isDisabled(), true)
  })
  test('dragging there moves it to another project, and a form left open does not move it back', async () => {
    await ent('Shop_TEST').click()
    await field('名稱').fill('Moved')
    await ent('Shop_TEST').dragTo(ent('PRD', 1))
    await until(async () => (await one('sd')).folder === 'PRD')
    assert.deepEqual((await one('sd')).projects, [blog])
    await press('套用')
    await until(async () => (await one('sd')).name === 'Moved')
    assert.deepEqual([(await one('sd')).projects, (await one('sd')).folder], [[blog], 'PRD'])
    // Several at once, to what all projects share.
    await ent('Moved').click()
    await ent('Blog 2').click({ modifiers: ['Control'] })
    assert.equal(await p.locator('.ent[aria-selected=true]').count(), 2)
    await ent('Moved').dragTo(ent('所有專案共用'))
    await until(async () => !(await one('sd')).projects && !(await one('bl')).projects)
    assert.equal((await one('sd')).folder, undefined)
    // What is not picked can be dragged too, and the settings in sight stay those of what is.
    await ent('Everywhere').dragTo(ent('blog'))
    await until(async () => !!(await one('al')).projects)
    assert.deepEqual((await p.locator('.ent[aria-selected=true] .nm').allInnerTexts()).sort(), ['Blog 2', 'Moved'])
    await ent('Everywhere').dragTo(ent('所有專案共用'))
    await until(async () => !(await one('al')).projects)
    // blog keeps the one it has in common with shop, and takes them back.
    await ent('Moved').dragTo(ent('blog'))
    await until(async () => !!(await one('sd')).projects)
    assert.deepEqual([(await one('sd')).projects, (await one('bl')).projects], [[blog], [blog]])
  })
  test('those picked together connect together', async () => {
    await ent('blog').click()
    // One of them was opened in the tree, so that comes first.
    assert.equal(await ent('blog').locator('.live').count(), 0)
    await dlg().locator('aside .btn[title=中斷連線]').click()
    await dlg().locator('aside .btn[title=連線]').click()
    await ent('blog').locator('.live').waitFor()
    await dlg().locator('aside .btn[title=中斷連線]').click()
    await ent('blog').locator('.live').waitFor({ state: 'detached' })
  })
  test('the page of the settings stays when another connection is picked', async () => {
    const page = (name: string) => p.locator('.edit:not([hidden]) .sub button.on', { hasText: name }),
      group = () => field('群組').inputValue()
    await ent('Shop_PRD').click()
    await dlg().getByRole('button', { name: '進階' }).click()
    const before = await group()
    await ent('Everywhere').click()
    await page('進階').waitFor()
    assert.deepEqual([before, await group()], ['PRD', ''])
    await ent('Shop_PRD').click()
    await page('進階').waitFor()
    assert.equal(await group(), 'PRD')
    await dlg().getByRole('button', { name: '一般' }).click()
    const password = p.locator('.edit:not([hidden]) input[type=password]'),
      { host } = PG
    assert.equal(await password.getAttribute('placeholder'), '（未變更）')
    await field('名稱').fill('Shop_PRD ')
    const server = p.locator('.edit:not([hidden]) label:text-is("主機") + .row input').first()
    await server.fill('elsewhere')
    assert.equal(await password.getAttribute('placeholder'), '伺服器已變更，請重新輸入')
    await server.fill(host)
    assert.equal(await password.getAttribute('placeholder'), '（未變更）')
    await field('名稱').fill('Shop_PRD')
    // A new one starts at the first page. SQLite has no page for SSL; the next one has it again.
    await dlg().locator('aside .btn[title=新增連線]').click()
    await page('一般').waitFor()
    await p.locator('.edit:not([hidden]) select').first().selectOption('sqlite')
    await p.locator('.edit:not([hidden])').getByLabel('一律從這台電腦連線').waitFor()
    await ent('Everywhere').click()
    await dlg().getByRole('button', { name: 'SSL / SSH' }).click()
    await ent('新的連線').click()
    await page('一般').waitFor()
    await ent('Everywhere').click()
    await page('SSL / SSH').waitFor()
    // What is typed goes on here when it makes another kind of it, which has that page.
    await ent('新的連線').click()
    await p.locator('.edit:not([hidden])').getByLabel('連線網址').pressSequentially('postgres://u@h/db')
    await page('一般').waitFor()
    assert.equal(await p.locator('.edit:not([hidden])').getByLabel('連線網址').inputValue(), 'postgres://u@h/db')
    await dlg().locator('aside .btn[title=移除…]').click()
    await ent('新的連線').waitFor({ state: 'detached' })
  })
  test('a new one goes where the selection is; leaving asks about what is out of sight', async () => {
    await ent('Billing_PRD', 1).click()
    await dlg().locator('aside .btn[title=新增連線]').click()
    await field('名稱').fill('Fresh')
    await ent('Everywhere').click()
    await p.keyboard.press('Escape')
    assert.match(await dlg().innerText(), /Fresh 還有未儲存的修改/)
    await press('取消')
    // One that is not wanted after all.
    await dlg().locator('aside .btn[title=新增連線]').click()
    await field('名稱').fill('Unwanted')
    await dlg().locator('aside .btn[title=移除…]').click()
    await ent('Unwanted').waitFor({ state: 'detached' })
    await ent('Fresh').click()
    await press('儲存')
    await p.locator('.dlg').waitFor({ state: 'detached' })
    const s = (await stored()).at(-1)!
    assert.deepEqual([s.name, s.folder, s.projects], ['Fresh', 'PRD', [blog]])
  })
  test('a group is renamed and taken apart; several are removed at once', async () => {
    await bar('設定').click()
    await ent('PRD').click({ button: 'right' })
    await menu('編輯群組…')
    await dlg().getByLabel('名稱').fill('Live')
    await press('儲存')
    await until(async () => (await one('sp')).folder === 'Live' && (await one('bp')).folder === 'Live')
    await ent('Live').click({ button: 'right' })
    await menu('解散群組')
    await until(async () => !(await one('sp')).folder && !(await one('bp')).folder)
    // In blog: Billing_PRD, Blog 2, Moved and Fresh.
    const last = p.locator('.ent', { hasText: 'Moved' }).last(),
      n = (await stored()).length
    await last.click()
    await ent('Blog 2').click({ modifiers: ['Shift'] })
    const names = await p.locator('.ent[aria-selected=true] .nm').allInnerTexts()
    assert.ok(names.length >= 2 && names.includes('Moved') && names.includes('Blog 2'), names.join())
    await dlg().locator('aside .btn[title=移除…]').click()
    await press('移除')
    await until(async () => (await stored()).length === n - names.length)
    assert.ok(!(await stored()).some((x) => names.includes(x.name)))
    await p.locator('.edit:not([hidden])', { hasText: '選一個連線' }).waitFor()
    await press('關閉')
  })
  test('it fits the narrow panel, and has no list while there is nothing to list', async () => {
    await p.setViewportSize({ width: 340, height: 700 })
    await bar('設定').click()
    await field('名稱').waitFor()
    await shot(p, 'manager-narrow')
    const b = (await dlg().boundingBox())!
    assert.ok(b.x >= 0 && b.x + b.width <= 340)
    await press('取消')
    await p.setViewportSize({ width: 1100, height: 800 })
    await bar('設定').click()
    const l = await p.locator('.ent').count()
    await ent('shop').click()
    await p.keyboard.press('ArrowLeft')
    assert.equal(await p.locator('.ent').count(), l - 2)
    await press('取消')
    await h.host.storage.set('dataSources', [])
    await h.reload()
    await p.reload()
    await h.show(p, 'w1')
    await bar('設定').click()
    await field('名稱').waitFor()
    assert.equal(await p.locator('aside').count(), 0)
    await press('取消')
  })
})
