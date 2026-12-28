import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import type { Page } from 'playwright-core'
import type { DataSource } from '../../src/shared/types.ts'
import { PW, at } from '../db/env.ts'
import { config, key, server } from '../db/ssh-server.ts'
import { orca, paired } from '../orca-cli.ts'
import { open } from './harness.ts'

const SHOTS = process.env['ODBT_SHOTS']
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const shot = (p: Page, name: string) => (SHOTS ? p.screenshot({ path: `${SHOTS}/${name}.png` }) : undefined)
const db = at('postgres', 5432),
  pg = { kind: 'postgres', port: 5432, user: 'postgres', database: 'postgres' } as const

describe('a project on several machines', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof open>>, p: Page, ssh: Awaited<ReturnType<typeof server>>
  const node = (name: string) => p.locator('.node', { has: p.locator('.nm', { hasText: new RegExp(`^${name}$`) }) }).first(),
    names = () => p.locator('.node[aria-level="1"] .nm').allInnerTexts(),
    dlg = () => p.locator('.dlg').last(),
    press = (name: string) => dlg().getByRole('button', { name, exact: true }).click(),
    tabs = () => p.locator('.tabs:not(.conns) .tab > span:first-of-type').allInnerTexts(),
    stored = async (id: string) => ((await h.host.storage.get('dataSources')) as DataSource[]).find((s) => s.id === id)!,
    away = { nameless: true },
    menu = async (...path: string[]) => {
      for (const x of path) await p.locator('.menu').last().getByRole('menuitem', { name: x, exact: true }).click()
    }
  before(async () => {
    const k = key('ui')
    ssh = await server({ key: k, name: 'box.local', map: { 'localhost:5432': db, 'db.example.com:5432': db } })
    config(
      `Host box\n  HostName 127.0.0.1\n  Port ${ssh.port}\n  User u\n  IdentityFile ~/.ssh/ui\nHost dead\n  HostName 127.0.0.1\n  Port 1\n  User u\n  IdentityFile ~/.ssh/ui\n`
    )
    h = await open()
    const shop = [{ key: 'shop-far', name: 'shop' }]
    await h.host.storage.set('dataSources', [
      { id: 'far', name: 'Shop_PRD', ...pg, host: 'db.example.com', folder: 'PRD', projects: shop },
      { id: 'loc', name: 'Shop_LOC', ...pg, host: 'localhost', projects: shop },
      { id: 'lite', name: 'Notes', kind: 'sqlite', file: ':memory:', options: { create: 'true' }, projects: shop },
      { id: 'b', name: 'Blog', ...pg, projects: [{ key: 'p2', name: 'blog' }] }
    ])
    await h.host.secrets.set('far.password', PW)
    await h.host.secrets.set('loc.password', 'of this computer')
    await h.host.storage.set('panel', {
      version: 1,
      tabs: [{ id: 'old', kind: 'console', title: 'from before', sql: 'select 1', ds: 'loc', project: 'shop-far' }]
    })
    await h.host.storage.set('centre', false)
    await h.reload()
    p = await h.page('panel', { width: 1000 })
  })
  after(async () => {
    await shot(p, 'places-last')
    await h.close()
  })

  test('all its workspaces list the same connections', async () => {
    const all = ['PRD', 'Shop_LOC', 'Notes']
    for (const [id, o] of [
      ['w1', {}],
      ['far', away],
      ['w2', {}],
      ['other', away]
    ] as const) {
      await h.show(p, id, o)
      await node('Shop_LOC').waitFor()
      await p.locator('.note').waitFor({ state: id.startsWith('w') ? 'detached' : 'visible' })
      assert.deepEqual([await names(), await p.locator('.proj').innerText()], [all, 'shop'], id)
    }
    await h.show(p, 'w3')
    await node('Blog').waitFor()
    assert.deepEqual(await names(), ['Blog'])
  })
  test('on another machine nothing connects until its host is chosen', async () => {
    await h.show(p, 'far', away)
    await shot(p, 'place-first')
    await p.locator('.note', { hasText: '這個工作區在另一台主機' }).waitFor()
    await node('Shop_LOC').dblclick()
    await p.locator('.node .bad-t', { hasText: '這個工作區在另一台主機' }).waitFor()
    await shot(p, 'place-unset')
    await p.locator('.note').getByRole('button', { name: '選擇主機…' }).click()
    assert.ok(await dlg().getByRole('button', { name: '確定' }).isDisabled())
    await dlg().getByLabel('主機', { exact: true }).selectOption('a:dead')
    await press('確定')
    await dlg().getByText('連不到 SSH 主機').waitFor()
    await shot(p, 'place-dialog')
    assert.equal(await h.host.storage.get('routes'), null)
    await dlg().getByLabel('主機', { exact: true }).selectOption('a:box')
    await press('確定')
    await p.locator('.exit', { hasText: '經由 box' }).waitFor()
    assert.equal(await p.locator('.note').count(), 0)
    assert.doesNotMatch(await node('Notes').innerText(), /從這台電腦/, 'a file is on that machine, too')
    // What was open is read again.
    await p.locator('.node .bad-t', { hasText: '在 box 上，localhost 是另一台資料庫伺服器' }).waitFor()
  })
  test('localhost there has a password of its own', async () => {
    await node('Shop_LOC').click()
    await p.locator('.side .bar .btn[title=連線]').click()
    await p.locator('.node .bad-t', { hasText: '在 box 上，localhost 是另一台資料庫伺服器' }).waitFor()
    assert.deepEqual(ssh.forwards, [])
    await p.locator('.side .btn[title=設定]').click()
    await dlg().locator('label:text-is("密碼") + .row input').fill(PW)
    await shot(p, 'place-password')
    await press('儲存')
    await node('Shop_LOC').click()
    await p.locator('.side .bar .btn[title=連線]').click()
    await node('Shop_LOC')
      .locator('.live')
      .waitFor()
      .catch(async (e) => {
        throw new Error(`${e.message}\n${await p.locator('.side').innerText()}\n${JSON.stringify(ssh.forwards)}`)
      })
    assert.equal(ssh.forwards.at(-1), 'localhost:5432')
    assert.equal(await h.host.secrets.get('loc.password'), 'of this computer')
    assert.equal((await stored('loc')).id, 'loc')
    await shot(p, 'place-on')
  })
  test('tabs, sessions and the dot stay on their machine', async () => {
    await node('Shop_LOC').click({ button: 'right' })
    await menu('新增主控台')
    await p.locator('.cm-content:visible').click()
    await p.keyboard.insertText('select 6 * 7 as answer')
    await p.keyboard.press('Control+Enter')
    await p.locator('.grid:visible').getByText('42').waitFor()
    const far = await tabs()
    assert.equal(far.length, 1)
    await h.show(p, 'w1')
    await p.locator('.exit').waitFor({ state: 'detached' })
    assert.equal(await p.locator('.live').count(), 0, 'not connected from here')
    assert.ok(!(await tabs()).includes(far[0]!))
    await h.show(p, 'other', away)
    await p.locator('.note', { hasText: '另一台主機' }).waitFor()
    assert.equal(await p.locator('.live').count(), 0)
    // What is typed there meanwhile goes nowhere else.
    await h.show(p, 'far', away)
    await node('Shop_LOC').locator('.live').waitFor()
    assert.deepEqual(await tabs(), far)
    const n = ssh.forwards.length
    await p.locator('.cm-content:visible').click()
    await p.keyboard.press('Control+Enter')
    await p.locator('.grid:visible').getByText('42').waitFor()
    assert.ok(ssh.forwards.slice(n).every((x) => x === 'localhost:5432'))
    // One of an earlier version stays where it was seen first.
    await h.show(p, 'w1')
    await p.locator('.exit').waitFor({ state: 'detached' })
    assert.deepEqual(await tabs(), ['from before'])
  })
  test('the settings stay open, with what was typed, while another machine comes in view', async () => {
    await h.show(p, 'far', away)
    await p.locator('.exit', { hasText: '經由 box' }).waitFor()
    await node('Shop_LOC').click()
    await p.locator('.side .btn[title=設定]').click()
    const name = dlg().locator('.edit:not([hidden]) label:text-is("名稱") + input')
    await name.fill('Shop_LOCAL')
    await h.show(p, 'w1')
    await p.locator('.exit').waitFor({ state: 'detached' })
    assert.equal(await name.inputValue(), 'Shop_LOCAL')
    const form = dlg().locator('.edit:not([hidden])'),
      forBox = async () => assert.match(await form.locator('label:text-is("密碼") + .row').innerHTML(), /只用於從 box 連線/)
    await forBox()
    // A new one is for the same machine.
    await dlg().locator('.bar .btn[title=新增連線]').first().click()
    await forBox()
    await form.locator('label:text-is("名稱") + input').fill('New there')
    await form.locator('label:text-is("密碼") + .row input').fill('for box')
    await press('儲存')
    await node('Shop_LOCAL').waitFor()
    await p.locator('.dlg').waitFor({ state: 'detached' })
    const made = ((await h.host.storage.get('dataSources')) as DataSource[]).find((s) => s.name === 'New there')!
    assert.deepEqual(
      [await h.host.secrets.get(`${made.id}@box.password`), await h.host.secrets.get(`${made.id}.password`)],
      ['for box', null]
    )
  })
  test('a new connection there, and one that always goes out from here', async () => {
    await h.show(p, 'far', away)
    await p.locator('.exit', { hasText: '經由 box' }).waitFor()
    await p.locator('.side .btn[title=新增資料來源]').click()
    await dlg().getByLabel('連線網址').fill(`postgres://postgres:${PW}@${db.host}:${db.port}/postgres`)
    await dlg().locator('.edit:not([hidden]) label:text-is("名稱") + input').fill('Straight')
    let n = ssh.forwards.length
    await press('測試連線')
    await dlg()
      .getByText(/PostgreSQL \d/)
      .waitFor()
    assert.ok(ssh.forwards.length > n, 'the test goes the same way')
    n = ssh.forwards.length
    await dlg().getByRole('button', { name: 'SSL / SSH' }).click()
    await dlg().getByLabel('一律從這台電腦連線').check()
    await shot(p, 'place-direct')
    await press('儲存')
    await node('Straight').click()
    assert.match(await node('Straight').innerText(), /從這台電腦/)
    // Opening it connects; the button would end that.
    await node('Straight').locator('.live').waitFor()
    assert.equal(ssh.forwards.length, n)
    const s = ((await h.host.storage.get('dataSources')) as DataSource[]).find((x) => x.name === 'Straight')!
    assert.deepEqual([s.direct, s.id.includes('@'), s.projects?.map((x) => x.name)], [true, false, ['shop']])
  })
  test('a group has a color', async () => {
    await node('PRD').click({ button: 'right' })
    await menu('編輯群組…')
    await dlg().getByRole('button', { name: '#d64545' }).click()
    await press('儲存')
    await node('PRD').locator('.tint').waitFor()
    assert.equal((await stored('far')).folderColor, '#d64545')
    await p.locator('.side .btn[title=設定]').click()
    await p.locator('.ent', { hasText: 'PRD' }).first().locator('.tint').waitFor()
    await shot(p, 'group-color')
    await press('取消')
    await node('PRD').click({ button: 'right' })
    await menu('編輯群組…')
    assert.equal(await dlg().getByRole('button', { name: '#d64545' }).getAttribute('aria-pressed'), 'true')
    await dlg().getByRole('button', { name: '無' }).click()
    await press('儲存')
    await node('PRD').locator('.tint').waitFor({ state: 'detached' })
  })
  test('those that only share a name can be told apart', async () => {
    await p.locator('.proj').click({ button: 'right' })
    await menu('和其他主機的「shop」分開')
    await node('Straight').waitFor({ state: 'detached' })
    await p.locator('.proj').click({ button: 'right' })
    await menu('和其他主機的「shop」合併')
    await node('Straight').waitFor()
  })
  test('a tab that waits for a place in the main area goes out from where it was asked for', async () => {
    const wide = async () => {
      await p.locator('.side .btn[title=更多]').click()
      await menu('分頁開在中間主視窗')
    }
    await wide()
    await node('Shop_LOCAL').click()
    await p.locator('.side .btn[title=新增主控台]').click()
    const note = p.locator('.note', { hasText: '外掛沒能在中間開啟工作台' })
    await note.getByText('box 上沒有可以用來開啟資料庫的 Node.js').waitFor()
    await shot(p, 'place-no-bench')
    await h.show(p, 'w1')
    await note.waitFor({ state: 'detached' })
    await h.show(p, 'far', away)
    await note.getByRole('button', { name: '在側邊欄開啟' }).click()
    await p.locator('.cm-content:visible').click()
    await p.keyboard.insertText('select 7 * 8')
    const n = ssh.forwards.length
    await p.keyboard.press('Control+Enter')
    await p.locator('.grid:visible').getByText('56').waitFor()
    assert.ok(ssh.forwards.length > n)
    await wide()
  })
  test('a workbench in the main area keeps to its own machine', async () => {
    await h.host.storage.set('workbenches', { wb: 'shop-far::/srv/shop' })
    const w = await h.page('workbench', {
      doc: {
        text: JSON.stringify({
          version: 1,
          id: 'wb',
          tabs: [{ id: 'c1', kind: 'console', title: 'q', sql: 'select 1', ds: 'loc', dsName: 'Shop_LOCAL' }],
          active: 'c1'
        })
      }
    })
    await w.locator('.exit', { hasText: '經由 box' }).first().waitFor()
    await shot(w, 'place-workbench')
    await h.show(w, 'w1')
    await w.waitForTimeout(500)
    const n = ssh.forwards.length
    await w.locator('.cm-content:visible').click()
    await w.keyboard.press('Control+Enter')
    await w.locator('.grid:visible').getByText('1').first().waitFor()
    assert.ok(ssh.forwards.length > n)
    assert.ok(await w.locator('.exit', { hasText: '經由 box' }).count())
    await w.close()
  })
  test('so does a .sql file, also when its page is loaded again', async () => {
    await h.show(p, 'far', away)
    const w = await h.page('sql', { doc: { text: '-- datasource: Shop_LOCAL\nselect 1' } }),
      by = w.locator('.exit', { hasText: '經由 box' })
    await by.waitFor()
    await h.show(w, 'w1')
    await w.reload()
    await by.waitFor()
    // The same window with another file is another matter.
    await w.evaluate(() => (window.name = window.name.replace('select 1', 'select 2')))
    await w.reload()
    await w.locator('.cm-content').waitFor()
    await w.waitForTimeout(300)
    assert.equal(await by.count(), 0)
    await w.close()
  })
  test('a tab opened before Orca tells the machine, and what it takes to connect', async () => {
    // Orca names a workspace it has not listed yet only by project and path.
    await h.host.storage.set('pairedProjects', [])
    await h.reload()
    await h.show(p, 'other', { ...away, down: 3 })
    await p.locator('.side .btn[title=新增主控台]').click()
    await p.locator('.cm-content:visible').click()
    await p.keyboard.insertText('select 12345')
    const before = await tabs()
    await p.locator('.note', { hasText: '這個工作區在另一台主機' }).waitFor()
    assert.deepEqual(await tabs(), before)
    await h.show(p, 'w1', { nameless: true, down: 3 })
    await node('Notes').dblclick()
    await node('Notes').locator('.live').waitFor()
  })
  test('the machine Orca shows is taken without asking, and one that cannot be reached is named', async () => {
    const answers = (platform: string) => ({
      'environment list': {
        environments: [paired('a', 'ws://nowhere.invalid:1', { name: 'Box' }), paired('b', 'ws://nowhere.invalid:1', { name: 'Attic' })]
      },
      'host name --environment a': { machineName: 'Box', platform: 'linux' },
      'host name --environment b': { machineName: 'Attic', platform },
      'repo show --repo id:shop-far --environment a': {},
      'repo show --repo id:shop-other --environment b': {}
    })
    orca(answers('linux'))
    await h.host.storage.set('routes', null)
    await h.reload()
    await h.show(p, 'far', away)
    await p.locator('.exit', { hasText: '經由 Box' }).waitFor()
    assert.equal(await p.locator('.note').count(), 0)
    await node('Shop_PRD').waitFor({ state: 'detached' })
    await node('PRD').dblclick()
    await node('Shop_PRD').dblclick()
    await node('Shop_PRD').locator('.live').waitFor()
    assert.equal(ssh.forwards.at(-1), 'db.example.com:5432')
    await shot(p, 'place-found')
    // No SSH host leads there, but Orca does.
    await h.show(p, 'other', away)
    await p.locator('.exit[title^="Orca 終端機"]', { hasText: '經由 Attic' }).click()
    const machine = dlg().getByLabel('主機', { exact: true })
    assert.equal(await machine.inputValue(), '')
    await shot(p, 'place-orca')
    await press('取消')
    orca(answers('win32'))
    await h.host.storage.set('routes', null)
    await h.reload()
    await h.show(p, 'w1')
    await h.show(p, 'other', away)
    const note = p.locator('.note', { hasText: '這個工作區在 Attic，但找不到可以連過去的 SSH 主機' })
    await note.getByText('nowhere.invalid 沒有可用的登入方式').waitFor()
    await shot(p, 'place-not-found')
    await note.getByRole('button').click()
    assert.equal(await machine.inputValue(), 'a:nowhere.invalid')
    await press('確定')
    await dlg().getByText('沒有可用的登入方式').waitFor()
    await machine.selectOption('a:box')
    await press('確定')
    await p.locator('.exit', { hasText: '經由 box' }).click()
    assert.equal(await machine.inputValue(), 'a:box')
    await machine.selectOption('')
    await press('確定')
    await note.waitFor()
  })
  test('nothing went wrong on the way', () => assert.deepEqual(h.problems, []))
})
