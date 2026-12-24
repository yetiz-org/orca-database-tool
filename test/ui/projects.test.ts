import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import type { Page } from 'playwright-core'
import { PW, at } from '../db/env.ts'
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
    await node('部落格庫').waitFor()
    assert.equal((await names()).length, 3, 'with no workspace everything is listed')
    await h.show(p, 'w1')
    await node('部落格庫').waitFor({ state: 'detached' })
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
    assert.equal(await p.locator('.tab').count(), 0)
    await p.getByText('選一張資料表，或開啟主控台').waitFor()
    await node('部落格庫').click({ button: 'right' })
    await menu('新增主控台').click()
    await p.locator('.cm-content:visible').click()
    await p.keyboard.insertText('select 7')
    assert.equal(await p.locator('.tab').count(), 1)
    await h.show(p, 'w1')
    await p.locator('.cm-content:visible', { hasText: 'select 41' }).waitFor()
    assert.equal(await p.locator('.tab').count(), 1)
    await p.keyboard.press('Control+Enter')
    await p.locator('.cm-content:visible').click()
    await p.keyboard.press('Control+Enter')
    await p.locator('.grid:visible .c', { hasText: '42' }).waitFor()
    await h.show(p, 'w3')
    await p.locator('.cm-content:visible', { hasText: 'select 7' }).waitFor()
    await p.locator('.tab .x, .tab button').first().click()
    await p.locator('.tab').waitFor({ state: 'detached' })
    await h.show(p, 'w1')
    await p.locator('.grid:visible .c', { hasText: '42' }).waitFor()
  })
  test('closing the others, or all, leaves the tabs of other projects alone', async () => {
    await h.show(p, 'w3')
    await p.locator('.proj', { hasText: 'blog' }).waitFor()
    for (const _ of [1, 2, 3]) {
      await node('部落格庫').click({ button: 'right' })
      await menu('新增主控台').click()
    }
    await p.locator('.tab').first().click({ button: 'right' })
    await menu('關閉其他').click()
    await p.waitForFunction(() => document.querySelectorAll('.tab').length === 1)
    await p.locator('.tab').first().click({ button: 'right' })
    await menu('全部關閉').click()
    await p.locator('.tab').waitFor({ state: 'detached' })
    await h.show(p, 'w1')
    await p.locator('.grid:visible .c', { hasText: '42' }).waitFor()
    await p.locator('.cm-content:visible', { hasText: 'select 41' }).waitFor()
  })
  test('moving, sharing, and reaching the others', async () => {
    await node('舊連線').click({ button: 'right' })
    await menu('移到專案「shop」').click()
    await h.show(p, 'w3')
    await node('舊連線').waitFor({ state: 'detached' })
    await p.locator('.side .btn[title=更多]').click()
    await menu('顯示其他專案的連線（2）').click()
    await node('shop').click()
    await node('商店庫').waitFor()
    await shot(p, 'projects-others')
    await node('商店庫').click({ button: 'right' })
    await menu('改為所有專案共用').click()
    await p.waitForFunction(() =>
      [...document.querySelectorAll('.node')].some((x) => /商店庫/.test(x.textContent!) && /所有專案/.test(x.textContent!))
    )
    await p.locator('.side .btn[title=更多]').click()
    await menu('隱藏其他專案的連線').click()
    assert.deepEqual((await names()).sort(), ['商店庫', '部落格庫'].sort())
    await node('商店庫').click({ button: 'right' })
    await menu('設定').click()
    await p.locator('.dlg').getByRole('button', { name: '進階' }).click()
    await p.getByLabel('屬於').selectOption({ label: '專案：blog' })
    await p.locator('.dlg').getByRole('button', { name: '儲存' }).click()
    await p.locator('.dlg').waitFor({ state: 'detached' })
    await h.show(p, 'w1')
    await node('商店庫').waitFor({ state: 'detached' })
    assert.deepEqual(await names(), ['舊連線'])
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
    await dlg.getByRole('button', { name: '含密碼' }).click()
    await p.locator('.toast', { hasText: '沒有儲存密碼' }).waitFor()
    await dlg.locator('input[type=password]').fill('p@ss')
    await dlg.locator('label:text-is("使用者") + input').fill('you')
    assert.equal(await field.inputValue(), 'postgresql://you@old.example.com:5432/app?sslmode=require')
    await dlg.getByRole('button', { name: '含密碼' }).click()
    await p.locator('.toast', { hasText: '內含密碼' }).waitFor()
    assert.equal(await copied(), 'postgresql://you:p%40ss@old.example.com:5432/app?sslmode=require')
    // A URL put there fills the fields, and what is not about the server stays.
    await field.fill(`mysql://root:x@db.example.com:3307/shop`)
    await field.blur()
    assert.equal(await dlg.locator('select').first().inputValue(), 'mysql')
    assert.equal(await field.inputValue(), 'mysql://root@db.example.com:3307/shop')
    await dlg.getByRole('button', { name: '儲存' }).click()
    await dlg.waitFor({ state: 'detached' })
    const s = (h.host.data.get('dataSources') as any[]).find((x) => x.id === 'old')
    assert.deepEqual([s.name, s.kind, s.project.name], ['舊連線', 'mysql', 'shop'])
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
        project: list.find((x) => x.id === 'old').project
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
    await dlg.getByText('網址不含 SSH').waitFor()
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
      project = list.find((x) => x.id === 'old').project
    const ks = {
        id: 'ks',
        name: 'KS',
        kind: 'keyspaces',
        host: 'cassandra.eu-west-1.amazonaws.com',
        port: 9142,
        user: 'AKIAIOSFODNN7EXAMPLE',
        aws: { auth: 'key' },
        ssl: { mode: 'verify' },
        project
      },
      own = {
        id: 'own',
        name: '自訂',
        kind: 'jdbc',
        jdbc: { preset: 'custom', url: 'jdbc:foo://h/a', jars: '/x/foo.jar', driverClass: 'foo.Driver', java: '/j' },
        project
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
    await dlg.locator('textarea').fill('sessionToken=NEWTOKEN\nconsistency=one')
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
