import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import type { Page } from 'playwright-core'
import { PW, at, connect, ok } from '../db/env.ts'
import { open } from './harness.ts'

const SHOTS = process.env['ODBT_SHOTS']
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const shot = (p: Page, name: string) => (SHOTS ? p.screenshot({ path: `${SHOTS}/${name}.png` }) : undefined)
const pg = at('postgres', 5432)

describe('each project has its own connections', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof open>>, p: Page
  const node = (name: string) => p.locator('.node', { has: p.locator('.nm', { hasText: new RegExp(`^${name}$`) }) }).first(),
    menu = (x: string) => p.locator('.menu button', { hasText: x }).first(),
    names = () => p.locator('.node[aria-level="1"] .nm').allInnerTexts()
  const add = async (name: string) => {
    await p.locator('.side .btn[title=新增資料來源]').click()
    await p.getByLabel('連線網址').fill(`postgres://postgres:${PW}@${pg.host}:${pg.port}/postgres`)
    await p.locator('.dlg label:text-is("名稱") + input').fill(name)
    await p.locator('.dlg').getByRole('button', { name: '儲存' }).click()
    await node(name).waitFor()
  }
  /** What the person would paste. */
  const copied = () => p.evaluate(() => (window as any).clip as string)
  before(async () => {
    h = await open()
    await h.host.storage.set('dataSources', [
      {
        id: 'old',
        name: '舊連線',
        kind: 'postgres',
        host: 'old.example.com',
        port: 5432,
        user: 'me',
        database: 'app',
        ssl: { mode: 'require' }
      }
    ])
    await h.reload()
    // Its tabs stay beside the tree here; the main area has tests of its own.
    await h.host.storage.set('centre', false)
    p = await h.page('panel', { width: 1000 })
    await p.evaluate(() => {
      addEventListener(
        'copy',
        () => {
          ;(window as any).clip = (document.activeElement as HTMLTextAreaElement).value
        },
        true
      )
    })
    await h.show(p, 'w1')
    await p.locator('.proj', { hasText: 'shop' }).waitFor()
  })
  after(async () => {
    await shot(p, 'projects-last')
    await h.close()
  })

  test('a connection stays with its project; an older one is there for all', async () => {
    assert.deepEqual(await names(), ['舊連線'])
    await add('商店庫')
    assert.deepEqual((await names()).sort(), ['商店庫', '舊連線'].sort())
    await h.show(p, 'w2')
    await p.waitForTimeout(300)
    assert.equal((await names()).length, 2, 'another worktree of the same project')
    await h.show(p, 'w3')
    await p.locator('.proj', { hasText: 'blog' }).waitFor()
    await node('商店庫').waitFor({ state: 'detached' })
    assert.deepEqual(await names(), ['舊連線'])
    await add('部落格庫')
    await shot(p, 'projects-blog')
    await h.show(p, 'w1')
    await node('商店庫').waitFor()
    assert.equal(await node('部落格庫').count(), 0)
    await h.show(p, null)
    await node('blog').waitFor()
    assert.deepEqual(await names(), ['shop', 'blog', '舊連線'], 'with no workspace each project has a folder, above what all share')
    await node('blog').click()
    await node('部落格庫').waitFor()
    await shot(p, 'projects-none')
    await h.show(p, 'w1')
    await node('blog').waitFor({ state: 'detached' })
    assert.deepEqual((await names()).sort(), ['商店庫', '舊連線'].sort())
  })
  test('the project is found also when Orca does not name the workspace, or cannot list it at first', async () => {
    const shown = (x: string) => p.locator('.proj', { hasText: x }).waitFor()
    await h.show(p, 'w3', { nameless: true })
    await shown('blog')
    assert.deepEqual((await names()).sort(), ['舊連線', '部落格庫'].sort())
    await h.show(p, 'w1', { nameless: true })
    await shown('shop')
    assert.deepEqual((await names()).sort(), ['商店庫', '舊連線'].sort(), 'from one to another, both without a name')
    await h.show(p, 'w3', { down: 2 })
    await shown('blog')
    assert.deepEqual((await names()).sort(), ['舊連線', '部落格庫'].sort())
    await h.show(p, 'w1')
    await shown('shop')
  })
  test('a workspace of a paired server has its project too, though Orca never lists it', async () => {
    const was = (await names()).sort()
    await h.show(p, 'w3', { nameless: true, paired: true })
    // Its folder gives the name, as nothing else does.
    await p.locator('.proj', { hasText: 'w3' }).waitFor()
    assert.deepEqual((await names()).sort(), ['舊連線', '部落格庫'].sort())
    // Not even the project is told: then nothing of the others is shown.
    await h.show(p, 'w3', { paired: true })
    await p.locator('.proj').waitFor({ state: 'detached' })
    await p.waitForTimeout(300)
    assert.deepEqual(await names(), ['舊連線'])
    // There is still a way to use one of the others.
    const stored = async () =>
        ((await h.host.storage.get('dataSources')) as { name: string; projects?: { key: string }[] }[]).map(
          (s) => [s.name, s.projects?.map((x) => x.key)] as const
        ),
      before = await h.host.storage.get('dataSources'),
      others = async () => {
        await p.locator('.btn[title=更多]').first().click()
        await p.getByRole('menuitem', { name: '加入其他專案的連線…' }).click()
        return p.locator('.dlg tr', { hasText: '部落格庫' })
      }
    await (await others()).getByRole('button', { name: '改為共用' }).click()
    await node('部落格庫').waitFor()
    assert.equal(new Map(await stored()).get('部落格庫'), undefined)
    await p.locator('.dlg').getByRole('button', { name: '關閉' }).click()
    await h.host.storage.set('dataSources', before)
    await h.reload()
    // The home of a bot there is a folder with no project: it is one by itself.
    await h.show(p, 'folder:0b0e')
    await p.locator('.proj', { hasText: 'folder:0b0e' }).waitFor()
    assert.deepEqual(await names(), ['舊連線'])
    await (await others()).getByRole('button', { name: '加入', exact: true }).click()
    await node('部落格庫').waitFor()
    assert.deepEqual(new Map(await stored()).get('部落格庫'), ['p2', 'folder:0b0e'])
    await shot(p, 'projects-bot')
    await p.locator('.dlg').getByRole('button', { name: '關閉' }).click()
    await h.host.storage.set('dataSources', before)
    await h.reload()
    await h.show(p, 'w1')
    await p.locator('.proj', { hasText: 'shop' }).waitFor()
    assert.deepEqual((await names()).sort(), was)
  })
  test('tabs stay with their project, and keep what was typed', async () => {
    await node('商店庫').click({ button: 'right' })
    await menu('新增主控台').click()
    await p.locator('.cm-content:visible').click()
    await p.keyboard.insertText('select 41 + 1 as answer')
    assert.deepEqual(await p.locator('.console-ds, select[aria-label=資料來源]:visible').first().locator('option').allInnerTexts(), [
      '舊連線',
      '商店庫'
    ])
    await h.show(p, 'w3')
    await p.locator('.proj', { hasText: 'blog' }).waitFor()
    assert.equal(await p.locator('.tabs:not(.conns) .tab').count(), 0)
    await p.getByText('選一張資料表，或開啟主控台').waitFor()
    await node('部落格庫').click({ button: 'right' })
    await menu('新增主控台').click()
    await p.locator('.cm-content:visible').click()
    await p.keyboard.insertText('select 7')
    assert.equal(await p.locator('.tabs:not(.conns) .tab').count(), 1)
    await h.show(p, 'w1')
    await p.locator('.cm-content:visible', { hasText: 'select 41' }).waitFor()
    assert.equal(await p.locator('.tabs:not(.conns) .tab').count(), 1)
    await p.keyboard.press('Control+Enter')
    await p.locator('.cm-content:visible').click()
    await p.keyboard.press('Control+Enter')
    await p.locator('.grid:visible .c', { hasText: '42' }).waitFor()
    await h.show(p, 'w3')
    await p.locator('.cm-content:visible', { hasText: 'select 7' }).waitFor()
    await p.locator('.tabs:not(.conns) .x').first().click()
    await p.locator('.dlg').getByRole('button', { name: '捨棄並關閉' }).click()
    await p.locator('.tabs:not(.conns) .tab').waitFor({ state: 'detached' })
    await h.show(p, 'w1')
    await p.locator('.grid:visible .c', { hasText: '42' }).waitFor()
    await p.locator('.btn[title=更多執行方式]:visible').click()
    await menu('存成 .sql 檔').click()
    await p.waitForFunction(() => (window as any).saved.at(-1)?.text === 'select 41 + 1 as answer')
  })
  test('closing the others, or all, leaves the tabs of other projects alone', async () => {
    await h.show(p, 'w3')
    await p.locator('.proj', { hasText: 'blog' }).waitFor()
    for (const _ of [1, 2, 3]) {
      await node('部落格庫').click({ button: 'right' })
      await menu('新增主控台').click()
    }
    await p.locator('.tabs:not(.conns) .tab').first().click({ button: 'right' })
    await menu('關閉其他').click()
    await p.waitForFunction(() => document.querySelectorAll('.tabs:not(.conns) .tab').length === 1)
    await p.locator('.tabs:not(.conns) .tab').first().click({ button: 'right' })
    await menu('全部關閉').click()
    await p.locator('.tabs:not(.conns) .tab').waitFor({ state: 'detached' })
    await h.show(p, 'w1')
    await p.locator('.grid:visible .c', { hasText: '42' }).waitFor()
    await p.locator('.cm-content:visible', { hasText: 'select 41' }).waitFor()
  })
  test('several projects, one, or all of them', async () => {
    const item = (x: string) => p.locator('.menu button', { hasText: x }),
      belongs = p.getByRole('group', { name: '屬於' }),
      box = (x: string) => belongs.getByLabel(x, { exact: true }),
      settings = async (name: string) => {
        await node(name).click({ button: 'right' })
        await menu('設定').click()
        await p.locator('.dlg').getByRole('button', { name: '進階' }).click()
      },
      save = async () => {
        await p.locator('.dlg').getByRole('button', { name: '儲存' }).click()
        await p.locator('.dlg').waitFor({ state: 'detached' })
      },
      saved = (name: string) =>
        (h.host.data.get('dataSources') as any[]).find((x) => x.name === name).projects?.map((x: any) => x.name) as string[] | undefined
    await node('舊連線').click({ button: 'right' })
    assert.deepEqual([await item('從專案').count(), await item('改為所有專案').count()], [0, 0])
    await menu('移到專案「shop」').click()
    await h.show(p, 'w3')
    await node('舊連線').waitFor({ state: 'detached' })
    assert.deepEqual(await names(), ['部落格庫'], 'nothing of another project is in the explorer')
    // Into a second project, from the list of the others.
    const others = async () => {
      await p.locator('.side .btn[title=更多]').click()
      await menu('加入其他專案的連線').click()
    }
    await others()
    const rows = p.locator('.dlg tr')
    assert.deepEqual((await rows.locator('td:nth-child(2)').allInnerTexts()).sort(), ['商店庫\nshop', '舊連線\nshop'].sort())
    await shot(p, 'projects-others')
    await rows.filter({ hasText: '商店庫' }).getByRole('button', { name: '加入' }).click()
    await rows.filter({ hasText: '商店庫' }).waitFor({ state: 'detached' })
    await p.locator('.dlg').getByRole('button', { name: '關閉' }).click()
    await p.locator('.node[aria-level="1"]', { hasText: '商店庫' }).filter({ hasText: '2 個專案' }).waitFor()
    assert.deepEqual(saved('商店庫'), ['shop', 'blog'])
    assert.deepEqual((await names()).sort(), ['商店庫', '部落格庫'].sort())
    await h.show(p, 'w1')
    await node('舊連線').waitFor()
    assert.deepEqual((await names()).sort(), ['商店庫', '舊連線'].sort(), 'it is still there in the first')
    await node('商店庫').click({ button: 'right' })
    await menu('從專案「shop」移除').click()
    await node('商店庫').waitFor({ state: 'detached' })
    assert.deepEqual(saved('商店庫'), ['blog'])
    // The settings list every project Orca has, and never leave a source without one by accident.
    await h.show(p, 'w3')
    await node('商店庫').waitFor()
    await settings('商店庫')
    assert.deepEqual(await belongs.locator('label').allInnerTexts(), ['所有專案共用', 'blog', 'shop'])
    assert.deepEqual([await box('blog').isChecked(), await box('blog').isDisabled(), await box('shop').isChecked()], [true, true, false])
    await box('shop').check()
    await shot(p, 'projects-several')
    await box('blog').uncheck()
    assert.ok(await box('shop').isDisabled())
    await save()
    await node('商店庫').waitFor({ state: 'detached' })
    assert.deepEqual(saved('商店庫'), ['shop'])
    await h.show(p, 'w1')
    await settings('商店庫')
    await box('所有專案共用').check()
    assert.deepEqual([await box('所有專案共用').isDisabled(), await box('shop').isChecked()], [true, false])
    await save()
    await p.locator('.node', { hasText: '商店庫' }).filter({ hasText: '所有專案' }).waitFor()
    assert.equal(saved('商店庫'), undefined)
    // One whose project is no longer in Orca is still within reach.
    const list = h.host.data.get('dataSources') as any[]
    await h.host.storage.set('dataSources', [
      ...list,
      { ...list.find((x) => x.name === '商店庫'), id: 'far', name: '遠方', projects: [{ key: 'x', name: 'gone' }] }
    ])
    await h.reload()
    await h.show(p, 'w3')
    await p.waitForTimeout(200)
    await h.show(p, 'w1')
    await node('商店庫').waitFor()
    assert.equal(await node('遠方').count(), 0)
    await others()
    await rows.filter({ hasText: '遠方' }).getByRole('button', { name: '加入' }).click()
    await p.locator('.dlg').getByRole('button', { name: '關閉' }).click()
    await node('遠方').click({ button: 'right' })
    await menu('移除…').click()
    await p.locator('.dlg').getByRole('button', { name: '移除' }).click()
    await node('遠方').waitFor({ state: 'detached' })
    await settings('商店庫')
    await box('blog').check()
    await save()
    await node('商店庫').waitFor({ state: 'detached' })
    assert.deepEqual(await names(), ['舊連線'])
  })
  test('the databases of a connection are listed, and several can be chosen', async () => {
    const db = await connect({ kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } }),
      dlg = p.locator('.dlg'),
      group = p.getByRole('group', { name: '顯示的資料庫' }),
      box = (x: string) => group.getByLabel(new RegExp(`^${x}`)),
      // The list is read again after a change, and is empty meanwhile.
      shows = async (want: string[]) => {
        const now = async () => (await p.locator('.node[aria-level="2"] .nm').allInnerTexts()).filter((x) => x.startsWith('odbt_'))
        // Right, and still right a moment later: it may be read again just after it was there.
        let last: string[] = []
        for (let n = 0, same = 0; n < 50 && same < 3; n++) {
          last = await now()
          same = String(last) === String(want) ? same + 1 : 0
          await p.waitForTimeout(100)
        }
        assert.deepEqual(last, want)
      }
    try {
      for (const n of ['odbt_one', 'odbt_three', 'odbt_two']) ok(await db.run(`create database if not exists ${n}`))
      await p.locator('.side .btn[title=新增資料來源]').click()
      await p.getByLabel('連線網址').fill(`mysql://root:${PW}@${at('mysql', 3306).host}:${at('mysql', 3306).port}/odbt_one`)
      await p.locator('.dlg label:text-is("名稱") + input').fill('多庫')
      // Before it is saved.
      await dlg.getByText('所有資料庫').waitFor()
      await dlg.getByRole('button', { name: '選擇資料庫' }).click()
      await group.waitFor()
      assert.deepEqual([await box('所有資料庫').isChecked(), await box('所有資料庫').isDisabled()], [true, true])
      await box('odbt_three').check()
      assert.deepEqual([await box('odbt_one').isChecked(), await box('odbt_one').isDisabled()], [true, true], 'the default one stays')
      await shot(p, 'databases-settings')
      await dlg.getByRole('button', { name: '儲存' }).click()
      await dlg.waitFor({ state: 'detached' })
      await node('多庫').click()
      await node('odbt_three').waitFor()
      await shows(['odbt_one', 'odbt_three'])
      // And from the menu.
      await node('多庫').click({ button: 'right' })
      await menu('選擇資料庫').click()
      await box('odbt_two').check()
      await box('odbt_three').uncheck()
      await shot(p, 'databases-menu')
      await dlg.getByRole('button', { name: '儲存' }).click()
      await node('odbt_two').waitFor()
      await shows(['odbt_one', 'odbt_two'])
      await node('多庫').click({ button: 'right' })
      await menu('設定').click()
      await dlg.locator('.cut', { hasText: 'odbt_two' }).waitFor()
      await dlg.getByRole('button', { name: '選擇資料庫' }).click()
      await box('所有資料庫').check()
      await dlg.getByRole('button', { name: '儲存' }).click()
      await dlg.waitFor({ state: 'detached' })
      await node('odbt_three').waitFor()
      await shows(['odbt_one', 'odbt_three', 'odbt_two'])
      await node('多庫').click({ button: 'right' })
      await menu('移除…').click()
      await dlg.getByRole('button', { name: '移除' }).click()
      await node('多庫').waitFor({ state: 'detached' })
    } finally {
      for (const n of ['odbt_one', 'odbt_three', 'odbt_two']) await db.run(`drop database if exists ${n}`)
      await db.service.stop()
    }
  })
  test('databases above the schemas are chosen too, also where one is named', async () => {
    const db = await connect({ kind: 'postgres', ...pg, user: 'postgres' })
    try {
      await db.run('drop database if exists odbt_two')
      ok(await db.run('create database odbt_two'))
      await add('兩層')
      await node('兩層').click()
      await node('public').waitFor()
      await node('兩層').click({ button: 'right' })
      await menu('選擇資料庫').click()
      const group = p.getByRole('group', { name: '顯示的資料庫' })
      await group.getByLabel('odbt_two').check()
      await p.locator('.dlg').getByRole('button', { name: '儲存' }).click()
      await node('odbt_two').waitFor()
      assert.deepEqual(await p.locator('.node[aria-level="2"] .nm').allInnerTexts(), ['odbt_two', 'postgres'])
      await node('odbt_two').click()
      await node('public').waitFor()
      await node('兩層').click({ button: 'right' })
      await menu('移除…').click()
      await p.locator('.dlg').getByRole('button', { name: '移除' }).click()
      await node('兩層').waitFor({ state: 'detached' })
    } finally {
      await db.run('drop database if exists odbt_two with (force)')
      await db.service.stop()
    }
  })
  test('the bar connects, disconnects and opens the settings of the connection that is picked', async () => {
    const button = (x: string) => p.locator(`.side .bar .btn[title=${x}]`),
      row = p.locator('.node[aria-level="1"]', { hasText: '按鈕' })
    await add('按鈕')
    await node('按鈕').click()
    await node('public').click()
    assert.equal(await button('連線').isDisabled(), true, 'only with a connection picked')
    await node('按鈕').click()
    await button('中斷連線').click()
    await button('連線').waitFor()
    assert.deepEqual([await row.locator('.live').count(), await row.getAttribute('aria-expanded')], [0, 'false'])
    await shot(p, 'bar-off')
    await button('連線').click()
    await row.locator('.live').waitFor()
    await node('public').waitFor()
    await button('中斷連線').waitFor()
    await shot(p, 'bar-on')
    await button('設定').click()
    assert.equal(await p.locator('.dlg label:text-is("名稱") + input').inputValue(), '按鈕')
    await p.locator('.dlg').getByRole('button', { name: '取消' }).click()
    await node('按鈕').click({ button: 'right' })
    await menu('中斷連線').click()
    await button('連線').waitFor()
    await node('按鈕').click({ button: 'right' })
    await menu('移除…').click()
    await p.locator('.dlg').getByRole('button', { name: '移除' }).click()
    await node('按鈕').waitFor({ state: 'detached' })
  })
  test('a colour is behind the icon and moves nothing', async () => {
    const left = (part: string) =>
        p
          .locator('.node[aria-level="1"]', { hasText: '舊連線' })
          .locator(part)
          .evaluate((e) => e.getBoundingClientRect().x),
      at = async () => [await left('.tw'), await left('svg.i >> nth=1'), await left('.nm')]
    const before = await at()
    await node('舊連線').click({ button: 'right' })
    await menu('設定').click()
    await p.locator('.dlg').getByRole('button', { name: '進階' }).click()
    await p.locator('.dlg').getByRole('button', { name: '#d64545' }).click()
    await p.getByLabel('只允許查詢，擋下所有寫入').check()
    await p.locator('.dlg').getByRole('button', { name: '儲存' }).click()
    await p.locator('.node .tint').waitFor()
    assert.deepEqual(await at(), before)
    assert.equal(await p.locator('.node .tint').evaluate((e) => getComputedStyle(e).backgroundColor), 'rgb(214, 69, 69)')
    assert.equal(await p.locator('.node[aria-level="1"]', { hasText: '舊連線' }).locator('.nt').innerText(), 'PostgreSQL · RO')
    await shot(p, 'projects-colour')
  })
  test('the settings of a saved connection show its URL', async () => {
    const field = p.getByLabel('連線網址'),
      dlg = p.locator('.dlg')
    await node('舊連線').click({ button: 'right' })
    await menu('設定').click()
    assert.equal(await field.inputValue(), 'postgresql://me@old.example.com:5432/app?sslmode=require')
    await shot(p, 'projects-url')
    await dlg.getByRole('button', { name: '複製', exact: true }).click()
    await p.locator('.toast', { hasText: '不含密碼' }).waitFor()
    assert.equal(await copied(), 'postgresql://me@old.example.com:5432/app?sslmode=require')
    await dlg.locator('input[type=password]').fill('p@ss')
    await dlg.locator('label:text-is("使用者") + input').fill('you')
    assert.equal(await field.inputValue(), 'postgresql://you@old.example.com:5432/app?sslmode=require')
    await dlg.getByRole('button', { name: '複製', exact: true }).click()
    await p.waitForFunction(() => (window as any).clip === 'postgresql://you@old.example.com:5432/app?sslmode=require')
    assert.equal(await dlg.getByRole('button', { name: '含密碼' }).count(), 0)
    // A URL put there fills the fields, and what is not about the server stays.
    await field.fill(`mysql://root:x@db.example.com:3307/shop`)
    await field.blur()
    assert.equal(await dlg.locator('select').first().inputValue(), 'mysql')
    assert.equal(await field.inputValue(), 'mysql://root@db.example.com:3307/shop')
    await dlg.getByRole('button', { name: '儲存' }).click()
    await dlg.waitFor({ state: 'detached' })
    const s = (h.host.data.get('dataSources') as any[]).find((x) => x.id === 'old')
    assert.deepEqual([s.name, s.kind, s.projects.map((x: any) => x.name)], ['舊連線', 'mysql', ['shop']])
    await node('舊連線').click({ button: 'right' })
    await menu('複製連線網址').click()
    await p.waitForFunction(() => (window as any).clip === 'mysql://root@db.example.com:3307/shop')
  })
  test('changing the URL keeps what a URL cannot say', async () => {
    const list = h.host.data.get('dataSources') as any[],
      was = {
        id: 'full',
        name: '完整',
        kind: 'postgres',
        host: 'db',
        port: 5432,
        database: 'a',
        user: 'me',
        color: '#d64545',
        readOnly: true,
        ssl: { mode: 'verify', ca: '/ca.pem' },
        ssh: { enabled: true, host: 'bastion', port: 22, user: 'x', auth: 'key', ignoreHostKey: true },
        options: { sslpassword: '••••••', application_name: 'x' },
        projects: list.find((x) => x.id === 'old').projects
      }
    await h.host.storage.set('dataSources', [...list, was])
    await h.host.secrets.set('full.options', JSON.stringify({ sslpassword: 's3' }))
    await h.reload()
    await h.show(p, 'w3')
    await p.waitForTimeout(200)
    await h.show(p, 'w1')
    await node('完整').click({ button: 'right' })
    await menu('設定').click()
    const field = p.getByLabel('連線網址'),
      dlg = p.locator('.dlg'),
      url = await field.inputValue()
    assert.equal(url, 'postgresql://me@db:5432/a?application_name=x&sslmode=verify-full')
    const hint = dlg.getByLabel('網址不含 SSH')
    assert.equal(await dlg.locator('.hint-text').count(), 0)
    await hint.hover()
    await dlg.locator('.hint-text', { hasText: '網址不含 SSH' }).waitFor()
    await dlg.getByRole('button', { name: 'SSL / SSH' }).click()
    await dlg.getByLabel('不核對 SSH 主機').focus()
    await dlg.locator('.hint-text', { hasText: '正式環境請勿使用' }).waitFor()
    await shot(p, 'hint')
    await dlg.getByRole('button', { name: '一般' }).click()
    await field.fill(url.replace('/a?', '/b?'))
    await field.blur()
    await dlg.getByRole('button', { name: '儲存' }).click()
    await dlg.waitFor({ state: 'detached' })
    assert.deepEqual(
      (h.host.data.get('dataSources') as any[]).find((x) => x.id === 'full'),
      { ...was, database: 'b' }
    )
    assert.equal(h.host.secretData.get('full.options'), JSON.stringify({ sslpassword: 's3' }))
  })
  test('a token that was only typed is not in the URL, and a driver of your own stays', async () => {
    const list = h.host.data.get('dataSources') as any[],
      projects = list.find((x) => x.id === 'old').projects
    const ks = {
        id: 'ks',
        name: 'KS',
        kind: 'keyspaces',
        host: 'cassandra.eu-west-1.amazonaws.com',
        port: 9142,
        user: 'AKIAIOSFODNN7EXAMPLE',
        aws: { auth: 'key' },
        ssl: { mode: 'verify' },
        projects
      },
      own = {
        id: 'own',
        name: '自訂',
        kind: 'jdbc',
        jdbc: { preset: 'custom', url: 'jdbc:foo://h/a', jars: '/x/foo.jar', driverClass: 'foo.Driver', java: '/j' },
        projects
      }
    await h.host.storage.set('dataSources', [...list, ks, own])
    await h.reload()
    await h.show(p, 'w3')
    await p.waitForTimeout(200)
    await h.show(p, 'w1')
    await node('KS').click({ button: 'right' })
    await menu('設定').click()
    const field = p.getByLabel('連線網址'),
      dlg = p.locator('.dlg')
    await dlg.getByRole('button', { name: '進階' }).click()
    await dlg.locator('textarea').last().fill('sessionToken=NEWTOKEN\nconsistency=one')
    await dlg.getByRole('button', { name: '一般' }).click()
    const url = 'cassandra://AKIAIOSFODNN7EXAMPLE@cassandra.eu-west-1.amazonaws.com:9142/?consistency=one'
    assert.equal(await field.inputValue(), url)
    await dlg.getByRole('button', { name: '複製', exact: true }).click()
    await p.waitForFunction((x) => (window as any).clip === x, url)
    await field.fill(url.replace('9142/', '9142/shop'))
    await field.blur()
    await dlg.getByRole('button', { name: '儲存' }).click()
    await dlg.waitFor({ state: 'detached' })
    assert.equal(h.host.secretData.get('ks.options'), JSON.stringify({ sessionToken: 'NEWTOKEN' }))
    assert.equal((h.host.data.get('dataSources') as any[]).find((x) => x.id === 'ks').database, 'shop')
    await node('自訂').click({ button: 'right' })
    await menu('設定').click()
    await field.fill('jdbc:foo://h/b')
    await field.blur()
    await dlg.getByRole('button', { name: '儲存' }).click()
    await dlg.waitFor({ state: 'detached' })
    assert.deepEqual((h.host.data.get('dataSources') as any[]).find((x) => x.id === 'own').jdbc, { ...own.jdbc, url: 'jdbc:foo://h/b' })
  })
  test('nothing was logged as an error', () => {
    assert.deepEqual(h.problems, [])
    assert.deepEqual(h.logs, [])
  })
})
