import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import type { Page } from 'playwright-core'
import { PW, at, connect, ok } from '../db/env.ts'
import { open } from './harness.ts'

const SHOTS = process.env['ODBT_SHOTS']
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const PG = { kind: 'postgres', ...at('postgres', 5432), user: 'postgres', database: 'postgres' } as const,
  MONGO = { kind: 'mongodb', ...at('mongo', 27017), user: 'root' } as const

describe('columns are offered in the filter and the order of a table', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof open>>, p: Page, pg: Awaited<ReturnType<typeof connect>>, mongo: Awaited<ReturnType<typeof connect>>
  const node = (name: string) => p.locator('.node', { has: p.locator('.nm', { hasText: new RegExp(`^${name}$`) }) }).first(),
    pane = () => p.locator('.col[role=tabpanel]:visible'),
    line = (n: number) => pane().locator('.filter input').nth(n),
    list = () => pane().getByRole('option'),
    names = async () => (await list().allInnerTexts()).map((x) => x.trim()),
    status = (text: RegExp) => pane().locator('.status', { hasText: text }).waitFor(),
    type = async (n: number, text: string) => {
      await line(n).fill('')
      await line(n).pressSequentially(text, { delay: 5 })
    },
    /** What the page asked the database for since the last time. */
    asked = () => sent.splice(0).map((x) => [x.where ?? '', x.orderBy ?? '']),
    sent: { where?: string; orderBy?: string }[] = []
  before(async () => {
    pg = await connect(PG)
    mongo = await connect(MONGO)
    ok(
      await pg.run(`drop schema if exists sug cascade; create schema sug;
      create table sug.logs(id int primary key, log_name varchar(100), category text, "Mixed" int, "欄位" int);
      insert into sug.logs select i, 'n' || i % 3, 'c' || i, i, i from generate_series(1, 30) i;
      create table sug.twins("Id" int, id int, "user" text, user_id text, date int, "current_user" int, "collation" int);
      insert into sug.twins select i, 4 - i, 'a', 'b', 4 - i, 4 - i, 4 - i from generate_series(1, 3) i;
      create table sug.snwit(id int, "Id" int);
      insert into sug.snwit select 4 - i, i from generate_series(1, 3) i;
      create table sug.dated("Date" int, date int, "User" int, "user" int, "Id" int, id int);
      insert into sug.dated select i, 4 - i, i, 4 - i, i, 4 - i from generate_series(1, 3) i;
      create table sug.detad(date int, "Date" int, "user" int, "User" int, id int, "Id" int);
      insert into sug.detad select 4 - i, i, 4 - i, i, 4 - i, i from generate_series(1, 3) i`)
    )
    ok(await mongo.run('db.logs.drop(); db.logs.insertMany([{ _id: 1, log_name: "a", n: 1 }, { _id: 2, log_name: "b", n: 2 }]); db.pairs.drop(); db.pairs.insertMany([{ _id: 1, Name: "a", name: "b" }, { _id: 2, Name: "b", name: "a" }])', { schema: 'sug' }))
    h = await open()
    await h.host.storage.set('dataSources', [
      { id: 'a', name: 'pg', ...PG },
      { id: 'b', name: 'docs', ...MONGO }
    ])
    await h.host.secrets.set('a.password', PW)
    await h.host.secrets.set('b.password', PW)
    await h.reload()
    p = await h.page('workbench', { doc: { text: '' } })
    p.on('request', (x) => {
      const r = x.url().endsWith('/request') ? x.postDataJSON().input : undefined
      if (r?.m === 'data.page') sent.push(JSON.parse(r.p))
    })
    await node('pg').click()
    await node('sug').click()
    await node('資料表').click()
    await node('logs').dblclick()
    await status(/1–30/)
  })
  after(async () => {
    if (SHOTS) await p.screenshot({ path: `${SHOTS}/suggest-last.png` })
    await h.close()
    ok(await pg.run('drop schema if exists sug cascade'))
    ok(await mongo.run('db.logs.drop(); db.pairs.drop()', { schema: 'sug' }))
    await pg.service.stop()
    await mongo.service.stop()
  })
  test('Tab takes a name, Enter runs what is written', async () => {
    await type(0, 'lo')
    assert.deepEqual(await names(), ['log_name'])
    if (SHOTS) await p.screenshot({ path: `${SHOTS}/suggest-where.png` })
    // None is chosen yet.
    assert.equal(await pane().locator('[aria-selected=true]').count(), 0)
    await line(0).press('Tab')
    assert.equal(await line(0).inputValue(), 'log_name')
    assert.equal(await list().count(), 0)
    await status(/1–30/)
    await line(0).pressSequentially(" = 'n1' and id")
    assert.deepEqual(await names(), ['id'])
    await line(0).press('Backspace')
    await line(0).pressSequentially('d < 9')
    asked()
    await line(0).press('Enter')
    await status(/1–3(?!\d)/)
    await type(1, 'id')
    assert.deepEqual(await names(), ['id'])
    await line(1).press('Enter')
    await p.waitForFunction(() => document.querySelector('.hc [aria-label], .hc svg') !== null)
    await status(/1–3(?!\d)/)
    assert.equal(await line(1).inputValue(), 'id')
    assert.equal(await list().count(), 0)
    assert.deepEqual(asked(), [["log_name = 'n1' and id < 9", ''], ["log_name = 'n1' and id < 9", 'id']])
  })
  test('the arrows choose, Tab takes, Escape closes, and it can be undone', async () => {
    await type(1, 'id desc, m')
    assert.deepEqual(await names(), ['Mixed', 'log_name'])
    await line(1).press('ArrowDown')
    await line(1).press('ArrowDown')
    await line(1).press('Tab')
    assert.equal(await line(1).inputValue(), 'id desc, log_name')
    await line(1).press('Control+z')
    assert.equal(await line(1).inputValue(), 'id desc, m')
    await line(1).press('Backspace')
    await line(1).pressSequentially('m')
    // The other way round, and with Enter.
    await line(1).press('ArrowUp')
    asked()
    await line(1).press('Enter')
    assert.equal(await line(1).inputValue(), 'id desc, log_name')
    assert.deepEqual(asked(), [])
    await line(1).press('Control+z')
    await line(1).press('Backspace')
    await line(1).pressSequentially('m')
    await line(1).press('Escape')
    assert.equal(await list().count(), 0)
    assert.equal(await line(1).inputValue(), 'id desc, m')
    await line(1).press('Backspace')
    await line(1).pressSequentially('m')
    await list().first().click()
    // Quoted where the database would not find it otherwise.
    assert.equal(await line(1).inputValue(), 'id desc, "Mixed"')
    assert.equal(await line(1).evaluate((e) => e === document.activeElement), true)
    // Without a list Tab goes on to the next field.
    await line(0).focus()
    await line(0).press('Tab')
    assert.equal(await line(0).evaluate((e) => e === document.activeElement), false)
  })
  test('all of a name in quotes is replaced', async () => {
    await line(1).fill('"mixed"')
    await line(1).press('End')
    await line(1).press('ArrowLeft')
    await line(1).press('Control+ ')
    await line(1).press('Tab')
    assert.equal(await line(1).inputValue(), '"Mixed"')
    // It is there now, so that Tab goes on.
    await line(1).press('End')
    await line(1).press('ArrowLeft')
    await line(1).press('Control+ ')
    await line(1).press('Tab')
    assert.equal(await line(1).evaluate((e) => e === document.activeElement), false)
    await line(1).press('Enter')
    await status(/1–3(?!\d)/)
    assert.equal(await pane().locator('.note.bad-t').count(), 0)
  })
  test('what is typed is checked, and runs all the same', async () => {
    const said = pane().getByRole('status'),
      marks = pane().locator('.filter .mark')
    await line(0).fill("nam = 'n1' and id = null")
    await said.getByText('「logs」沒有「nam」這個欄位').waitFor()
    await said.getByText('與 NULL 比較永遠不成立，請改用 IS NULL').waitFor()
    assert.equal(await marks.count(), 2)
    if (SHOTS) await p.screenshot({ path: `${SHOTS}/suggest-check.png` })
    // Under the name itself.
    const [m, i] = [(await marks.first().boundingBox())!, (await line(0).boundingBox())!]
    assert.ok(Math.abs(m.x - i.x) < 2 && m.width > 10 && m.width < 40, JSON.stringify([m, i]))
    await line(0).press('Enter')
    await pane().locator('.note.bad-t', { hasText: 'nam' }).waitFor()
    assert.equal(await said.count(), 0)
    await line(0).fill("(log_name = 'n1'")
    await said.getByText('括號不成對').waitFor()
    await line(0).fill("log_name = 'n1' and id < 9")
    await p.waitForTimeout(900)
    assert.equal(await marks.count(), 0)
    assert.equal(await said.count(), 0)
    await line(0).press('Enter')
    await status(/1–3(?!\d)/)
  })
  test('they are there without typing, in the middle of a text, and go when it is left', async () => {
    await line(1).fill('')
    await line(1).press('ArrowDown')
    assert.equal(await list().count(), 5)
    if (SHOTS) await p.screenshot({ path: `${SHOTS}/suggest-order.png` })
    await line(0).focus()
    assert.equal(await list().count(), 0)
    await line(0).fill(' = 3')
    await line(0).press('Home')
    await line(0).press('Control+ ')
    assert.equal(await list().count(), 5)
    await line(0).pressSequentially('cat')
    await line(0).press('Tab')
    assert.equal(await line(0).inputValue(), 'category = 3')
    assert.equal(await line(0).evaluate((e: HTMLInputElement) => e.selectionStart), 8)
    // Filters used before stay on the arrow down.
    await line(0).press('ArrowDown')
    await p.locator('.menu button', { hasText: "log_name = 'n1'" }).waitFor()
    assert.equal(await list().count(), 0)
    await p.keyboard.press('Escape')
  })
  test('what an input method writes finds a column, but not each of its steps', async () => {
    await line(0).fill('')
    await line(0).focus()
    const ime = await p.context().newCDPSession(p)
    await ime.send('Input.imeSetComposition', { text: '欄', selectionStart: 1, selectionEnd: 1 })
    assert.equal(await list().count(), 0)
    // The Enter that ends a step belongs to the input method.
    asked()
    await line(0).evaluate((e) => {
      ;(window as any).keys = []
      e.addEventListener('keydown', (k) => (window as any).keys.push([(k as KeyboardEvent).key, (k as KeyboardEvent).isComposing]))
    })
    await line(0).press('Enter')
    assert.deepEqual(await p.evaluate(() => (window as any).keys), [['Enter', true]])
    await p.waitForTimeout(300)
    assert.deepEqual(asked(), [])
    await ime.send('Input.insertText', { text: '欄' })
    assert.deepEqual(await names(), ['欄位'])
    await line(0).press('Tab')
    assert.equal(await line(0).inputValue(), '"欄位"')
  })
  test('Enter sends what is written, whatever the columns are called', async () => {
    const n = 1
    for (const [table, rows] of [
      ['twins', ['3', '1']],
      ['snwit', ['1', '3']]
    ] as const) {
      await node(table).dblclick()
      await status(/1–3(?!\d)/)
      assert.equal(await line(n).inputValue(), '')
      asked()
      // Two columns that differ only in case.
      await type(n, 'id')
      assert.ok((await names()).length >= 2)
      await line(n).press('Enter')
      await p.waitForTimeout(300)
      assert.equal(await line(n).inputValue(), 'id', table)
      assert.deepEqual(asked(), [['', 'id']], table)
      await status(/1–3(?!\d)/)
      const row = pane().locator('.grid .r').first().locator('.c')
      assert.deepEqual([(await row.nth(0).innerText()).trim(), (await row.nth(1).innerText()).trim()], rows)
    }
    await node('twins').dblclick()
    for (const [n, text] of [
      [1, 'date'],
      [0, 'user_id = user'],
      [0, 'Id = 1']
    ] as const) {
      await line(1 - n).fill('')
      await type(n, text)
      await line(n).press('Enter')
      await p.waitForTimeout(300)
      assert.equal(await line(n).inputValue(), text)
      assert.deepEqual(asked(), [n ? ['', text] : [text, '']])
      assert.equal(await pane().locator('.note.bad-t').count(), 0)
    }
    // These would be refused or be something else without quotes.
    await line(0).fill('')
    for (const [typed, name] of [
      ['colla', '"collation"'],
      ['current_u', '"current_user"']
    ] as const) {
      await type(1, typed)
      await line(1).press('Tab')
      assert.equal(await line(1).inputValue(), name)
      await line(1).press('Enter')
      await p.waitForTimeout(300)
      assert.deepEqual(asked(), [['', name]])
      await status(/1–3(?!\d)/)
      assert.equal(await pane().locator('.note.bad-t').count(), 0)
    }
    await node('logs').dblclick()
  })
  test('Tab keeps to the column whose name is all there', async () => {
    for (const table of ['dated', 'detad']) {
      await node(table).dblclick()
      await status(/1–3(?!\d)/)
      const heads = (await pane().locator('.hc').allInnerTexts()).map((x) => x.trim().split(/\s/)[0]!)
      for (const [typed, name, want] of [
        ['date', 'date', '"date"'],
        ['Date', 'date', '"date"'],
        ['"date', 'date', '"date"'],
        ['"Date', 'Date', '"Date"'],
        ['user', 'user', '"user"'],
        ['"User', 'User', '"User"'],
        ['id', 'id', 'id'],
        ['"id', 'id', '"id"'],
        ['"Id', 'Id', '"Id"']
      ] as const) {
        const say = `${table} ${typed}`
        await line(1).fill('')
        await type(1, typed)
        await line(1).press('Tab')
        assert.equal(await line(1).inputValue(), want, say)
        asked()
        await line(1).press('Enter')
        await p.waitForTimeout(300)
        assert.deepEqual(asked(), [['', want]], say)
        // The rows, too, are in the order of that column.
        const at = heads.indexOf(name)
        assert.ok(at >= 0, `${heads}`)
        const l = await pane().locator('.grid .r').evaluateAll((e, n) => e.map((x) => x.querySelectorAll('.c')[n]!.textContent!.trim()), at)
        assert.deepEqual(l.slice(0, 3), ['1', '2', '3'], say)
      }
    }
    await node('logs').dblclick()
  })
  test('MongoDB: fields, in the filter and the sort', async () => {
    await node('docs').click()
    const last = (name: string) => p.locator('.node', { has: p.locator('.nm', { hasText: new RegExp(`^${name}$`) }) }).last()
    await p.locator('.nm', { hasText: /^sug$/ }).nth(1).click()
    await last('集合').click()
    await p.locator('.nm', { hasText: /^logs$/ }).nth(1).dblclick()
    await status(/1–2/)
    await type(0, '{ lo')
    assert.deepEqual(await names(), ['log_name'])
    await line(0).press('Tab')
    assert.equal(await line(0).inputValue(), '{ log_name: ')
    await line(0).pressSequentially('"b" }')
    await line(0).press('Enter')
    await status(/1–1/)
    await type(1, '{ "n')
    await line(1).press('Tab')
    assert.equal(await line(1).inputValue(), '{ "n": ')
    // Two that differ only in case.
    await p.locator('.nm', { hasText: /^pairs$/ }).dblclick()
    await status(/1–2/)
    for (const [typed, want] of [
      ['{ name', '{ name: '],
      ['{ Name', '{ Name: '],
      ['{ "name', '{ "name": '],
      ["{ 'name", "{ 'name': "]
    ] as const) {
      await type(0, typed)
      await line(0).press('Tab')
      assert.equal(await line(0).inputValue(), want)
      asked()
      await line(0).pressSequentially('"a" }')
      await line(0).press('Enter')
      await status(/1–1/)
      assert.deepEqual(asked(), [[`${want}"a" }`, '']])
    }
    assert.deepEqual(h.problems, [])
  })
})
