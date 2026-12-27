import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import type { Page } from 'playwright-core'
import { PW, at, connect, ok } from '../db/env.ts'
import { LANGUAGES, type Language, WORDS } from '../../src/ui/i18n.ts'
import { open } from './harness.ts'

const SHOTS = process.env['ODBT_SHOTS']
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const MY = { kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } } as const
const ja = WORDS.ja!

describe('the language of the interface', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof open>>, my: Awaited<ReturnType<typeof connect>>
  const lang = (p: Page) => p.evaluate(() => document.documentElement.lang),
    node = (q: Page, name: string) => q.locator('.node', { has: q.locator('.nm', { hasText: new RegExp(`^${name}$`) }) }).first()
  /** Its button and its entry are the same place in every language. */
  const choose = async (p: Page, name: RegExp) => {
    await p.locator('.side .bar button').last().click()
    await p.locator('.menu > button[aria-haspopup]').last().click()
    await p.locator('.menu .menu').getByRole('menuitemradio', { name }).click()
  }
  before(async () => {
    my = await connect(MY)
    ok(
      await my.run(
        'drop database if exists uc_l; create database uc_l; create table uc_l.t(id int primary key, n varchar(20)); insert into uc_l.t values (1, "a"), (2, "b")'
      )
    )
    h = await open()
    await h.host.storage.set('dataSources', [{ id: 'a', name: 'Shop', ...MY }])
    await h.host.secrets.set('a.password', PW)
    await h.reload()
  })
  after(async () => {
    await h.close()
    await my.run('drop database if exists uc_l')
    await my.service.stop()
  })
  test('is the one of Orca, whatever the system has, and English where there is none', async () => {
    const l: [string, Language][] = [
      ['en', 'en'],
      ['nl', 'en'],
      ['zh-TW', 'zh-Hant'],
      ...Object.keys(LANGUAGES).map((x): [string, Language] => [x, x as Language])
    ]
    for (const [orca, want] of l) {
      const p = await h.page('panel', { width: 340, height: 700, locale: orca })
      const title = want === 'en' ? 'New data source' : want === 'zh-Hant' ? '新增資料來源' : WORDS[want]!['New data source']!
      await p.locator(`button[title="${title}"]`).waitFor()
      assert.equal(await lang(p), want)
      if (SHOTS) {
        await node(p, 'Shop').click({ button: 'right' })
        await p.screenshot({ path: `${SHOTS}/language-${want}.png` })
      }
      await p.close()
    }
  })
  test('can be another than the one of Orca, on every page at once, and nothing that was typed is lost', async () => {
    const side = await h.page('panel', { width: 340, height: 700, locale: 'en' }),
      p = await h.page('workbench', { locale: 'en' })
    await node(p, 'Shop').dblclick()
    await node(p, 'uc_l').click()
    await node(p, 'Tables').click()
    await node(p, 't').dblclick()
    const cell = p.locator('.col[role=tabpanel]:visible .grid .r').nth(1).locator('.c').nth(1)
    await cell.dblclick()
    await p.keyboard.type('changed')
    await p.keyboard.press('Enter')
    await p.getByRole('button', { name: 'Submit 1' }).waitFor()

    await choose(side, /^日本語$/)
    await side.locator(`button[title="${ja['New data source']}"]`).waitFor()
    await p.getByRole('button', { name: ja['Submit {0}']!.replace('{0}', '1') }).waitFor()
    assert.equal(await lang(p), 'ja')
    assert.match(await cell.innerText(), /changed/)
    assert.equal(await p.getByRole('button', { name: 'Submit 1' }).count(), 0)
    assert.ok(await node(p, ja['Tables']!).isVisible())

    // What is typed in a console, and what the editor says itself.
    await p.locator(`button[title="${ja['New console']}"]`).click()
    await p.locator('.cm-content:visible').click()
    await p.keyboard.type('select 42')
    await choose(p, /^Deutsch$/)
    await p.locator(`button[title="${WORDS.de!['New data source']}"]`).waitFor()
    assert.match(await p.locator('.cm-content:visible').innerText(), /select 42/)
    await p.locator('.cm-content:visible').click()
    await p.keyboard.press('ControlOrMeta+f')
    assert.equal(await p.locator('.cm-search input[name=search]').getAttribute('placeholder'), WORDS.de!['Find'])

    // It is still the one after Orca was started again.
    await h.reload()
    const later = await h.page('panel', { width: 340, height: 700, locale: 'en' })
    await later.locator(`button[title="${WORDS.de!['New data source']}"]`).waitFor()
    await later.locator('.side .bar button').last().click()
    await later.locator('.menu > button[aria-haspopup]').last().click()
    await later.getByRole('menuitemradio', { name: 'Deutsch', checked: true }).waitFor()
    assert.equal(await later.getByRole('menuitemradio', { checked: true }).count(), 1)
    await later.keyboard.press('Escape')
    await later.keyboard.press('Escape')
    await choose(later, / · English$/)
    await later.locator('button[title="New data source"]').waitFor()
    await p.locator('button[title="New data source"]').waitFor()
    await side.locator('button[title="New data source"]').waitFor()
    assert.equal(await lang(side), 'en')
    assert.equal(await h.host.storage.get('language'), null)
    assert.deepEqual(h.problems, [])
  })
  test('leaves what was typed in an open dialog, and does with it what it shows', async () => {
    const p = await h.page('workbench', { locale: 'en' }),
      over = p.locator('.over').last(),
      go = over.locator('footer .btn').last(),
      /** From another page, as the menu cannot be reached behind a dialog. */
      turn = async (to: Language) => {
        await p.evaluate((l) => (window as any).orca.plugin.request('rpc', { m: 'language.set', p: JSON.stringify({ language: l }) }), to)
        await p.waitForFunction((l) => document.documentElement.lang === l, to)
      },
      rows = async (t: string) => (await my.rows(`select id from uc_l.${t} order by id`)).map((r) => String(r[0])).join(),
      run = async (sql: string) => {
        await p.locator('.cm-content:visible').click()
        await p.keyboard.press('ControlOrMeta+a')
        await p.keyboard.type(sql)
        await p.keyboard.press('ControlOrMeta+Enter')
      }
    await node(p, 'Shop').click()
    await node(p, 'uc_l').waitFor()

    // The values of a statement: the last ones are remembered, and must not come back.
    await p.locator('.side .bar button').nth(1).click()
    await run('select id from uc_l.t where id = :pid')
    await over.locator('input').fill('1')
    await go.click()
    await p.locator('.col[role=tabpanel]:visible .grid .c', { hasText: /^1$/ }).waitFor()
    await run('delete from uc_l.t where id = :pid')
    await over.locator('input').fill('2')
    await turn('de')
    await over.getByText(WORDS.de!['Parameters']!, { exact: true }).waitFor()
    assert.equal(await over.locator('input').inputValue(), '2')
    await go.click()
    await over.locator('pre', { hasText: 'id = 2' }).waitFor()
    await go.click()
    await p.waitForFunction(() => !document.querySelector('.over'))
    for (let n = 0; n < 50 && (await rows('t')) !== '1'; n++) await p.waitForTimeout(100)
    assert.equal(await rows('t'), '1')

    // What the database says itself stays, also where it says what the plugin could have said.
    await run("signal sqlstate '45000' set message_text = 'Enter a name'")
    if (await over.locator('footer').count()) await go.click()
    await p.locator('.bad-t', { hasText: /^Enter a name$/ }).waitFor()

    // Reading more of a result runs the query again, and that may fail in the words of the database.
    ok(
      await my.run(
        'drop function if exists uc_l.f; create table uc_l.many(id int primary key); insert into uc_l.many with recursive s(n) as (select 1 union all select n + 1 from s where n < 900) select n from s'
      )
    )
    await run('select id from uc_l.many')
    await p.locator('.col[role=tabpanel]:visible .grid .c', { hasText: /^1$/ }).waitFor()
    ok(
      await my.run(
        "rename table uc_l.many to uc_l.many2; create function uc_l.f() returns int deterministic begin signal sqlstate '45000' set message_text = 'Enter a name'; return 1; end; create view uc_l.many as select uc_l.f() as id from uc_l.many2"
      )
    )
    await p.getByRole('button', { name: /^Bis zu .* laden$/ }).click()
    await p.locator('.toast', { hasText: /^Enter a name$/ }).waitFor()

    // A question for one name.
    await node(p, 'uc_l').click()
    await node(p, WORDS.de!['Tables']!).click()
    await node(p, 't').click({ button: 'right' })
    await p.getByRole('menuitem', { name: WORDS.de!['Rename…']! }).click()
    await over.locator('input').fill('t_new')
    await turn('ja')
    await over.getByRole('button', { name: ja['Cancel']! }).waitFor()
    assert.equal(await over.locator('input').inputValue(), 't_new')
    await go.click()
    await over.locator('pre', { hasText: 't_new' }).waitFor()
    await go.click()
    await node(p, 't_new').waitFor()
    assert.equal(await rows('t_new'), '1')

    // Users: what is not sent is looked at in the SQL.
    await turn('en')
    await node(p, 'Shop').click({ button: 'right' })
    await p.getByRole('menuitem', { name: /^Users/ }).click()
    const pane = p.locator('.col[role=tabpanel]:visible')
    await pane.getByRole('button', { name: 'New user…' }).click()
    await over.locator('input').first().fill('uc_l_one')
    await over.locator('input[type=password]').fill('typed 1')
    await turn('fr')
    assert.equal(await over.locator('input[type=password]').inputValue(), 'typed 1')
    await go.click()
    await over.locator('pre', { hasText: 'uc_l_one' }).waitFor()
    await p.keyboard.press('Escape')
    await turn('en')
    await pane.locator('tr', { hasText: 'root' }).first().click()
    await pane.getByRole('button', { name: 'Change password…' }).click()
    await over.locator('input').fill('typed 2')
    await turn('fr')
    assert.equal(await over.locator('input').inputValue(), 'typed 2')
    await go.click()
    await over.locator('pre', { hasText: /ALTER USER/i }).waitFor()
    await p.keyboard.press('Escape')
    await turn('en')
    await pane.getByRole('button', { name: 'Permissions…' }).click()
    await over.getByLabel('INSERT').check()
    await turn('fr')
    assert.ok(await over.getByLabel('INSERT').isChecked())
    await go.click()
    await over.locator('pre', { hasText: /GRANT SELECT, INSERT/i }).waitFor()
    await p.keyboard.press('Escape')
    await p.evaluate(() => (window as any).orca.plugin.request('rpc', { m: 'language.set', p: '{"language":null}' }))
    assert.deepEqual(h.problems, [])
  })
  test('leaves every button of the settings within reach in a narrow sidebar', async () => {
    for (const l of ['ru', 'fr', 'de'] as const) {
      const p = await h.page('panel', { width: 240, height: 700, locale: l })
      await p.locator('.side .bar button').first().click()
      const all = p.locator('.over footer .btn')
      await all.last().waitFor()
      assert.equal(await all.count(), 4)
      for (const b of await all.all()) {
        const at = (await b.boundingBox())!
        assert.ok(at.x >= 0 && at.x + at.width <= 240, `${l}: ${await b.innerText()} ${JSON.stringify(at)}`)
      }
      assert.ok((await p.locator('.over .form input[placeholder=localhost]').boundingBox())!.width > 60)
      if (SHOTS) await p.screenshot({ path: `${SHOTS}/narrow-${l}.png` })
      await p.close()
    }
  })
})
