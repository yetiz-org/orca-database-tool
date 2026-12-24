import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { Page } from 'playwright-core'
import type { DataSource } from '../../src/shared/types.ts'
import { open } from './harness.ts'

const SHOTS = process.env['ODBT_SHOTS']
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const shot = (p: Page, name: string) => (SHOTS ? p.screenshot({ path: `${SHOTS}/${name}.png` }) : undefined)

describe('connections kept in a synced folder', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof open>>, p: Page, dir: string, box: string
  const node = (name: string) => p.locator('.node', { has: p.locator('.nm', { hasText: new RegExp(`^${name}$`) }) }).first(),
    dlg = () => p.locator('.dlg').last(),
    press = (name: string) => dlg().getByRole('button', { name, exact: true }).click(),
    file = (id: string) => join(box, `${id}.json`),
    json = async (id: string) => JSON.parse(await readFile(file(id), 'utf8')),
    names = () => p.locator('.node[aria-level="1"] .nm').allInnerTexts(),
    place = async () => {
      await p.locator('.btn[title=更多]').first().click()
      await p.getByRole('menuitem', { name: '連線存放位置…' }).click()
    },
    pg = (id: string, more: Partial<DataSource> = {}): DataSource => ({
      id,
      name: id,
      kind: 'postgres',
      host: `${id}.example.com`,
      port: 5432,
      ...more
    }),
    /** As another computer would, by way of the sync program. */
    arrives = async (s: DataSource, more: object = {}, name = s.id) => {
      await writeFile(join(box, `${name}.tmp`), JSON.stringify({ source: s, order: 5, ...more }))
      await rename(join(box, `${name}.tmp`), join(box, `${name}.json`))
    }
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'odbt-'))
    box = join(dir, 'Sync', 'orca-database-tool')
    await mkdir(join(dir, 'Sync'))
    h = await open()
    await h.host.storage.set('dataSources', [pg('one'), pg('two', { projects: [{ key: 'p1', name: 'shop' }] })])
    await h.host.storage.set('centre', false)
    await h.reload()
    p = await h.page('panel', { width: 420 })
    await h.show(p, 'w1')
    await node('two').waitFor()
  })
  after(async () => {
    await shot(p, 'shared-last')
    await h.close()
    await rm(dir, { recursive: true, force: true })
  })

  test('the folder is picked by its path, and the connections go there', async () => {
    await place()
    assert.match(await dlg().innerText(), /目前只存在這台電腦的 Orca 裡/)
    const go = dlg().getByRole('button', { name: '使用這個資料夾' }),
      input = dlg().getByLabel('資料夾')
    assert.ok(await go.isDisabled())
    await input.fill('Sync')
    await dlg().getByText('請輸入完整路徑').waitFor()
    await input.fill(join(dir, 'S'))
    await dlg().getByText('沒有這個資料夾').waitFor()
    assert.ok(await go.isDisabled())
    assert.deepEqual(
      await dlg()
        .locator('datalist option')
        .evaluateAll((l) => l.map((o) => (o as HTMLOptionElement).value)),
      [join(dir, 'Sync')]
    )
    await input.fill(join(dir, 'Sync'))
    await dlg().getByText('放進這台電腦的 2 個連線').waitFor()
    await shot(p, 'shared-place')
    await go.click()
    await p.locator('.dlg').waitFor({ state: 'detached' })
    assert.deepEqual((await readdir(box)).sort(), ['database-tool.json', 'one.json', 'two.json'])
    assert.equal(await p.locator('.note').count(), 0)
  })
  test('what another computer adds and changes shows up, and does not undo what is typed here', async () => {
    await node('one').click()
    await p.locator('.btn[title=設定]').click()
    const field = (l: string) => p.locator(`.edit:not([hidden]) label:text-is("${l}") + input`)
    await field('名稱').fill('mine')
    await arrives(pg('one', { host: 'moved.example.com' }), { order: 1 })
    await arrives(pg('three'), { password: true })
    await p.locator('.ent', { hasText: 'three' }).waitFor()
    await p.waitForFunction(() => [...document.querySelectorAll('input')].some((i) => i.value === 'moved.example.com'))
    assert.equal(await field('名稱').inputValue(), 'mine')
    await press('儲存')
    await node('mine').waitFor()
    const { source } = await json('one')
    assert.deepEqual([source.name, source.host], ['mine', 'moved.example.com'])
    // It has a password, but not on this computer.
    await node('three').dblclick()
    await p.getByText('這台電腦還沒有這個連線的密碼').first().waitFor()
  })
  test('a setting inside a part that was changed here too arrives as well', async () => {
    const ssh = { enabled: true, host: 'jump1', port: 22, user: 'u', auth: 'agent' as const }
    await arrives(pg('tunnel', { ssh, options: { a: '1' } }))
    await node('tunnel').click()
    await p.locator('.btn[title=設定]').click()
    await p.locator('.edit:not([hidden])').getByRole('button', { name: 'SSL / SSH' }).click()
    const user = p.locator('.edit:not([hidden]) input').filter({ visible: true })
    const at = async (v: string) => {
      for (const i of await user.all()) if ((await i.inputValue()) === v) return i
      return undefined
    }
    await (await at('u'))!.fill('me')
    await arrives(pg('tunnel', { ssh: { ...ssh, host: 'jump2' }, options: { a: '1', b: '2' } }))
    await p.waitForFunction(() => [...document.querySelectorAll('input')].some((i) => i.value === 'jump2'))
    await press('儲存')
    await p.locator('.dlg').waitFor({ state: 'detached' })
    const { source } = await json('tunnel')
    assert.deepEqual([source.ssh.host, source.ssh.user, source.options], ['jump2', 'me', { a: '1', b: '2' }])
    await rm(file('tunnel'))
    await node('tunnel').waitFor({ state: 'detached' })
  })
  test('two versions of one connection are shown side by side', async () => {
    await arrives(pg('two', { host: 'copy.example.com', color: '#f00' }), {}, 'two.sync-conflict-1')
    await writeFile(file('broken'), '{')
    await p.getByText('有 2 個連線檔需要處理').waitFor()
    await shot(p, 'shared-notes')
    await p.getByRole('button', { name: '檢視…' }).click()
    const row = dlg().locator('tr', { hasText: '主機' })
    await row.waitFor()
    assert.deepEqual(await row.locator('td').allInnerTexts(), ['主機', 'two.example.com', 'copy.example.com'])
    assert.deepEqual(await dlg().locator('tr', { hasText: '專案' }).locator('td').allInnerTexts(), ['專案', 'shop', '—'])
    await shot(p, 'shared-odd')
    await press('改用另一份')
    await row.waitFor({ state: 'detached' })
    assert.equal((await json('two')).source.host, 'copy.example.com')
    assert.match(await dlg().innerText(), /讀不到這個檔案的內容/)
    await rm(file('broken'))
    await dlg().getByText('都處理好了').waitFor()
    await press('關閉')
    await p.locator('.note').waitFor({ state: 'detached' })
  })
  test('a project of the same name on another computer is asked about', async () => {
    await arrives(pg('four', { projects: [{ key: 'elsewhere', name: 'Shop' }] }))
    await p.getByText('另一台電腦的專案「Shop」有 1 個連線').waitFor()
    assert.ok(!(await names()).includes('four'))
    await shot(p, 'shared-twin')
    await p.getByRole('button', { name: '是', exact: true }).click()
    await node('four').waitFor()
    assert.equal(await p.locator('.note').count(), 0)
  })
  test('while the folder is away the connections stay, and nothing can be changed', async () => {
    // The page of all connections has the way there too.
    await p.locator('.btn[title=設定]').click()
    await p.locator('.mgr .btn[title="連線存放位置…"]').click()
    await dlg().getByText(`目前存在 ${box}`).waitFor()
    await press('取消')
    await press('取消')
    await rename(box, box + '-away')
    await p.getByText('找不到存放連線的資料夾').waitFor()
    await shot(p, 'shared-away')
    assert.deepEqual((await names()).sort(), ['four', 'mine', 'three', 'two'].sort())
    await p.getByRole('button', { name: '存放位置…' }).click()
    await press('改回只存在 Orca')
    await p.locator('.note').waitFor({ state: 'detached' })
    assert.deepEqual((await names()).sort(), ['four', 'mine', 'three', 'two'].sort())
    assert.deepEqual(h.problems, [])
  })
})
