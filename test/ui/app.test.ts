import net from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { after, before, describe, test as nodeTest } from 'node:test'
import type { Page } from 'playwright-core'
import type { DataSource } from '../../src/shared/types.ts'
import { PW, at, connect, ok } from '../db/env.ts'
import { agent } from '../agent.ts'

// A home of its own, so the SSH config is the test's and not the user's.
const home = mkdtempSync(join(tmpdir(), 'odbt-home-')),
  bastion = at('ssh', 2222)
process.env['HOME'] = home
mkdirSync(join(home, '.ssh'))
writeFileSync(
  join(home, '.ssh/config'),
  `Host bastion\n  HostName ${bastion.host}\n  Port ${bastion.port}\nHost inner\n  HostName 10.1.2.3\n  ProxyJump bastion\n  StrictHostKeyChecking no\nHost odd\n  ProxyCommand nc %h %p\nHost *\n  User tunnel\n`
)
import { open } from './harness.ts'

/** The steps build on each other, so the first failure ends the run instead of timing out in every later one. */
let broken = ''
const test = (name: string, f: () => unknown) =>
  nodeTest(name, async () => {
    if (broken) throw new Error(`skipped: "${broken}" failed`)
    try {
      await f()
    } catch (e) {
      broken = name
      throw e
    }
  })
const SHOTS = process.env['ODBT_SHOTS']
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const shot = (p: Page, name: string) => (SHOTS ? p.screenshot({ path: `${SHOTS}/${name}.png` }) : undefined)
const pg = at('postgres', 5432)

describe('the built plugin in a browser', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof open>>, p: Page, db: Awaited<ReturnType<typeof connect>>
  const node = (name: string) => p.locator('.node', { has: p.locator('.nm', { hasText: new RegExp(`^${name}$`) }) }).first()
  const menu = async (item: string | RegExp) => p.locator('.menu button', { hasText: item }).first().click()
  const cell = (r: number, c: number) => p.locator('.col[role=tabpanel]:visible .grid .r').nth(r).locator('.c').nth(c)
  const sql = async (text: string) => {
    const e = p.locator('.col[role=tabpanel]:visible .cm-content')
    await e.click()
    await p.keyboard.press('Control+a')
    await p.keyboard.insertText(text)
    await p.keyboard.press('Escape')
  }
  before(async () => {
    db = await connect({ kind: 'postgres', ...pg, user: 'postgres' })
    ok(
      await db.run(`drop schema if exists shop cascade; create schema shop;
      create table shop.customers(id serial primary key, name text not null, email varchar(120), vip boolean default false, meta jsonb, joined timestamptz default now());
      create table shop.products(id serial primary key, title text not null, price numeric(10,2) not null check (price >= 0));
      create table shop.orders(id serial primary key, customer_id int not null references shop.customers(id) on delete cascade, status text default 'new', placed date);
      create table shop.order_items(order_id int references shop.orders(id), product_id int references shop.products(id), qty int not null, primary key(order_id, product_id));
      create index ix_orders_customer on shop.orders(customer_id); comment on table shop.customers is '會員資料';
      create view shop.vip as select * from shop.customers where vip; create function shop.total(oid int) returns numeric language sql as 'select sum(qty*price) from shop.order_items i join shop.products p on p.id = i.product_id where order_id = oid';
      insert into shop.customers(name, email, vip, meta) select '客戶 ' || i, 'c' || i || '@example.com', i % 5 = 0, '{"tier":1}' from generate_series(1, 1200) i;
      insert into shop.products(title, price) select '商品 ' || i, i * 9.99 from generate_series(1, 40) i; insert into shop.orders(customer_id, placed) select case when i % 1000 = 3 then 1 else 1 + i % 1000 end, date '2024-01-01' + i % 300 from generate_series(1, 3000) i;
      insert into shop.order_items select i, 1 + i % 40, i % 5 + 1 from generate_series(1, 3000) i;`)
    )
    h = await open()
    p = await h.page('workbench', { doc: { text: '' } })
  })
  after(async () => {
    if (broken) await shot(p, 'failed')
    await h.close()
    ok(await db.run('drop schema if exists shop cascade'))
    await db.service.stop()
  })

  test('add a data source from a URL, and test it', async () => {
    await shot(p, '01-empty')
    await p.getByRole('button', { name: '新增資料來源' }).last().click()
    await p.getByPlaceholder(/postgres:\/\/user/).fill(`postgres://postgres:${PW}@${pg.host}:${pg.port}/postgres`)
    await p.getByRole('button', { name: '測試連線' }).click()
    await p.locator('.dlg .good-t', { hasText: 'PostgreSQL 17' }).waitFor()
    await shot(p, '02-source')
    await p.locator('.dlg .form .in').nth(1).fill('本機商店')
    await p.getByRole('button', { name: '儲存' }).click()
    await node('本機商店').waitFor()
    assert.equal(await p.evaluate(() => (window as any).docText.includes('Odbt')), false)
  })
  test('explorer: schemas, tables, columns, keyboard, filter', async () => {
    await node('本機商店').click()
    await node('shop').waitFor()
    await node('shop').click()
    await node('資料表').waitFor()
    await node('資料表').click()
    await node('customers').waitFor()
    await node('customers').locator('.tw').click()
    await node('email').waitFor()
    await shot(p, '03-explorer')
    await p.getByPlaceholder('篩選已載入的物件').fill('order_')
    await node('order_items').waitFor()
    assert.equal(await node('customers').count(), 0)
    await p.getByPlaceholder('篩選已載入的物件').fill('')
    await node('customers').click()
    await p.keyboard.press('ArrowLeft')
    await node('email').waitFor({ state: 'detached' })
  })
  test('grid: edit, NULL, add, delete, undo, preview, submit', async () => {
    await node('customers').dblclick()
    await cell(0, 1).filter({ hasText: '客戶' }).waitFor()
    await p.locator('.hc', { hasText: 'id' }).first().click()
    await p.waitForFunction(() => document.querySelector<HTMLInputElement>('.filter label + label input')?.value === 'id')
    await cell(0, 1)
      .filter({ hasText: /^客戶 1$/ })
      .waitFor()
    await cell(0, 1).dblclick()
    await p.locator('.ed').fill("O'Hara 😀")
    await p.keyboard.press('Enter')
    await cell(0, 1).filter({ hasText: "O'Hara" }).waitFor()
    await cell(1, 2).click()
    await p.keyboard.press('Delete')
    await cell(1, 2).filter({ hasText: 'NULL' }).waitFor()
    await cell(2, 1).click()
    await p.keyboard.press('Delete')
    await p.keyboard.press('Control+z')
    await cell(2, 1).filter({ hasText: '客戶 3' }).waitFor()
    await cell(3, 0).click()
    await p.getByRole('button', { name: '刪除／還原選取的列' }).click()
    await p.locator('.r.del').waitFor()
    await p.getByRole('button', { name: '預覽' }).click()
    const text = await p.locator('.dlg pre').innerText()
    assert.match(text, /DELETE FROM "shop"."customers" WHERE "id" = 4/)
    assert.match(text, /SET "name" = 'O''Hara 😀' WHERE "id" = 1/)
    assert.match(text, /"email" = NULL/)
    await shot(p, '04-grid-edit')
    await p.locator('.dlg').getByRole('button', { name: '取消' }).click()
    await p.getByRole('button', { name: /送出 3 個變更/ }).click()
    await p.locator('.dlg').getByRole('button', { name: '送出' }).click()
    await p.locator('.r.del').waitFor({ state: 'detached' })
    assert.deepEqual(await db.rows('select id, name, email from shop.customers where id < 6 order by id'), [
      [1, "O'Hara 😀", 'c1@example.com'],
      [2, '客戶 2', null],
      [3, '客戶 3', 'c3@example.com'],
      [5, '客戶 5', 'c5@example.com']
    ])
  })
  test('grid: a failed submit keeps the edits and changes nothing', async () => {
    await cell(0, 1).click()
    await p.keyboard.press('Delete')
    await p.getByRole('button', { name: /送出 1 個變更/ }).click()
    await p.locator('.dlg').getByRole('button', { name: '送出' }).click()
    await p.locator('.toast.error', { hasText: 'null value' }).waitFor()
    assert.equal(await p.locator('.c.chg').count(), 1)
    await p.locator('.toast.error').click()
    await p.getByRole('button', { name: '復原' }).click()
    assert.equal(await p.locator('.c.chg').count(), 0)
  })
  test('grid: a save that waits for the lock of another says so, and can be stopped', async () => {
    ok(await db.run("begin; update shop.customers set email = 'held' where id = 1"))
    try {
      await cell(0, 1).click()
      await p.keyboard.press('Delete')
      await cell(0, 1).dblclick()
      await p.locator('.ed').fill('Late')
      await p.keyboard.press('Enter')
      await p.getByRole('button', { name: /送出 1 個變更/ }).click()
      await p.locator('.dlg').getByRole('button', { name: '送出' }).click()
      const wait = p.locator('.toast.wait', { hasText: '正在儲存變更…' })
      await wait.waitFor()
      await shot(p, '05-saving')
      await wait.getByRole('button', { name: '停止' }).click()
      await p.locator('.toast.error', { hasText: '沒有任何變更被儲存。' }).waitFor()
      assert.equal(await wait.count(), 0)
      assert.equal(await p.locator('.c.chg').count(), 1)
      await p.locator('.toast.error').click()
      while (await p.locator('.c.chg').count()) await p.getByRole('button', { name: '復原' }).click()
    } finally {
      ok(await db.run('rollback'))
    }
    assert.deepEqual(await db.rows('select name from shop.customers where id = 1'), [["O'Hara 😀"]])
  })
  test('grid: filter, page, copy, long lists scroll', async () => {
    const where = p.locator('.filter input:visible').nth(1)
    await where.fill('vip')
    await where.press('Enter')
    await cell(0, 0).filter({ hasText: /^5$/ }).waitFor()
    await p.locator('.status:visible', { hasText: '1–240' }).waitFor()
    await p.getByRole('button', { name: '每頁列數：1000…' }).click()
    await p.locator('.dlg input').fill('200')
    await p.locator('.dlg').getByRole('button', { name: 'OK' }).click()
    await p.locator('.status:visible', { hasText: '1–200+' }).waitFor()
    await p.getByRole('button', { name: '下一頁' }).click()
    await p.locator('.status:visible', { hasText: '201–240' }).waitFor()
    await cell(0, 1).click({ button: 'right' })
    await menu('只看相同的值')
    await p.locator('.status:visible', { hasText: '1–1' }).waitFor()
    await where.fill('')
    await where.press('Enter')
    await p.locator('.status:visible', { hasText: '1–200+' }).waitFor()
    await p.evaluate(() => {
      document.addEventListener('copy', (e) => {
        ;(window as any).copied = (document.activeElement as HTMLTextAreaElement).value ?? ''
      })
    })
    await cell(0, 0).click()
    await cell(1, 1).click({ modifiers: ['Shift'] })
    await p.keyboard.press('Control+c')
    await p.locator('.toast', { hasText: '已複製 2 列' }).waitFor()
    assert.equal(await p.evaluate(() => (window as any).copied), "1\tO'Hara 😀\n2\t客戶 2\n")
    await cell(0, 1).click({ button: 'right' })
    await menu('引用這一列的資料')
    await menu('orders')
    await p.locator('.tabs:not(.conns) .tab.on', { hasText: 'orders' }).waitFor()
    await cell(0, 1).filter({ hasText: /^1$/ }).waitFor()
    await cell(0, 1).click({ button: 'right' })
    await menu('前往 customers')
    await cell(0, 1).filter({ hasText: "O'Hara" }).waitFor()
  })
  test('console: completion, several results, errors, cancel, transactions', async () => {
    await node('shop').click({ button: 'right' })
    await menu('新增主控台')
    await sql('')
    await p.keyboard.type('select * from cust')
    await p.locator('.cm-tooltip-autocomplete', { hasText: 'customers' }).waitFor()
    await shot(p, '05-completion')
    await p.keyboard.press('Escape')
    await sql('select id, name, meta from customers order by id;\nselect count(*) from orders;')
    await p.keyboard.press('Control+Shift+Enter')
    await p.locator('.sub:visible button', { hasText: 'orders' }).waitFor()
    await cell(0, 0).filter({ hasText: '3000' }).waitFor()
    await p.locator('.sub:visible button', { hasText: 'customers' }).click()
    await cell(0, 1).filter({ hasText: "O'Hara" }).waitFor()
    await p.locator('.status:visible', { hasText: '已達列數上限' }).waitFor()
    await p.locator('.grid:visible').evaluate((e) => {
      e.scrollTop = e.scrollHeight
    })
    await p.locator('.grid:visible .rn', { hasText: /^500$/ }).waitFor()
    await cell(6, 1).filter({ hasText: '客戶' }).waitFor()
    await shot(p, '06-console')
    await sql('select nope from customers')
    await p.keyboard.press('Control+Enter')
    await p.locator('.log .bad-t', { hasText: 'nope' }).waitFor()
    await p.locator('.cm-err', { hasText: 'nope' }).waitFor()
    await sql('select pg_sleep(30)')
    await p.keyboard.press('Control+Enter')
    await p.waitForTimeout(500)
    await p.getByRole('button', { name: '停止' }).click()
    await p.locator('.log .bad-t', { hasText: '已取消' }).waitFor()
    await p.getByRole('button', { name: '自動提交' }).click()
    await menu('手動提交')
    // Asked with the values in place; what is refused does not run, and a key still held does not answer.
    await sql('delete from order_items where order_id = :one')
    await p.keyboard.press('Control+Enter')
    await p.locator('.dlg input').fill('1')
    await p.locator('.dlg').getByRole('button', { name: '執行' }).click()
    await p.locator('.dlg', { hasText: '可能會刪除資料' }).locator('pre', { hasText: 'order_id = 1' }).waitFor()
    // Nor does it ask again, however it is told to run.
    await p.evaluate(() => [...document.querySelectorAll<HTMLElement>('.btn.go')].find((x) => x.textContent === '執行' && x.offsetParent)!.click())
    await p.waitForTimeout(200)
    assert.equal(await p.locator('.dlg').count(), 1)
    await p.locator('.dlg').getByRole('button', { name: '取消' }).click()
    // The press that ends the values is no answer to the question it brings up, neither yes nor no.
    for (const [text, why] of [
      ['update order_items set qty = 9 where order_id = :one', '會新增或修改資料'],
      ['delete from order_items where order_id = :one', '可能會刪除資料']
    ] as const) {
      await sql(text)
      await p.keyboard.press('Control+Enter')
      await p.locator('.dlg input').press('Enter')
      await p.waitForTimeout(200)
      assert.equal(await p.locator('.dlg', { hasText: why }).count(), 1, text)
      assert.equal(await p.locator('.log .good-t', { hasText: '影響' }).count(), 0, text)
      await p.locator('.dlg').getByRole('button', { name: '取消' }).click()
    }
    await sql('update order_items set qty = 9 where order_id = 1')
    await p.keyboard.down('Control')
    await p.keyboard.down('Enter')
    await p.locator('.dlg', { hasText: '會新增或修改資料' }).waitFor()
    await p.keyboard.up('Control')
    await p.keyboard.down('Enter')
    await p.keyboard.up('Enter')
    await p.waitForTimeout(200)
    assert.equal(await p.locator('.dlg').count(), 1)
    assert.equal(await p.locator('.log .good-t', { hasText: '影響' }).count(), 0)
    await p.keyboard.press('Enter')
    await p.locator('.log .good-t', { hasText: '影響 1 列' }).waitFor()
    // Enter alone deletes nothing.
    await sql('delete from order_items where order_id = 1')
    await p.keyboard.press('Control+Enter')
    await p.locator('.dlg').waitFor()
    await p.keyboard.press('Enter')
    await p.locator('.dlg').waitFor({ state: 'detached' })
    await p.waitForTimeout(200)
    assert.equal(await p.locator('.log .good-t', { hasText: '影響' }).count(), 1)
    await p.keyboard.press('Control+Enter')
    await p.locator('.dlg').getByRole('button', { name: '執行' }).click()
    await p.waitForFunction(() => [...document.querySelectorAll('.log .good-t')].filter((x) => x.textContent!.includes('影響')).length === 2)
    assert.deepEqual(await db.rows('select count(*) from shop.order_items'), [[3000]])
    await p.getByRole('button', { name: '回復' }).click()
    await p.locator('.log', { hasText: '已回復' }).waitFor()
    await sql('delete from order_items')
    await p.keyboard.press('Control+Enter')
    await p.locator('.dlg', { hasText: '沒有 WHERE' }).waitFor()
    await p.locator('.dlg').getByRole('button', { name: '取消' }).click()
    assert.deepEqual(await db.rows('select count(*) from shop.order_items'), [[3000]])
    await sql('select * from orders where id = :id')
    await p.keyboard.press('Control+Enter')
    await p.locator('.dlg input').fill('7')
    await p.keyboard.press('Enter')
    await cell(0, 0).filter({ hasText: /^7$/ }).waitFor()
    assert.equal(await p.locator('.cm-content:visible .cm-line').count(), 1, 'the press does not go on in the editor')
  })
  test('console: the columns of the tables at hand come first, as the database has them now', async () => {
    const pane = p.locator('.col[role=tabpanel]:visible'),
      list = p.locator('.cm-tooltip-autocomplete li'),
      type = async (text: string) => {
        await p.keyboard.press('Escape')
        await sql('x')
        await p.keyboard.press('Control+a')
        await p.keyboard.press('Backspace')
        await p.keyboard.type(text, { delay: 5 })
      },
      drop = 'drop table if exists shop.email_logs, shop.email_campaigns, shop.problem_emails'
    try {
      ok(await db.run(`${drop}; create table shop.email_logs(id int); create table shop.email_campaigns(id int); create table shop.problem_emails(id int)`))
      await node('本機商店').click({ button: 'right' })
      await menu('重新整理')
      await node('shop').click({ button: 'right' })
      await menu('新增主控台')
      await sql('SELECT *\nFROM customers\nwhere ')
      await p.keyboard.press('Control+End')
      await p.keyboard.type('email', { delay: 5 })
      await list.filter({ hasText: 'email_logs' }).waitFor()
      await list.first().filter({ hasText: /email.*varchar\(120\)/ }).waitFor()
      assert.deepEqual(
        (await p.locator('.cm-tooltip-autocomplete completion-section').allInnerTexts()).map((x) => x.trim()),
        ['欄位', '資料表']
      )
      await shot(p, '05d-columns')
      await p.waitForTimeout(100)
      await p.keyboard.press('Tab')
      await p.keyboard.type(" = 'x' an", { delay: 5 })
      // A condition that is whole goes on with a word.
      await list.first().filter({ hasText: /^and/ }).waitFor()
      await pane.locator('.cm-content', { hasText: "where email = 'x' an" }).waitFor()
      // Tables where one is asked for.
      await type('select * from email')
      await list.first().filter({ hasText: 'email_' }).waitFor()
      assert.equal(await list.filter({ hasText: 'varchar(120)' }).count(), 0)
      // A name that two tables have says which one is meant.
      await type('select * from orders o join customers c on true where i')
      await list.first().filter({ hasText: /id.*o · integer/ }).waitFor()
      await p.waitForTimeout(100)
      await p.keyboard.press('Tab')
      await pane.locator('.cm-content', { hasText: 'where o.id' }).waitFor()
      // In quotes as well.
      await type('select * from orders o join customers c on true where "i')
      await list.first().filter({ hasText: /id.*o · integer/ }).waitFor()
      await p.waitForTimeout(100)
      await p.keyboard.press('Tab')
      await pane.locator('.cm-content', { hasText: 'where o."id"' }).waitFor()
      // Of the same name in another schema, which is only meant where that is written.
      ok(await db.run('drop schema if exists odbt_twin cascade; create schema odbt_twin; create table odbt_twin.customers(emerald int)'))
      await node('本機商店').click({ button: 'right' })
      await menu('重新整理')
      await type('select * from odbt_twin.customers where em')
      await list.first().filter({ hasText: 'emerald' }).waitFor()
      await type('select * from odbt_twin.customers t, customers where em')
      for (const [name, of] of [
        ['emerald', 't · integer'],
        ['email', 'customers · varchar(120)']
      ])
        await list.filter({ hasText: name! }).filter({ hasText: of! }).waitFor()
      // A change of a table in another schema counts as well.
      await sql('alter table odbt_twin.customers add emporium int')
      await p.keyboard.press('Control+Enter')
      await p.locator('.dlg').getByRole('button', { name: '執行' }).click({ timeout: 2000 }).catch(() => {})
      const other = async () => {
        await type('select * from odbt_twin.customers where empo')
        await p.waitForTimeout(250)
        return (await list.allInnerTexts()).some((x) => x.includes('emporium'))
      }
      for (let n = 0; !(await other()); n++) assert.ok(n < 20, 'the new column of the other schema is offered')
      // Where only quotes tell them apart.
      ok(await db.run('drop schema if exists "Shop" cascade; create schema "Shop"; create table "Shop".customers(emblem int)'))
      await node('本機商店').click({ button: 'right' })
      await menu('重新整理')
      const quoted = async () => {
        await p.keyboard.press('Escape')
        await sql('select * from "Shop".customers where ')
        await p.keyboard.press('Control+End')
        await p.keyboard.type('em', { delay: 5 })
        await p.waitForTimeout(250)
        return (await list.allInnerTexts()).join('|')
      }
      for (let n = 0; !(await quoted()).includes('emblem'); n++) assert.ok(n < 20, 'the columns of the other schema are offered')
      assert.doesNotMatch(await quoted(), /varchar\(120\)/)
      // It is dropped: nothing of it is offered any more, though its name is still written.
      ok(await db.run('drop schema "Shop" cascade'))
      await node('本機商店').click({ button: 'right' })
      await menu('重新整理')
      for (let n = 0; (await quoted()).includes('emblem'); n++) assert.ok(n < 20, 'the columns of the dropped schema are gone')
      // Others gave the table a column: there once the connection was read again, in the console that is open.
      ok(await db.run('alter table shop.customers add nickname text'))
      await type('select nick from customers')
      await node('本機商店').click({ button: 'right' })
      await menu('重新整理')
      const again = async () => {
        await type('select * from customers where nick')
        await p.waitForTimeout(200)
        return (await list.filter({ hasText: 'nickname' }).count()) > 0
      }
      for (let n = 0; !(await again()); n++) assert.ok(n < 20, 'the new column is offered')
      // What is changed here is known at once.
      await sql('alter table customers drop column nickname')
      await p.keyboard.press('Escape')
      await p.keyboard.press('Control+Enter')
      const okay = p.locator('.dlg').getByRole('button', { name: '執行' })
      await okay.click({ timeout: 2000 }).catch(() => {})
      for (let n = 0; await again(); n++) assert.ok(n < 20, 'the dropped column is not offered')
    } finally {
      ok(await db.run(`${drop}; drop schema if exists odbt_twin cascade; drop schema if exists "Shop" cascade; alter table shop.customers drop column if exists nickname`))
    }
    await p.keyboard.press('Escape')
    await sql('')
  })
  test('console: joins, other schemas, time, results by themselves, more rows, and finding', async () => {
    const pane = p.locator('.col[role=tabpanel]:visible'),
      list = p.locator('.cm-tooltip-autocomplete li'),
      results = async () => (await pane.locator('.sub .rt [role=tab]').allInnerTexts()).map((x) => x.trim()),
      type = async (text: string) => {
        await sql('')
        await p.keyboard.type(text, { delay: 5 })
      }
    // The key between two tables is offered as soon as there is room for it, and Tab takes it.
    await type('select * from orders o join customers c on ')
    await list.first().filter({ hasText: 'c.id = o.customer_id' }).waitFor()
    await shot(p, '05b-join')
    await p.waitForTimeout(100)
    await p.keyboard.press('Tab')
    await pane.locator('.cm-content', { hasText: 'on c.id = o.customer_id' }).waitFor()
    await sql('x')
    await p.keyboard.press('Home')
    await p.keyboard.press('Tab')
    assert.match(await pane.locator('.cm-line').first().innerText(), /^\s+x$/, 'it still indents')
    // A schema that is not the chosen one is read when it is named.
    ok(await db.run('drop schema if exists odbt_other cascade; create schema odbt_other; create table odbt_other.parcels(id int, weight int)'))
    await node('本機商店').click({ button: 'right' })
    await menu('重新整理')
    await pane.getByLabel('Schema').selectOption('public')
    await pane.getByLabel('Schema').selectOption('shop')
    await type('select * from public.')
    await p.keyboard.press('Escape')
    await node('本機商店').click({ button: 'right' })
    await menu('新增主控台')
    await pane.getByLabel('Schema').selectOption('shop')
    await type('select * from odbt_oth')
    await list.filter({ hasText: 'odbt_other' }).waitFor()
    await type('select * from odbt_other.')
    await list.filter({ hasText: 'parcels' }).waitFor()
    await type('select * from odbt_other.parcels p where p.')
    await list.filter({ hasText: 'weight' }).waitFor()
    ok(await db.run('drop schema odbt_other cascade'))
    // While it runs: what, and for how long.
    await sql('select pg_sleep(2.4)')
    await p.keyboard.press('Control+Enter')
    await pane.locator('.sub', { hasText: /執行中\s*0:01/ }).waitFor()
    assert.equal(await pane.getByText('執行游標所在的敘述').isVisible(), false)
    await pane.locator('.sub .rt').waitFor()
    assert.deepEqual(await results(), ['結果 1'])
    await sql('select 1 as a; select 2 as b; select 3 as c')
    await p.keyboard.press('Control+Shift+Enter')
    await pane.locator('.sub .rt').nth(2).waitFor()
    assert.deepEqual(await results(), ['結果 1', '結果 2', '結果 3'])
    await pane.locator('.sub .rt [role=tab]').nth(1).click()
    await pane.getByRole('button', { name: '關閉 結果 2' }).click()
    assert.deepEqual(await results(), ['結果 1', '結果 3'])
    await pane.locator('.sub [role=tab][aria-selected=true]', { hasText: '結果 3' }).waitFor()
    await pane.locator('.sub .rt [role=tab]').nth(1).click({ button: 'middle' })
    assert.deepEqual(await results(), ['結果 1'])
    // Rows that were not fetched are found, in the order they are shown in.
    await sql("select i as n, 'row ' || i || repeat(' ', 2500) || 'end' || i as t from generate_series(1, 3000) i")
    await p.keyboard.press('Control+Enter')
    await pane.locator('.status', { hasText: '已達列數上限' }).waitFor()
    const find = pane.getByLabel('尋找'),
      count = pane.locator('.find [aria-live]'),
      cur = pane.locator('.grid .c.f')
    await cell(0, 0).click()
    await p.keyboard.press('Control+f')
    await p.keyboard.type('end48')
    await count.filter({ hasText: '– / 11' }).waitFor()
    await find.press('Enter')
    await count.filter({ hasText: '1 / 11' }).waitFor()
    assert.match(await cur.innerText(), /^row 48/)
    await find.press('Enter')
    await count.filter({ hasText: '2 / 11' }).waitFor()
    await cur.filter({ hasText: 'row 480' }).waitFor()
    await shot(p, '06b-find')
    await find.press('Shift+Enter')
    await find.press('Shift+Enter')
    await count.filter({ hasText: '11 / 11' }).waitFor()
    await cur.filter({ hasText: 'row 489' }).waitFor()
    await find.fill('nowhere')
    await count.filter({ hasText: '沒有' }).waitFor()
    await find.press('Escape')
    assert.equal(await find.inputValue(), '')
    assert.equal(await p.evaluate(() => document.activeElement?.getAttribute('role')), 'grid')
    // More rows, in the same place.
    await pane.getByRole('button', { name: '載入到 1,000 列' }).click()
    await pane.locator('.status', { hasText: '1,000 列' }).waitFor()
    await pane.getByRole('button', { name: '載入到 5,000 列' }).click()
    await pane.locator('.status', { hasText: '3,000 列' }).waitFor()
    assert.equal(await pane.locator('.status', { hasText: '已達列數上限' }).count(), 0)
    assert.equal((await results()).length, 1)
    // Enter that is held after it answered a question types nothing.
    ok(await db.run('create table if not exists shop.held_key (a int)'))
    for (const text of ['insert into held_key values (1)', 'delete from held_key where a = 9']) {
      await sql(text)
      await p.keyboard.press('Control+Enter')
      await p.locator('.dlg').waitFor()
      for (let i = 0; i < 8; i++) {
        await p.keyboard.down('Enter')
        await p.waitForTimeout(30)
      }
      await p.keyboard.up('Enter')
      await p.locator('.dlg').waitFor({ state: 'detached' })
      assert.equal(await pane.locator('.cm-line').count(), 1, text)
      // It is a key like any other after that.
      await pane.locator('.cm-content').click()
      await p.keyboard.press('Control+End')
      await p.keyboard.press('Enter')
      assert.equal(await pane.locator('.cm-line').count(), 2)
      for (let i = 0; i < 40 && Number((await db.rows('select count(*)::int from shop.held_key'))[0]![0]) !== 1; i++) await p.waitForTimeout(50)
      assert.deepEqual(await db.rows('select count(*)::int from shop.held_key'), [[1]])
    }
    ok(await db.run('drop table shop.held_key'))
    // An error on the way leaves what was there, and says so.
    await sql('select i, 1 / (700 - i) as x from generate_series(1, 3000) i')
    await p.keyboard.press('Control+Enter')
    await pane.locator('.status', { hasText: '已達列數上限' }).waitFor()
    await pane.getByRole('button', { name: '載入到 1,000 列' }).click()
    await p.locator('.toast', { hasText: 'division by zero' }).waitFor()
    await pane.locator('.status', { hasText: '500 列 · 已達列數上限' }).waitFor()
    // It reads the table it read before, though another schema is chosen by now.
    ok(await db.run("drop schema if exists odbt_other cascade; create schema odbt_other; create table odbt_other.customers as select -i as id, 'wrong' as name from generate_series(1, 2000) i"))
    await sql('select id, name from customers order by id')
    await p.keyboard.press('Control+Enter')
    await pane.locator('.status', { hasText: '已達列數上限' }).waitFor()
    const first = await cell(0, 0).innerText()
    await node('本機商店').click({ button: 'right' })
    await menu('重新整理')
    await pane.getByLabel('Schema').selectOption('public')
    await pane.getByRole('button', { name: '載入到 1,000 列' }).click()
    await pane.locator('.status', { hasText: '1,000 列' }).waitFor()
    assert.equal(await cell(0, 0).innerText(), first)
    // After a statement that leads the session elsewhere nobody can tell, so it is not offered.
    await sql('set search_path to odbt_other; select id, name from customers order by id')
    await p.keyboard.press('Control+Shift+Enter')
    await cell(0, 1).filter({ hasText: 'wrong' }).waitFor()
    await pane.locator('.status', { hasText: '已達列數上限' }).waitFor()
    assert.equal(await pane.getByRole('button', { name: /^載入到/ }).count(), 0)
    ok(await db.run('drop schema odbt_other cascade'))
    await pane.getByLabel('Schema').selectOption('shop')
    await p.locator('.tabs:not(.conns) .tab.on .x').click()
    await p.locator('.dlg').waitFor({ state: 'detached' })
    // The same in a table; and JSON opens laid out, which is no change by itself.
    await p.locator('.tabs:not(.conns) .tab', { hasText: 'customers' }).first().click()
    await cell(0, 1).click()
    await p.keyboard.press('Control+f')
    await p.keyboard.type('c150@')
    await count.filter({ hasText: '– / 1' }).waitFor()
    await find.press('Enter')
    await cur.filter({ hasText: 'c150@example.com' }).waitFor()
    await find.press('Escape')
    await cur.locator('xpath=following-sibling::*[2]').click({ button: 'right' })
    await menu('在編輯器中開啟值')
    assert.equal(await p.locator('.dlg textarea').inputValue(), '{\n  "tier": 1\n}')
    await p.locator('.dlg').getByRole('button', { name: '套用' }).click()
    assert.equal(await pane.locator('.c.chg').count(), 0)
    await pane.locator('.grid').press('Control+Home')
    await p.locator('.tabs:not(.conns) .tab', { hasText: '本機商店 1' }).click()
  })
  test('console: what a name is, short forms, a chart, two results side by side', async () => {
    const dlg = p.locator('.dlg'),
      word = (w: string) =>
        p.locator('.col[role=tabpanel]:visible .cm-line span, .col[role=tabpanel]:visible .cm-line').filter({ hasText: w }).last(),
      tab = (name: string | RegExp) => p.locator('.sub:visible button', { hasText: name }),
      run = async (q: string, all = false) => {
        await sql(q)
        await p.keyboard.press(all ? 'Control+Shift+Enter' : 'Control+Enter')
      }
    const point = async (text: string) => {
      const b = await p.evaluate((w) => {
        const l = [...document.querySelectorAll<HTMLElement>('.cm-content')].find((e) => e.offsetParent)!,
          walk = document.createTreeWalker(l, NodeFilter.SHOW_TEXT)
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          const i = n.nodeValue!.lastIndexOf(w)
          if (i >= 0) {
            const r = document.createRange()
            r.setStart(n, i)
            r.setEnd(n, i + w.length)
            const b = r.getBoundingClientRect()
            return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
          }
        }
        return null
      }, text)
      await p.mouse.move(1, 1)
      await p.mouse.move(b!.x, b!.y)
    }
    void word
    await sql('select c.email, c.id from customers c')
    await point('customers')
    await p.locator('.cm-doc', { hasText: '會員資料' }).filter({ hasText: 'varchar(120)' }).waitFor()
    await shot(p, '06b-hover')
    await point('email')
    await p.locator('.cm-doc', { hasText: 'customers.email' }).waitFor()
    await p.mouse.move(1, 1)
    await sql('')
    await p.keyboard.type('upd')
    await p.locator('.cm-tooltip-autocomplete li', { hasText: 'UPDATE … WHERE …' }).click()
    await p.keyboard.type('orders')
    await p.keyboard.press('Tab')
    await p.keyboard.type('status')
    await p.waitForFunction(() =>
      [...document.querySelectorAll<HTMLElement>('.cm-content')].some(
        (e) => e.offsetParent && e.innerText.replace(/\s+/g, ' ').startsWith('UPDATE orders SET status = value WHERE condition;')
      )
    )
    await p.keyboard.press('Escape')
    await p.keyboard.press('Escape')
    await run("select 'Q' || n as quarter, n * n - 6 as gain from generate_series(1, 6) n")
    await cell(0, 0).filter({ hasText: 'Q1' }).waitFor()
    await p.getByRole('button', { name: '畫成圖表' }).click()
    await dlg.locator('svg.chart path').nth(5).waitFor()
    assert.equal(await dlg.locator('svg.chart path').count(), 6)
    await dlg.locator('svg.chart').hover({ position: { x: 760, y: 200 } })
    await dlg.locator('.tip', { hasText: '30' }).filter({ hasText: 'Q6' }).waitFor()
    await shot(p, '06c-chart')
    await dlg.getByRole('button', { name: '存成 SVG' }).click()
    await p.waitForFunction(() =>
      (window as any).saved.some((s: any) => s.name === 'chart.svg' && s.text.startsWith('<svg') && !s.text.includes('var(--'))
    )
    await dlg.getByLabel('圖形').selectOption('line')
    await dlg.locator('svg.chart path').nth(1).waitFor({ state: 'detached' })
    assert.equal(await dlg.locator('svg.chart path').count(), 1)
    await dlg.getByRole('button', { name: '關閉' }).click()
    await run('select id, status from orders where id < 4 order by id')
    await tab('orders').waitFor()
    await tab('orders').click({ button: 'right' })
    await menu('重新命名')
    await dlg.locator('input').fill('之前')
    await p.keyboard.press('Enter')
    await tab('之前').click({ button: 'right' })
    await menu('固定這個結果')
    await tab('之前').getByText('固定').waitFor()
    await run("select status || case id when 2 then '!' else '' end as status, id from orders where id between 2 and 4 order by id")
    await tab(/^orders$/).waitFor()
    await tab(/^orders$/).click({ button: 'right' })
    await menu('比較：之前')
    await dlg.getByText('4 列不同').waitFor()
    await dlg.getByLabel('以欄位對應資料列').selectOption({ label: 'id' })
    await dlg.getByText('3 列不同').waitFor()
    await dlg.locator('.grid .c', { hasText: 'new! → new' }).waitFor()
    await shot(p, '06d-results')
    await dlg.getByRole('button', { name: '關閉' }).click()
    // A join gives some names twice; the second id belongs to the second id.
    await run(
      'select o.id, p.id, p.status from orders o join orders p on p.id = o.id where o.id < 4 order by 1;\nselect o.id, p.id, p.status from orders o join orders p on p.id = o.id + 1 where o.id < 4 order by 1;\nselect o.id, p.id, p.status from orders o join orders p on p.id = o.id where o.id < 4 order by 1 desc',
      true
    )
    await tab('orders (3)').waitFor()
    await tab(/^orders$/).click({ button: 'right' })
    await menu('比較：orders (2)')
    await dlg.getByText('6 列不同', { exact: true }).waitFor()
    await dlg.locator('.grid .c', { hasText: '只在「orders (2)」' }).first().waitFor()
    await dlg.getByLabel('以欄位對應資料列').selectOption({ label: 'id' })
    await dlg.locator('.grid .c', { hasText: '1 → 2' }).waitFor()
    await dlg.getByRole('button', { name: '關閉' }).click()
    await tab(/^orders$/).click({ button: 'right' })
    await menu('比較：orders (3)')
    await dlg.getByText('內容相同', { exact: true }).waitFor()
    await dlg.getByRole('button', { name: '關閉' }).click()
    // Numbers too large to be told apart still make a chart.
    await run("select now() + g * interval '1 s' as ts, 10000000000000000 + (g % 2) * 4 as big from generate_series(1, 100) g")
    await cell(0, 1).filter({ hasText: '1000000000000000' }).waitFor()
    await p.getByRole('button', { name: '畫成圖表' }).click()
    assert.doesNotMatch((await dlg.locator('svg.chart path').first().getAttribute('d'))!, /NaN/)
    await dlg.getByRole('button', { name: '關閉' }).click()
    await tab('之前').click({ button: 'right' })
    await menu('關閉')
    await tab('之前').waitFor({ state: 'detached' })
  })
  test('an object by its name', async () => {
    const dlg = p.locator('.dlg')
    await p.keyboard.press('Control+Shift+o')
    await dlg.getByLabel('物件名稱').fill('shop.item')
    await dlg.locator('.hit', { hasText: 'order_items' }).waitFor()
    await shot(p, '06e-find')
    await dlg.getByLabel('物件名稱').press('Enter')
    await dlg.waitFor({ state: 'detached' })
    await p.locator('.tabs:not(.conns) .tab.on', { hasText: 'order_items' }).waitFor()
    await p.keyboard.press('Control+Shift+o')
    await dlg.getByLabel('物件名稱').fill('total')
    await dlg.locator('.hit.on', { hasText: 'total' }).waitFor()
    await dlg.getByLabel('物件名稱').press('Enter')
    await p.locator('.tabs:not(.conns) .tab.on', { hasText: 'total' }).waitFor()
    for (const name of ['total', 'order_items']) {
      await p.locator('.tabs:not(.conns) .tab', { hasText: name }).locator('.x').click()
      await p.locator('.tabs:not(.conns) .tab', { hasText: name }).waitFor({ state: 'detached' })
    }
  })
  test('plan', async () => {
    await sql(
      'select c.name, sum(i.qty) from customers c join orders o on o.customer_id = c.id join order_items i on i.order_id = o.id group by 1'
    )
    await p.getByRole('button', { name: '更多執行方式' }).click()
    await menu('實際執行計畫')
    await p.locator('.pn', { hasText: 'Seq Scan on customers' }).waitFor()
    await shot(p, '07-plan')
  })
  test('structure, modify table, DDL', async () => {
    await node('products').click({ button: 'right' })
    await menu('結構與 DDL')
    await p.locator('td', { hasText: 'numeric(10,2)' }).waitFor()
    await shot(p, '08-structure')
    await p.getByRole('button', { name: '修改' }).click()
    await p.getByRole('button', { name: '新增欄位' }).click()
    await p.locator('.dlg input[aria-label=名稱]').last().fill('stock')
    await p.locator('.dlg input[aria-label=型別]').last().fill('integer')
    await p.locator('.dlg input[aria-label=名稱]').nth(1).fill('name')
    await p.getByRole('button', { name: '檢視 SQL' }).click()
    const s = await p.locator('.dlg pre').innerText()
    assert.match(s, /RENAME COLUMN "title" TO "name"/)
    assert.match(s, /ADD COLUMN "stock" integer/)
    await shot(p, '09-modify')
    await p.locator('.dlg').getByRole('button', { name: '執行' }).click()
    await p.locator('.doc td', { hasText: 'stock' }).waitFor()
    await p.locator('.col[role=tabpanel]:visible').getByRole('button', { name: 'DDL', exact: true }).click()
    await p.locator('.cm-content:visible', { hasText: 'CREATE TABLE' }).waitFor()
  })
  test('diagram', async () => {
    await node('shop').click({ button: 'right' })
    await menu('關聯圖')
    await p.locator('.erd .tb').nth(3).waitFor()
    assert.equal(await p.locator('.erd path.fk').count(), 3)
    await p.waitForTimeout(200)
    await shot(p, '10-diagram')
    const box = p.locator('.erd .tb', { has: p.locator('text', { hasText: /^products$/ }) }),
      at = async () => (await box.boundingBox())!,
      drag = async (x: number, y: number) => {
        await p.mouse.move(x, y)
        await p.mouse.down()
        await p.mouse.move(x + 30, y + 40, { steps: 4 })
        await p.mouse.up()
      },
      // The one that was pressed has a thicker line around it.
      moved = (a: { x: number; y: number }, b: { x: number; y: number }) =>
        assert.ok(Math.abs(b.x - a.x - 30) < 2 && Math.abs(b.y - a.y - 40) < 2, JSON.stringify([a, b]))
    // By its name it is moved, by the ground between them all are.
    const a = await at()
    await drag(a.x + 20, a.y + 8)
    const b = await at()
    moved(a, b)
    const ground = (await p.locator('.erd:visible').boundingBox())!
    await drag(ground.x + 3, ground.y + 3)
    const c = await at()
    moved(b, c)
    // It stays where it was let go.
    await p.mouse.move(c.x + 20, c.y + 8)
    await p.mouse.move(c.x + 90, c.y + 60, { steps: 5 })
    assert.deepEqual(await at(), c)
    // From the edge outwards, where the first move is outside already, and after one that was let go there too soon.
    await p.mouse.move(ground.x + 200, ground.y + 1)
    await p.mouse.down()
    await p.mouse.move(ground.x + 200, ground.y - 2)
    await p.mouse.up()
    for (const [x, y, dx, dy] of [
      [ground.x + 8, ground.y + 200, -40, 0],
      [ground.x + 200, ground.y + 8, 0, -40]
    ] as const) {
      const from = await at()
      await p.mouse.move(x, y)
      await p.mouse.down()
      await p.mouse.move(x + dx / 2, y + dy / 2)
      await p.mouse.move(x + dx, y + dy)
      await p.mouse.up()
      const to = await at()
      assert.ok(Math.abs(to.x - from.x - dx) < 2 && Math.abs(to.y - from.y - dy) < 2, JSON.stringify([from, to, dx, dy]))
    }
    assert.equal(await p.evaluate(() => getSelection()!.toString()), '')
    const d = await at()
    await p.mouse.dblclick(d.x + 20, d.y + 8)
    await p.locator('.tabs:not(.conns) .tab.on', { hasText: /^products$/ }).waitFor({ timeout: 4000 })
    await p.locator('.tabs:not(.conns) .tab.on').getByRole('button', { name: '關閉' }).click()
    await p.getByRole('button', { name: 'SVG' }).click()
    await p.waitForFunction(() => (window as any).saved.some((s: any) => s.name === 'shop.svg' && s.text.includes('<svg')))
  })
  test('export and import', async () => {
    await node('orders').click({ button: 'right' })
    await menu('匯出與匯入')
    await menu('匯出資料')
    await p.locator('.dlg').getByRole('button', { name: '匯出' }).click()
    await p.getByRole('button', { name: '另存新檔' }).click()
    await p.waitForFunction(() =>
      (window as any).saved.some((s: any) => s.name === 'orders.csv' && s.text.startsWith('id,customer_id,status,placed\n'))
    )
    await node('shop').click({ button: 'right' })
    await menu('匯出與匯入')
    await menu('匯入檔案為新資料表')
    await p
      .locator('.dlg input[type=file]')
      .setInputFiles({ name: 'new.csv', mimeType: 'text/csv', buffer: Buffer.from('Code;Qty;Note\nA;1;"x;y"\nB;2;\n') })
    await p.locator('.dlg').getByRole('button', { name: '匯入 2 列' }).waitFor()
    await shot(p, '11-import')
    await p.locator('.dlg').getByRole('button', { name: '匯入 2 列' }).click()
    await p.locator('.toast', { hasText: '已匯入 2 列' }).waitFor()
    assert.deepEqual(await db.rows('select "Code", "Qty", "Note" from shop.new order by 1'), [
      ['A', 1, 'x;y'],
      ['B', 2, null]
    ])
  })
  test('a value to and from a file', async () => {
    ok(await db.run("create table shop.files(id int primary key, doc bytea, note text); insert into shop.files values (1, null, 'old')"))
    const again = async () => {
        await node('shop').click({ button: 'right' })
        await menu('重新整理')
      },
      png = Buffer.from('89504e470d0a1a0a00ff10', 'hex'),
      dlg = p.locator('.dlg'),
      saved = () => p.evaluate(() => (window as any).saved.at(-1))
    const edit = async (c: number) => {
        await cell(0, c).click({ button: 'right' })
        await menu('在編輯器中開啟值')
      },
      load = (name: string, buffer: Buffer) =>
        dlg.locator('input[type=file]').setInputFiles({ name, mimeType: 'application/octet-stream', buffer })
    await again()
    await node('files').dblclick()
    await cell(0, 2).filter({ hasText: 'old' }).waitFor()
    await edit(1)
    await load('a.png', png)
    await dlg.locator('textarea').and(p.locator(':not([placeholder=NULL])')).waitFor()
    assert.equal(await dlg.locator('textarea').inputValue(), `0x${png.toString('hex')}`)
    await dlg.getByRole('button', { name: '存成檔案' }).click()
    await p.waitForFunction(() => (window as any).saved.at(-1)?.name === 'doc.png')
    assert.equal((await saved()).size, png.length)
    await dlg.getByRole('button', { name: '套用' }).click()
    // Text has to be text.
    await edit(2)
    await load('b.bin', png)
    await p.locator('.toast', { hasText: '不是 UTF-8' }).waitFor()
    assert.equal(await dlg.locator('textarea').inputValue(), 'old')
    await load('c.txt', Buffer.from('王\n二'))
    await p.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('.dlg textarea')?.value === '王\n二')
    await shot(p, '11c-value')
    await dlg.getByRole('button', { name: '存成檔案' }).click()
    await p.waitForFunction(() => (window as any).saved.at(-1)?.name === 'note.txt')
    assert.equal((await saved()).text, '王\n二')
    await dlg.getByRole('button', { name: '套用' }).click()
    await p.getByRole('button', { name: /送出 1 個變更/ }).click()
    await p.locator('.dlg').getByRole('button', { name: '送出' }).click()
    await cell(0, 2).filter({ hasText: '王' }).waitFor()
    for (let n = 0; n < 50 && !(await db.rows('select doc from shop.files'))[0]![0]; n++) await p.waitForTimeout(100)
    assert.deepEqual(await db.rows('select doc, note from shop.files'), [[`0x${png.toString('hex')}`, '王\n二']])
    // A picture gives way to what is loaded over it, and many megabytes go there and back.
    const big = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(5 * 1048576, 7)])
    await edit(1)
    await dlg.getByText('11 bytes').waitFor()
    await dlg.locator('img').waitFor({ state: 'attached' })
    await load('two', Buffer.from('0102', 'hex'))
    await dlg.getByText('2 bytes').waitFor()
    assert.equal(await dlg.locator('img').count(), 0)
    await load('big', big)
    await dlg.getByText('5,242,888 bytes').waitFor()
    await dlg.getByText('這裡只顯示開頭').waitFor()
    await dlg.getByRole('button', { name: '套用' }).click()
    await p.getByRole('button', { name: /送出 1 個變更/ }).click()
    await dlg.getByText(/還有 [\d,]+ 個字元/).waitFor()
    await p.locator('.dlg').getByRole('button', { name: '送出' }).click()
    await p.getByRole('button', { name: /送出/ }).waitFor({ state: 'detached' })
    assert.deepEqual(
      await db.rows(
        "select length(doc), md5(doc) = md5('\\x89504e470d0a1a0a'::bytea || decode(repeat('07', 5242880), 'hex')) from shop.files"
      ),
      [[big.length, true]]
    )
    await edit(1)
    await dlg.getByText('5,242,888 bytes').waitFor()
    await dlg.getByRole('button', { name: '存成檔案' }).click()
    await p.waitForFunction((n) => (window as any).saved.at(-1)?.size === n, big.length)
    await dlg.getByRole('button', { name: '取消' }).click()
    await p.locator('.tabs:not(.conns) .tab.on .x').click()
    await p.locator('.tabs:not(.conns) .tab', { hasText: 'files' }).waitFor({ state: 'detached' })
    ok(await db.run('drop table shop.files'))
    await again()
    await node('files').waitFor({ state: 'detached' })
  })
  test('dump: structure for an empty place, or rows for tables that are there', async () => {
    await node('customers').click({ button: 'right' })
    await menu('匯出與匯入')
    await menu('匯出為 SQL（dump）…')
    const dlg = p.locator('.dlg'),
      box = (n: string) => dlg.getByLabel(n, { exact: true })
    assert.deepEqual(
      [await box('結構').isChecked(), await box('資料').isChecked(), await box('先清空既有資料列').isChecked()],
      [true, true, false]
    )
    await dlg.locator('.hint').hover()
    await dlg.getByText('不會刪除或改動既有的資料表').waitFor()
    await box('先清空既有資料列').check()
    assert.deepEqual([await box('結構').isChecked(), await box('資料').isChecked()], [false, true])
    await dlg.locator('.hint').hover()
    await dlg.getByText('資料表本身、權限與觸發程序都不動').waitFor()
    await shot(p, '11b-dump')
    await box('結構').check()
    assert.equal(await box('先清空既有資料列').isChecked(), false)
    await dlg.getByRole('button', { name: '匯出' }).click()
    await p.locator('.dlg', { hasText: '已準備好' }).waitFor()
    await p.keyboard.press('Escape')
    await dlg.waitFor({ state: 'detached' })
  })
  test('search and history', async () => {
    await node('shop').click({ button: 'right' })
    await menu('全文搜尋')
    await p.getByPlaceholder(/尋找文字/).fill('客戶 77')
    await p.keyboard.press('Enter')
    await p.locator('.sub:visible button', { hasText: 'customers' }).waitFor()
    await p.locator('.side').getByRole('button', { name: '更多' }).click()
    await menu('查詢歷史')
    await p.locator('.log:visible .e', { hasText: 'pg_sleep' }).first().waitFor()
  })
  test('closing a tab with edits asks first; the file keeps tabs, not secrets', async () => {
    const t = await p.evaluate(() => (window as any).docText as string),
      d = JSON.parse(t)
    assert.ok(d.tabs.length > 5)
    assert.ok(!t.includes(PW))
    await p.locator('.conns .tab').first().click()
    await p.locator('.tabs:not(.conns) .tab', { hasText: 'customers' }).first().click()
    await cell(0, 1).dblclick()
    await p.locator('.ed').fill('zzz')
    await p.keyboard.press('Enter')
    await p.locator('.tabs:not(.conns) .tab.on .x').click()
    await p.locator('.dlg', { hasText: '未送出' }).waitFor()
    await p.keyboard.press('Escape')
    await p.locator('.dlg').waitFor({ state: 'detached' })
    await p.locator('.tabs:not(.conns) .tab.on', { hasText: 'customers' }).waitFor()
  })
  test('closing a console asks first when its text would be gone', async () => {
    const tab = p.locator('.tabs:not(.conns) .tab.on'),
      dlg = p.locator('.dlg'),
      name = async () => (await tab.locator('span').first().innerText()).trim(),
      fresh = async () => {
        await node('shop').click({ button: 'right' })
        await menu('新增主控台')
        await p.locator('.col[role=tabpanel]:visible .cm-content').waitFor()
        return name()
      },
      gone = async (n: string) => {
        await p.locator('.tabs:not(.conns) .tab', { hasText: n }).waitFor({ state: 'detached' })
        assert.equal(await dlg.count(), 0)
      }
    // Nothing in it.
    let n = await fresh()
    await tab.locator('.x').click()
    await gone(n)
    // Typed and never run, whatever way it is closed.
    n = await fresh()
    await sql('select 1 as typed_only')
    for (const how of [() => tab.locator('.x').click(), () => tab.click({ button: 'middle' })]) {
      await how()
      await dlg.getByText(`${n}：有未儲存的 SQL`).waitFor()
      await dlg.getByRole('button', { name: '取消' }).click()
      assert.equal(await name(), n)
    }
    // Run, it is in the history; what was added since is not, nor is a remark.
    await p.locator('.cm-content:visible').press('Control+Enter')
    await p.locator('.grid:visible .hc', { hasText: 'typed_only' }).waitFor()
    for (const more of [';\nselect 2 as added', '\n-- a remark']) {
      await sql('select 1 as typed_only' + more)
      await tab.locator('.x').click()
      await dlg.getByText('有未儲存的 SQL').waitFor()
      await dlg.getByRole('button', { name: '取消' }).click()
    }
    await sql('select 1 as typed_only;')
    await tab.locator('.x').click()
    await gone(n)
    // Saved from the question, which then closes it.
    n = await fresh()
    await sql('select 3 as to_a_file')
    await tab.locator('.x').click()
    await shot(p, '11d-unsaved')
    await dlg.getByRole('button', { name: '存成 .sql 檔…' }).click()
    await gone(n)
    assert.equal(await p.evaluate(() => (window as any).saved.at(-1).text), 'select 3 as to_a_file')
    // Discarded.
    n = await fresh()
    await sql('select 4 as let_go')
    await tab.locator('.x').click()
    await dlg.getByRole('button', { name: '捨棄並關閉' }).click()
    await gone(n)
    // Written by the plugin, and not touched.
    await node('orders').click({ button: 'right' })
    await menu('產生 SQL')
    await menu('INSERT')
    await p.locator('.col[role=tabpanel]:visible .cm-content', { hasText: 'INSERT INTO' }).waitFor()
    n = await name()
    await tab.locator('.x').click()
    await gone(n)
  })
  test('a second press while the question is on its way sends nothing twice', async () => {
    ok(await db.run('create table shop.twice(id serial primary key, n text)'))
    await node('shop').click({ button: 'right' })
    await menu('重新整理')
    await node('twice').dblclick()
    await p.locator('.tabs:not(.conns) .tab.on', { hasText: 'twice' }).waitFor()
    await p.getByRole('button', { name: '新增一列' }).click()
    await cell(0, 1).dblclick()
    await p.locator('.ed').fill('once')
    await p.keyboard.press('Enter')
    await p.locator('.grid:visible').press('Control+Enter')
    await p.locator('.grid:visible').press('Control+Enter')
    await p.locator('.dlg', { hasText: '新增 1 列' }).locator('pre', { hasText: "'once'" }).waitFor()
    await p.waitForTimeout(300)
    assert.equal(await p.locator('.dlg').count(), 1)
    assert.deepEqual(await db.rows('select count(*) from shop.twice'), [[0]])
    await p.keyboard.press('Enter')
    await p.locator('.toast', { hasText: '已送出 1 個變更' }).waitFor()
    assert.deepEqual(await db.rows('select n from shop.twice'), [['once']])
    await p.locator('.tabs:not(.conns) .tab.on .x').click()
    ok(await db.run('drop table shop.twice'))
  })
  test('narrow panel, dark, English; a .sql file; a broken file', async () => {
    await h.host.storage.set('centre', false)
    const q = await h.page('panel', { width: 340, height: 720, dark: true, locale: 'en-US' })
    await q.locator('.node', { hasText: '本機商店' }).click()
    await q.locator('.node .nm', { hasText: /^shop$/ }).click()
    await q.locator('.node .nm', { hasText: /^Tables$/ }).click()
    await q.locator('.node .nm', { hasText: /^orders$/ }).waitFor()
    await shot(q, '12-panel-tree')
    await q.locator('.node .nm', { hasText: /^orders$/ }).dblclick()
    await q.locator('.grid .c', { hasText: 'new' }).first().waitFor()
    await shot(q, '13-panel-data')
    assert.equal(await q.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    const s = await h.page('sql', { doc: { text: '-- datasource: 本機商店\nselect 1 as one;' } })
    await s.locator('.cm-content', { hasText: 'select 1' }).click()
    await s.keyboard.press('Control+End')
    await s.keyboard.type(' -- typed quickly')
    await s.waitForFunction(() => (window as any).docText.endsWith('-- typed quickly'))
    await s.evaluate(() => (window as any).outside('-- datasource: 本機商店\nselect 1 as one;'))
    await s.locator('.cm-content', { hasText: 'typed' }).waitFor({ state: 'detached' })
    await s.keyboard.press('Control+End')
    await s.keyboard.press('Control+Enter')
    await s.locator('.grid .c', { hasText: /^1$/ }).waitFor()
    assert.equal(await s.evaluate(() => (window as any).docText), '-- datasource: 本機商店\nselect 1 as one;')
    await shot(s, '14-sql-file')
    // The first line picks the source as it is typed, and Windows line ends stay.
    const w = await h.page('sql', { doc: { text: 'select 1;\r\nselect 2;\r\n' } }),
      text = () => w.evaluate(() => (window as any).docText),
      first = async (line: string) => {
        await w.locator('.cm-content').click()
        await w.keyboard.press('Control+Home')
        await w.keyboard.press('Shift+End')
        await w.keyboard.insertText(line)
      }
    await w.locator('.cm-content', { hasText: 'select 2' }).waitFor()
    assert.equal(await text(), 'select 1;\r\nselect 2;\r\n')
    await first('-- datasource: nobody')
    await w.getByText('找不到名為「nobody」的資料來源').waitFor()
    await first('-- datasource: 本機商店')
    await w.waitForFunction(() => [...document.querySelectorAll('select')].some((e) => e.selectedOptions[0]?.text === '本機商店'))
    assert.equal(await text(), '-- datasource: 本機商店\r\nselect 2;\r\n')
    const b = await h.page('workbench', { doc: { text: '{ broken' } })
    await b.getByText('無法讀取這個工作台檔案').waitFor()
    assert.equal(await b.evaluate(() => (window as any).docText), '{ broken')
  })
  test('other databases: MongoDB and Redis in the same window', async () => {
    const m = await h.page('workbench', { dark: true, doc: { text: '' } }),
      n = (x: string) => m.locator('.node', { has: m.locator('.nm', { hasText: new RegExp(`^${x}$`) }) }).first(),
      mongo = at('mongo', 27017),
      redis = at('redis', 6379)
    for (const [url, name] of [
      [`mongodb://root:${PW}@${mongo.host}:${mongo.port}/ui`, 'docs'],
      [`redis://:${PW}@${redis.host}:${redis.port}/5`, 'cache']
    ] as const) {
      await m.locator('.side .btn[title=新增資料來源]').click()
      await m.getByPlaceholder(/postgres:\/\/user/).fill(url)
      await m.locator('.dlg .form .in').nth(1).fill(name)
      await m.getByRole('button', { name: '儲存' }).click()
      await n(name).waitFor()
    }
    await n('docs').click({ button: 'right' })
    await m.locator('.menu button', { hasText: '新增主控台' }).click()
    await m.locator('.cm-content:visible').click()
    await m.keyboard.insertText(
      'db.people.drop(); db.people.insertMany([{ _id: 1, name: "Zoë", tags: ["a"] }, { _id: 2, name: "Ann", age: 30 }]); db.people.find()'
    )
    await m.keyboard.press('Control+Shift+Enter')
    await m.locator('.dlg').getByRole('button', { name: '執行' }).click()
    await m.locator('.grid:visible .c', { hasText: 'Zoë' }).waitFor()
    await n('docs').click({ button: 'right' })
    await m.locator('.menu button', { hasText: '重新整理' }).click()
    await n('docs').click()
    await n('ui').click()
    await n('集合').click()
    await n('people').dblclick()
    await m.locator('.filter:visible label', { hasText: 'filter' }).waitFor()
    await m.locator('.grid:visible .c', { hasText: 'Zoë' }).dblclick()
    await m.locator('.ed').fill('Zed')
    await m.keyboard.press('Enter')
    await m.getByRole('button', { name: /送出 1 個變更/ }).click()
    await m.locator('.dlg').getByRole('button', { name: '送出' }).click()
    await m.locator('.toast', { hasText: '已送出' }).waitFor()
    await m.locator('.grid:visible .c', { hasText: 'Zed' }).waitFor()
    await shot(m, '15-mongo-dark')
    await n('cache').click({ button: 'right' })
    await m.locator('.menu button', { hasText: '新增主控台' }).click()
    await m.locator('.cm-content:visible').click()
    await m.keyboard.insertText('HSET user:1 name Zoë\nHGETALL user:1')
    await m.keyboard.press('Control+Shift+Enter')
    await m.locator('.dlg').getByRole('button', { name: '執行' }).click()
    await m.locator('.grid:visible .c', { hasText: 'Zoë' }).waitFor()
  })
  test('compare two schemas and apply the difference', async () => {
    ok(
      await db.run(
        'drop schema if exists shop2 cascade; create schema shop2; create table shop2.customers(id serial primary key, name text)'
      )
    )
    await p.locator('.side').getByRole('button', { name: '更多' }).click()
    await menu('比較結構')
    const v = p.locator('.col[role=tabpanel]:visible > .col > .col:visible'),
      pick = async (i: number, schema: string) => {
        await v.getByLabel(['以', '變成與它相同：'][i]!, { exact: true }).selectOption({ label: '本機商店' })
        await v.getByLabel('Schema').nth(i).selectOption(schema)
      }
    await pick(0, 'shop2')
    await pick(1, 'shop')
    await v.getByRole('button', { name: '比較', exact: true }).click()
    await v.locator('tr', { hasText: 'order_items' }).filter({ hasText: '新增' }).waitFor()
    await v.locator('tr', { hasText: 'customers' }).filter({ hasText: '+ email varchar(120)' }).waitFor()
    await shot(p, '16-compare')
    // Or one table only, also one that a side does not have.
    const table = async (name: string) => {
      const x = v.getByLabel('資料表', { exact: true })
      await x.locator(`option:text-is("${name}")`).waitFor({ state: 'attached' })
      await x.selectOption({ label: name })
      await v.getByRole('button', { name: '比較', exact: true }).click()
    }
    await table('customers')
    await v.getByText('1 個差異').waitFor()
    assert.equal(await v.locator('tbody tr').count(), 1)
    await v.locator('tr', { hasText: 'customers' }).filter({ hasText: '+ email varchar(120)' }).waitFor()
    await shot(p, '16-compare-one')
    await table('products')
    await v.locator('tr', { hasText: 'products' }).filter({ hasText: '新增' }).waitFor()
    assert.equal(await v.locator('tbody tr').count(), 1)
    await v.getByLabel('Schema').nth(1).selectOption('public')
    await p.waitForFunction(() => ([...document.querySelectorAll('select[aria-label=資料表]')].find((x) => (x as HTMLElement).offsetParent) as HTMLSelectElement).value === '')
    await v.getByLabel('Schema').nth(1).selectOption('shop')
    await table('所有資料表')
    await v.locator('tr', { hasText: 'order_items' }).filter({ hasText: '新增' }).waitFor()
    await v.getByRole('button', { name: '套用' }).click()
    await p.locator('.dlg').getByRole('button', { name: '執行' }).click()
    await v.getByText('0 個差異').waitFor()
    ok(await db.run('drop schema shop2 cascade'))
  })
  test('a data source through an SSH host', async () => {
    const ssh = at('ssh', 2222),
      dlg = p.locator('.dlg')
    await p.getByRole('button', { name: '新增資料來源' }).first().click()
    await p.getByPlaceholder(/postgres:\/\/user/).fill(`postgres://postgres:${PW}@${pg.host}:5432/postgres`)
    await dlg.locator('.form .in').nth(1).fill('經由 SSH')
    await dlg.getByRole('button', { name: 'SSL / SSH' }).click()
    await dlg.getByLabel('SSH 連線').selectOption('own')
    await dlg.getByLabel('SSH 連接埠').fill(String(ssh.port))
    await dlg.getByRole('button', { name: '測試連線' }).click()
    await dlg.locator('.bad-t', { hasText: '請填寫 SSH 主機' }).waitFor()
    await dlg.getByLabel('SSH 主機', { exact: true }).fill(ssh.host)
    await dlg.getByLabel('SSH 使用者').fill('tunnel')
    await dlg.locator('select').last().selectOption('password')
    await dlg.locator('input[type=password]').fill('wrong')
    await dlg.getByRole('button', { name: '測試連線' }).click()
    await dlg.locator('.bad-t', { hasText: '拒絕登入' }).waitFor()
    await dlg.locator('input[type=password]').fill(PW)
    await dlg.getByRole('button', { name: '測試連線' }).click()
    await dlg.locator('.good-t', { hasText: 'PostgreSQL 17' }).waitFor()
    await shot(p, '17-ssh')
    await dlg.getByRole('button', { name: '儲存' }).click()
    await node('經由 SSH').click()
    await p.locator('.tree').getByText('public', { exact: true }).nth(1).waitFor()
    await shot(p, '18-ssh-tree')
    // From ~/.ssh/config: pick the host, and nothing else about SSH has to be typed but the password this server wants.
    await p.getByRole('button', { name: '新增資料來源' }).first().click()
    await p.getByPlaceholder(/postgres:\/\/user/).fill(`postgres://postgres:${PW}@${pg.host}:5432/postgres`)
    await dlg.locator('.form .in').nth(1).fill('挑選的主機')
    const pick = dlg.getByLabel('SSH 連線')
    await pick.locator('option', { hasText: 'bastion' }).first().waitFor({ state: 'attached' })
    assert.deepEqual((await pick.locator('option').allInnerTexts()).slice(1, -1), [
      `bastion · tunnel@${ssh.host}:${ssh.port}`,
      'inner · tunnel@10.1.2.3（經由 bastion）',
      'odd · tunnel@odd · 不支援 ProxyCommand'
    ])
    await shot(p, '19-ssh-pick')
    await pick.selectOption('a:bastion')
    await dlg.getByRole('button', { name: 'SSL / SSH' }).click()
    await dlg.getByText(`tunnel@${ssh.host}:${ssh.port}`, { exact: true }).waitFor()
    await dlg.locator('input[type=password]').last().fill(PW)
    await dlg.getByRole('button', { name: '測試連線' }).click()
    await dlg.locator('.good-t', { hasText: 'PostgreSQL 17' }).waitFor()
    await shot(p, '20-ssh-config')
    // A key on file that is another one stops it, until checking is turned off, for this host only.
    const kind = 'ssh-ed25519',
      other = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from(kind), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]).toString(
        'base64'
      ),
      lax = dlg.getByLabel('忽略主機金鑰檢查')
    writeFileSync(join(home, '.ssh/known_hosts'), `[${ssh.host}]:${ssh.port} ${kind} ${other}\n`)
    assert.equal(await lax.isChecked(), false)
    await dlg.getByRole('button', { name: '測試連線' }).click()
    await dlg.locator('.bad-t', { hasText: '與 ~/.ssh/known_hosts 不符' }).waitFor()
    await lax.check()
    await dlg.getByRole('button', { name: '測試連線' }).click()
    await dlg.locator('.good-t', { hasText: 'PostgreSQL 17' }).waitFor()
    await shot(p, '20b-ssh-any-key')
    await dlg.getByLabel('SSH 連線').selectOption('a:inner')
    assert.equal(await lax.isChecked(), true, 'as its config says')
    await dlg.getByLabel('SSH 連線').selectOption('own')
    assert.equal(await lax.isChecked(), false)
    await dlg.getByLabel('SSH 連線').selectOption('a:bastion')
    assert.equal(await lax.isChecked(), false, 'not carried over')
    await lax.check()
    await dlg.getByRole('button', { name: '儲存' }).click()
    await node('挑選的主機').waitFor()
    for (const [kind, tab] of [
      ['jdbc', 'SSH'],
      ['sqlite', '']
    ] as const) {
      await p.getByRole('button', { name: '新增資料來源' }).first().click()
      await dlg.locator('select').first().selectOption(kind)
      assert.deepEqual(
        (await dlg.locator('.sub button').allInnerTexts()).filter((x) => /SS/.test(x)),
        tab ? [tab] : [],
        kind
      )
      await dlg.getByRole('button', { name: '取消' }).click()
    }
  })
  test('console: checks, definition, usages, flame graph, geometry', async () => {
    const pane = p.locator('[role=tabpanel]:visible'),
      type = async (x: string) => {
        await pane.locator('.cm-content').click()
        await p.keyboard.press('Control+a')
        await p.keyboard.insertText(x)
      }
    await node('本機商店').click()
    await p.getByRole('button', { name: '新增主控台' }).first().click()
    await pane.locator('.cm-content').waitFor()
    await pane.getByLabel('Schema').selectOption('shop')
    await type('select c.nme from customers c where c.id = null')
    await pane.locator('.cm-lintRange-warning', { hasText: 'nme' }).waitFor()
    await pane.locator('.cm-lintRange-error', { hasText: '= null' }).waitFor()
    await pane.locator('.cm-lintRange-warning').hover()
    await p.getByText('「customers」沒有「nme」這個欄位').waitFor()
    await shot(p, '21-lint')
    await type('select c.name from customers c')
    await p.waitForTimeout(900)
    assert.equal(await pane.locator('.cm-lintRange').count(), 0)
    await p.keyboard.press('End')
    await p.keyboard.press('ArrowLeft')
    await p.keyboard.press('ArrowLeft')
    await p.keyboard.press('F12')
    await pane.getByText('會員資料').waitFor()
    await p.locator('.tabs:not(.conns) .tab.on .x').click()
    await pane.locator('.cm-content').waitFor()
    await type('select * from customers')
    await pane.getByRole('button', { name: '更多執行方式' }).click()
    await p.getByRole('menuitem', { name: '尋找使用處…' }).click()
    await p.locator('.dlg .link', { hasText: 'orders' }).first().waitFor()
    await shot(p, '22-usages')
    await p.keyboard.press('Escape')
    await type('select * from orders o join customers c on c.id = o.customer_id order by c.name')
    await pane.getByRole('button', { name: '更多執行方式' }).click()
    await p.getByRole('menuitem', { name: '實際執行計畫' }).click()
    await pane.getByRole('button', { name: '火焰圖' }).click()
    await pane.locator('.flame button').nth(1).click()
    await pane.locator('.plan .note').waitFor()
    await shot(p, '23-flame')
    await type(
      "select 'POLYGON((0 0, 40 5, 35 30, 5 25, 0 0),(10 10, 20 10, 15 18, 10 10))' as g union all select 'LINESTRING(-10 -5, 50 35)' union all select 'POINT(25 15)'"
    )
    await p.keyboard.press('Control+Enter')
    await pane.locator('.grid .c', { hasText: 'POLYGON' }).click({ button: 'right' })
    await p.getByRole('menuitem', { name: '在圖上檢視這一欄' }).click()
    await p.locator('.dlg svg.geo path').first().waitFor()
    assert.equal(await p.locator('.dlg svg.geo path, .dlg svg.geo circle').count(), 3)
    await shot(p, '24-geo')
    await p.keyboard.press('Escape')
  })
  test('compare rows, users, a template, automatic refresh, switches', async () => {
    const pane = p.locator('[role=tabpanel]:visible')
    ok(
      await db.run(
        "drop schema if exists shop2 cascade; create schema shop2; create table shop2.customers2 as select * from shop.customers; alter table shop2.customers2 add primary key (id); update shop2.customers2 set name = 'changed' where id = 1; delete from shop2.customers2 where id = 2"
      )
    )
    await p.locator('.side').getByRole('button', { name: '更多' }).click()
    await p.getByRole('menuitem', { name: '比較結構' }).click()
    await pane.getByRole('tab', { name: '資料', exact: true }).click()
    const bar = pane.locator('> .col > .col:visible > .bar').first()
    const pick = async (i: number, schema: string, table: string) => {
      await bar.locator('select[aria-label="以"], select[aria-label="變成與它相同："]').nth(i).selectOption({ label: '本機商店' })
      const s = bar.getByLabel('Schema').nth(i)
      await s.locator('option', { hasText: schema }).first().waitFor({ state: 'attached' })
      await s.selectOption(schema)
      const x = bar.getByLabel('資料表').nth(i)
      await x.locator(`option:text-is("${table}")`).waitFor({ state: 'attached' })
      await x.selectOption(table)
    }
    await pick(0, 'shop2', 'customers2')
    await pick(1, 'shop', 'customers')
    await bar.getByRole('button', { name: '比較' }).click()
    await pane.getByText('要新增 1').waitFor()
    await pane.getByText('不同 1').waitFor()
    await pane.locator('.grid .c.chg').waitFor()
    await shot(p, '25-rows')
    await pane.locator('> .col > .col:visible').getByRole('button', { name: '套用…' }).click()
    await p.locator('.dlg').getByRole('button', { name: '套用' }).click()
    await pane.getByText('兩邊資料相同').waitFor()
    assert.deepEqual(
      await db.rows('select count(*) from shop.customers a join shop2.customers2 b on a.id = b.id and a.name = b.name'),
      await db.rows('select count(*) from shop.customers')
    )
    await node('本機商店').click({ button: 'right' })
    await p.getByRole('menuitem', { name: '使用者與權限' }).click()
    await pane.getByText('postgres', { exact: true }).waitFor()
    await pane.getByRole('button', { name: '新增使用者…' }).click()
    await p.locator('.dlg input').first().fill('ui_user')
    await p.locator('.dlg input[type=password]').fill('secret-pw')
    await p.locator('.dlg').getByRole('button', { name: '下一步' }).click()
    await p.locator('.dlg pre', { hasText: 'CREATE ROLE "ui_user"' }).waitFor()
    await p.locator('.dlg').getByRole('button', { name: '執行' }).click()
    await pane.getByText('ui_user').first().click()
    await pane.getByRole('button', { name: '授權…' }).click()
    await p.locator('.dlg').getByLabel('Schema').selectOption('shop')
    await p.locator('.dlg').getByLabel('資料表').locator('option', { hasText: 'orders' }).waitFor({ state: 'attached' })
    await p.locator('.dlg').getByLabel('資料表').selectOption('orders')
    await p.locator('.dlg').getByRole('button', { name: '下一步' }).click()
    await p.locator('.dlg').getByRole('button', { name: '執行' }).click()
    await p.waitForTimeout(400)
    await pane.getByText('ui_user').first().click()
    await pane.locator('pre', { hasText: 'SELECT ON shop.orders' }).waitFor()
    await shot(p, '26-users')
    ok(await db.run('drop owned by ui_user; drop role ui_user'))
    await node('customers').dblclick()
    await pane.locator('.grid .c').first().waitFor()
    await pane.getByRole('button', { name: '自動重新整理…' }).click()
    await p.getByRole('menuitem', { name: '每 5 秒' }).click()
    await pane.locator('.status', { hasText: '已暫停' }).waitFor()
    await pane.getByRole('button', { name: '復原' }).click()
    await pane.locator('.status', { hasText: '5s' }).waitFor()
    ok(await db.run("update shop.customers set name = 'Fresh' where id = 3"))
    await pane.locator('.grid .c', { hasText: 'Fresh' }).waitFor({ timeout: 8000 })
    await pane.getByRole('button', { name: '匯出…' }).click()
    await p.locator('.dlg select').first().selectOption('template')
    await p.locator('.dlg').getByLabel('每一列').fill('- ${name|json}')
    await shot(p, '27-template')
    await p.locator('.dlg').getByRole('button', { name: '匯出' }).click()
    await p.locator('.dlg', { hasText: '已準備好' }).waitFor()
    await p.keyboard.press('Escape')
    await p.locator('.dlg').waitFor({ state: 'detached' })
  })
  test("a filter that came with someone else's file waits for a press", async () => {
    const id = JSON.parse(await p.evaluate(() => (window as any).docText)).tabs.find((x: any) => x.ds).ds,
      tab = {
        id: 'x',
        kind: 'data',
        title: 'customers',
        ds: 'unknown',
        dsName: '本機商店',
        ref: { schema: 'shop', name: 'customers', kind: 'table' },
        where: 'length(name) > 0'
      }
    assert.ok(id)
    const s = await h.page('workbench', { doc: { text: JSON.stringify({ version: 1, tabs: [tab], active: 'x' }) } })
    await s.getByText('這個分頁帶有篩選條件').waitFor()
    await s.waitForTimeout(400)
    assert.equal(await s.locator('.grid').count(), 0)
    // Nothing else on the tab may run it either.
    for (const name of ['計算總列數', '匯出…', '匯入檔案…', '在主控台開啟這個查詢', '停止查詢'])
      assert.equal(await s.getByRole('tabpanel').getByRole('button', { name, exact: true }).isDisabled(), true, name)
    assert.equal(await s.getByTitle(/^重新整理 \(/).isDisabled(), true)
    await s.keyboard.press('Control+r')
    await s.waitForTimeout(300)
    assert.equal(await s.locator('.grid').count(), 0)
    await s.getByRole('button', { name: '執行並載入' }).click()
    await s.locator('.grid .c').first().waitFor()
  })
  test("the menu of a tab from someone else's file brings no SQL of its own", async () => {
    const real = (await db.m['tree.objects']({ ds: db.ds, schema: 'shop' })).find((x) => x.name === 'total')!,
      tab = (id: string, detail: string) => ({
        id,
        kind: 'ddl',
        title: id,
        ds: 'unknown',
        dsName: '本機商店',
        ref: { schema: 'shop', name: 'total', kind: 'function', detail }
      }),
      forged = 'integer), "shop"."other"() CASCADE --',
      tabs = [tab('', forged), tab('bad', forged), tab('good', real.detail!)],
      s = await h.page('workbench', { doc: { text: JSON.stringify({ version: 1, tabs, active: 'bad' }) } }),
      drop = async (name: string) => {
        await s.locator('.tabs:not(.conns) .tab', { hasText: name }).click({ button: 'right' })
        await s.getByRole('menuitem', { name: '刪除…' }).click()
      }
    // One without an id is none.
    await s.locator('.tabs:not(.conns) .tab', { hasText: 'bad' }).waitFor()
    assert.deepEqual(await s.locator('.tabs:not(.conns) .tab').allInnerTexts(), ['bad', 'good'])
    await drop('bad')
    await s.locator('.toast.error', { hasText: '資料庫裡找不到「total」' }).waitFor()
    assert.equal(await s.locator('.dlg').count(), 0)
    await drop('good')
    assert.match(await s.locator('.dlg pre').innerText(), /^DROP FUNCTION "shop"."total"\([^()]*\);$/)
    await s.locator('.dlg').getByRole('button', { name: '取消' }).click()
    await s.close()
  })
  test('a refresh never moves an edit to another row', async () => {
    const pane = p.locator('[role=tabpanel]:visible'),
      order = () => pane.locator('.grid .r').evaluateAll((l) => l.map((x) => x.querySelectorAll('.c')[0]?.textContent))
    // PostgreSQL puts an updated row last, so the rows trade places.
    ok(
      await db.run(
        "drop table if exists shop.held; create table shop.held(id int primary key, n text); insert into shop.held values (1, 'a'), (2, 'b')"
      )
    )
    const swap = async () => ok(await db.run('update shop.held set n = n where id = (select id from shop.held limit 1)'))
    await node('本機商店').click({ button: 'right' })
    await p.getByRole('menuitem', { name: '重新整理' }).click()
    await node('held').waitFor()
    await node('held').dblclick()
    await cell(1, 0).filter({ hasText: /^2$/ }).waitFor()
    await pane.getByRole('button', { name: '自動重新整理…' }).click()
    await p.getByRole('menuitem', { name: '每 5 秒' }).click()
    await cell(0, 1).dblclick()
    await p.locator('.ed').fill('FOR-1')
    await swap()
    await p.waitForTimeout(6000)
    assert.deepEqual(await order(), ['1', '2'], 'waits for the editor')
    await p.keyboard.press('Enter')
    await pane.getByRole('button', { name: '預覽' }).click()
    assert.match(await p.locator('.dlg pre').innerText(), /'FOR-1' WHERE "id" = 1/)
    await p.locator('.dlg').getByRole('button', { name: '取消' }).click()
    await pane.getByRole('button', { name: '復原' }).click()
    // A menu and a selection belong to a row too.
    await p.waitForFunction(
      () =>
        [...document.querySelectorAll('[role=tabpanel] .grid')].find((g) => (g as HTMLElement).offsetParent)?.querySelector('.r .c')
          ?.textContent === '2',
      undefined,
      { timeout: 8000 }
    )
    await cell(0, 1).click({ button: 'right' })
    await swap()
    await p.waitForTimeout(6000)
    assert.deepEqual(await order(), ['2', '1'], 'waits for the menu')
    await menu('刪除／還原這一列')
    await pane.getByRole('button', { name: '預覽' }).click()
    assert.match(await p.locator('.dlg pre').innerText(), /DELETE FROM "shop"."held" WHERE "id" = 2/)
    await p.locator('.dlg').getByRole('button', { name: '取消' }).click()
    await pane.getByRole('button', { name: '復原' }).click()
    await cell(0, 1).click()
    await p.waitForFunction(
      () =>
        [...document.querySelectorAll('[role=tabpanel] .grid')].find((g) => (g as HTMLElement).offsetParent)?.querySelector('.r .c')
          ?.textContent === '1',
      undefined,
      { timeout: 8000 }
    )
    assert.equal(await pane.locator('.grid .c.s').count(), 0, 'the selection does not pass to another row')
    // A slow answer to a refresh by hand meets an edit made meanwhile.
    ok(await db.run('begin; lock table shop.held in access exclusive mode', { session: 'lock' }))
    await pane.getByTitle(/^重新整理 \(/).click()
    await cell(0, 1).dblclick()
    await p.locator('.ed').fill('LATE')
    await p.keyboard.press('Enter')
    ok(await db.run('update shop.held set n = n where id = 1; commit', { session: 'lock' }))
    await p.locator('.toast', { hasText: '保留目前的頁面' }).waitFor()
    await cell(0, 1).filter({ hasText: 'LATE' }).waitFor()
    await pane.getByRole('button', { name: /送出 1 個變更/ }).click()
    await p.locator('.dlg').getByRole('button', { name: '送出' }).click()
    await pane.getByRole('button', { name: /送出 1 個變更/ }).waitFor({ state: 'detached' })
    assert.deepEqual(await db.rows('select id, n from shop.held order by id'), [
      [1, 'LATE'],
      [2, 'b']
    ])
    await pane.getByRole('button', { name: '自動重新整理：' }).click()
    await p.getByRole('menuitem', { name: '關閉' }).click()
    ok(await db.run('drop table shop.held'))
  })
  test('a table: values by type, several cells, redo, filters, and columns that stay as they were left', async () => {
    ok(
      await db.run(`drop table if exists shop.kinds; drop type if exists shop.mood; create type shop.mood as enum ('sad', 'ok', 'happy');
      create table shop.kinds (id int primary key, mood shop.mood, done boolean not null default false, due date, at timestamptz, note text, ${Array.from({ length: 12 }, (_, i) => `x${i} text default 'wide column ${i}'`).join(', ')});
      insert into shop.kinds select i, (array['sad','ok','happy']::shop.mood[])[1 + i % 3], false, '2024-02-28', '2024-02-28 10:20:30.5+00', case when i % 4 = 0 then null else 'n' || i % 5 end from generate_series(1, 60) i`)
    )
    const pane = p.locator('.col[role=tabpanel]:visible'),
      head = (x: string) => pane.locator('.hc', { has: p.locator('span', { hasText: new RegExp(`^${x}$`) }) }),
      option = (x: string) => pane.getByRole('option', { name: x, exact: true }),
      where = pane.locator('.filter input').first(),
      open = async () => {
        await node('kinds').dblclick()
        await cell(0, 0)
          .filter({ hasText: /^\d+$/ })
          .waitFor()
      }
    await node('資料表').click({ button: 'right' })
    await menu('重新整理')
    await open()
    await head('id').click()
    await cell(0, 0).filter({ hasText: /^1$/ }).waitFor()
    // A list for an enumeration and for yes or no; what is typed narrows it.
    await cell(0, 1).dblclick()
    await option('happy').waitFor()
    assert.deepEqual(await pane.getByRole('option').allInnerTexts(), ['sad', 'ok', 'happy', 'NULL'])
    await shot(p, '32-choices')
    await option('happy').click()
    await cell(0, 1).filter({ hasText: 'happy' }).waitFor()
    await cell(1, 1).click()
    await p.keyboard.type('sa')
    assert.deepEqual(await pane.getByRole('option').allInnerTexts(), ['sad'])
    await p.keyboard.press('Enter')
    await cell(1, 1).filter({ hasText: 'sad' }).waitFor()
    await cell(0, 2).dblclick()
    assert.deepEqual(await pane.getByRole('option').allInnerTexts(), ['true', 'false'])
    await p.keyboard.press('ArrowUp')
    await p.keyboard.press('Enter')
    await cell(0, 2).filter({ hasText: 'true' }).waitFor()
    // Another day; the time and its zone stay.
    await cell(0, 4).dblclick()
    await pane.locator('.cal button[title="2024-02-29"]').click()
    assert.match(await pane.locator('.ed').inputValue(), /^2024-02-29 \d\d:20:30\.5/)
    await shot(p, '33-calendar')
    await p.keyboard.press('Enter')
    await cell(0, 4).filter({ hasText: '2024-02-29' }).waitFor()
    await cell(0, 3).dblclick()
    await pane.getByRole('button', { name: '下個月' }).click()
    await pane.locator('.cal button[title="2024-03-15"]').click()
    await p.keyboard.press('Enter')
    await cell(0, 3).filter({ hasText: '2024-03-15' }).waitFor()
    // One value for all that is selected, then back and again.
    await cell(2, 5).click()
    await cell(4, 5).click({ modifiers: ['Shift'] })
    await p.keyboard.type('same')
    await pane.getByText('套用到選取的 3 格').waitFor()
    await p.keyboard.press('Enter')
    for (const r of [2, 3, 4]) await cell(r, 5).filter({ hasText: 'same' }).waitFor()
    await p.keyboard.press('Control+z')
    await cell(3, 5).filter({ hasText: 'NULL' }).waitFor()
    await p.keyboard.press('Control+y')
    await cell(3, 5).filter({ hasText: 'same' }).waitFor()
    await pane.getByRole('button', { name: /送出 5 個變更/ }).click()
    await p.locator('.dlg').getByRole('button', { name: '送出' }).click()
    await pane.locator('.c.chg').first().waitFor({ state: 'detached' })
    assert.deepEqual(
      await db.rows("select id, mood::text, done, due::text, extract(day from at at time zone 'utc')::int, note from shop.kinds where id <= 5 order by id"),
      [
        [1, 'happy', true, '2024-03-15', 29, 'n1'],
        [2, 'sad', false, '2024-02-28', 28, 'n2'],
        [3, 'sad', false, '2024-02-28', 28, 'same'],
        [4, 'ok', false, '2024-02-28', 28, 'same'],
        [5, 'happy', false, '2024-02-28', 28, 'same']
      ]
    )
    // Filters: by the values of a column, with an operator, and one from before.
    await head('note').click({ button: 'right' })
    await menu('篩選…')
    const dlg = p.getByRole('dialog', { name: '篩選 note' })
    await dlg.getByRole('button', { name: '統計整張表' }).click()
    await dlg.getByText('整張表的所有值').waitFor()
    await dlg.getByRole('checkbox', { name: /^same 3$/ }).check()
    await dlg.getByRole('checkbox', { name: /^NULL/ }).check()
    await shot(p, '34-filter')
    await dlg.getByRole('button', { name: '套用' }).click()
    await pane.locator('.status', { hasText: '1–17' }).waitFor()
    assert.equal(await where.inputValue(), "(note = 'same' OR note IS NULL)")
    await cell(0, 0).click({ button: 'right' })
    await p.locator('.menu button', { hasText: '更多篩選' }).click()
    await p.locator('.menu button', { hasText: /^小於 / }).click()
    await pane.getByRole('button', { name: '清除篩選' }).click()
    await pane.locator('.status', { hasText: '1–60' }).waitFor()
    await where.press('ArrowDown')
    await menu("(note = 'same' OR note IS NULL)")
    await pane.locator('.status', { hasText: '1–' }).waitFor()
    await pane.getByRole('button', { name: '清除篩選' }).click()
    await pane.locator('.status', { hasText: '1–60' }).waitFor()
    // Columns: one stays in sight, one is hidden, one is wide; and so they are the next time.
    await head('mood').click({ button: 'right' })
    await menu('固定到這一欄')
    await head('due').click({ button: 'right' })
    await menu('隱藏欄位')
    const grip = (await head('note').locator('.rs').boundingBox())!,
      wide = (await head('note').boundingBox())!.width
    await p.mouse.move(grip.x + 3, grip.y + 8)
    await p.mouse.down()
    await p.mouse.move(grip.x + 83, grip.y + 8, { steps: 4 })
    await p.mouse.up()
    const left = async (x: string) => Math.round((await head(x).boundingBox())!.x),
      was = [await left('id'), await left('mood')]
    await pane.locator('.grid').evaluate((e) => (e.scrollLeft = 700))
    await head('x5').waitFor()
    assert.deepEqual([await left('id'), await left('mood')], was)
    await shot(p, '35-frozen')
    // What the keys go to comes out from below those that stay.
    await cell(0, 1).click()
    await p.keyboard.press('ArrowRight')
    const [mood, done] = [(await head('mood').boundingBox())!, (await head('done').boundingBox())!]
    assert.ok(done.x >= mood.x + mood.width - 1)
    await p.waitForTimeout(500)
    await p.locator('.tabs:not(.conns) .tab.on .x').click()
    await open()
    await pane.getByRole('button', { name: '顯示 1 個隱藏欄位' }).waitFor()
    assert.equal(await head('due').count(), 0)
    assert.equal(Math.round((await head('note').boundingBox())!.width - wide), 80)
    await pane.locator('.grid').evaluate((e) => (e.scrollLeft = 700))
    await head('x5').waitFor()
    assert.deepEqual([await left('id'), await left('mood')], was)
    await head('mood').click({ button: 'right' })
    await menu('取消固定欄位')
    await pane.locator('.hc.fz').first().waitFor({ state: 'detached' })
    await p.locator('.tabs:not(.conns) .tab.on .x').click()
    ok(await db.run('drop table shop.kinds; drop type shop.mood'))
    await node('資料表').click({ button: 'right' })
    await menu('重新整理')
  })
  test('the rows of a query are edited in place; a panel shows the whole value', async () => {
    ok(
      await db.run(`drop table if exists shop.stock; create table shop.stock (id int primary key, name text, body jsonb, on_sale boolean);
      insert into shop.stock select i, 'item ' || i, jsonb_build_object('text', repeat('long ', 700), 'n', i), false from generate_series(1, 5) i`)
    )
    const pane = p.locator('.col[role=tabpanel]:visible'),
      side = pane.getByRole('complementary', { name: '值與列面板' }),
      send = pane.getByRole('button', { name: /^送出 \d+ 個變更$/ }),
      run = async (text: string) => {
        await sql(text)
        await p.keyboard.press('Control+Enter')
      }
    await node('本機商店').click({ button: 'right' })
    await menu('新增主控台')
    await pane.getByLabel('Schema').selectOption('shop')
    await run('select id, name, upper(name) as loud, body, on_sale from stock order by id')
    await pane.locator('.hc', { hasText: 'loud' }).waitFor()
    // Once it is known whose rows these are.
    await pane.getByRole('button', { name: /^復原/ }).waitFor()
    await cell(0, 1).dblclick()
    await p.locator('.ed').fill('first')
    await p.keyboard.press('Enter')
    await cell(0, 1).filter({ hasText: 'first' }).waitFor()
    // What was worked out is shown, not edited.
    await cell(0, 2).dblclick()
    await p.locator('.dlg').getByRole('button', { name: '關閉' }).click()
    await cell(1, 4).dblclick()
    await pane.getByRole('option', { name: 'true' }).click()
    await cell(4, 0).click({ button: 'right' })
    await menu('刪除／還原選取的列')
    await pane.locator('.r.del').waitFor()
    // Sorted another way, the edits stay with their rows.
    await pane.locator('.hc', { hasText: 'id' }).first().click()
    await pane.locator('.hc', { hasText: 'id' }).first().click()
    await cell(4, 1).filter({ hasText: 'first' }).waitFor()
    await pane.locator('.hc', { hasText: 'id' }).first().click()
    // The panel: all of a value that the grid has only the beginning of.
    await cell(2, 3).click()
    await p.keyboard.press('F4')
    const whole = side.getByLabel('完整的值')
    for (let i = 0; i < 60 && (await whole.inputValue()).length < 3400; i++) await p.waitForTimeout(50)
    assert.equal(JSON.parse(await whole.inputValue()).n, 3)
    await shot(p, '36-panel')
    await side.getByRole('listitem').filter({ hasText: 'name' }).first().click()
    await pane.locator('.c.f', { hasText: 'item 3' }).waitFor()
    await whole.fill('from the panel')
    // Leaving it for another cell takes it along.
    await cell(3, 0).click()
    await cell(2, 1).filter({ hasText: 'from the panel' }).waitFor()
    await p.keyboard.press('Control+z')
    await cell(2, 1).filter({ hasText: 'item 3' }).waitFor()
    await p.keyboard.press('Control+y')
    await cell(2, 1).filter({ hasText: 'from the panel' }).waitFor()
    // Running it again would lose them.
    await p.locator('.col[role=tabpanel]:visible .cm-content').click()
    await p.keyboard.press('Control+Enter')
    await p.locator('.dlg', { hasText: '有 4 個變更尚未送出' }).getByRole('button', { name: '取消' }).click()
    await send.click()
    const text = await p.locator('.dlg pre').innerText()
    assert.match(text, /DELETE FROM "shop"."stock" WHERE "id" = 5/)
    assert.match(text, /UPDATE "shop"."stock" SET "name" = 'first' WHERE "id" = 1/)
    await p.locator('.dlg').getByRole('button', { name: '送出' }).click()
    // Read again: what the database makes of it is there as well.
    await cell(0, 2).filter({ hasText: 'FIRST' }).waitFor()
    await pane.locator('.status', { hasText: '4 列' }).waitFor()
    assert.equal(await send.count(), 0)
    assert.deepEqual(await db.rows('select id, name, on_sale from shop.stock order by id'), [
      [1, 'first', false],
      [2, 'item 2', true],
      [3, 'from the panel', false],
      [4, 'item 4', false]
    ])
    // Not where the rows are of more than one table, or their key is missing.
    for (const q of ['select name from stock', 'select s.id, s.name from stock s join products c on c.id = s.id']) {
      await run(q)
      await pane.locator('.status', { hasText: '4 列' }).waitFor()
      await p.waitForTimeout(400)
      assert.equal(await pane.getByRole('button', { name: /^復原/ }).count(), 0, q)
    }
    // It is there for tables too.
    await node('資料表').click({ button: 'right' })
    await menu('重新整理')
    await node('stock').dblclick()
    await cell(1, 1).filter({ hasText: /item 2|from|item 4|first/ }).click()
    await side.getByRole('listitem').filter({ hasText: 'on_sale' }).waitFor()
    await whole.fill('typed beside')
    await whole.press('Control+Enter')
    await p.locator('.dlg pre', { hasText: "'typed beside'" }).waitFor()
    await p.locator('.dlg').getByRole('button', { name: '取消' }).click()
    await pane.getByRole('button', { name: '值與列面板 (F4)' }).click()
    await side.waitFor({ state: 'detached' })
    await p.locator('.tabs:not(.conns) .tab.on .x').click()
    await p.locator('.dlg').getByRole('button').last().click()
    ok(await db.run('drop table shop.stock'))
    await node('資料表').click({ button: 'right' })
    await menu('重新整理')
  })
  test('pins, what was opened lately, saved queries, and a search over all connections', async () => {
    const pane = p.locator('.col[role=tabpanel]:visible'),
      dlg = p.locator('.dlg'),
      option = (x: string | RegExp) => dlg.getByRole('option', { name: x }),
      tools = () => p.locator('.side').getByRole('button', { name: '更多' }).click()
    await node('products').click({ button: 'right' })
    await menu('釘選')
    const pin = p.locator('.node[aria-level="2"]', { hasText: 'products' })
    await pin.waitFor()
    await shot(p, '37-pin')
    // It opens like the table it stands for.
    await pin.dblclick()
    await cell(0, 1).filter({ hasText: '商品' }).waitFor()
    await p.locator('.tabs:not(.conns) .tab.on .x').click()
    await p.keyboard.press('Control+Shift+O')
    await option(/products.*釘選/).waitFor()
    await dlg.getByRole('option', { name: /最近/ }).first().waitFor()
    // One name in two connections; which one it is, is said.
    const all = dlg.getByRole('checkbox', { name: '所有連線' })
    if (await all.count()) await all.check()
    await dlg.getByLabel('物件名稱').fill('order_items')
    await option(/order_items.*本機商店 · shop/).waitFor()
    await option(/order_items.*經由 SSH · shop/).waitFor()
    await shot(p, '38-everywhere')
    // Those that are off stay off until it is asked for.
    await dlg.getByRole('button', { name: /^連線並尋找其他/ }).waitFor()
    await p.keyboard.press('Escape')
    // A query with a name.
    await node('本機商店').click({ button: 'right' })
    await menu('新增主控台')
    await sql('select count(*) as many from shop.products')
    const bar = pane.locator('.bar').first(),
      more = () => bar.getByRole('button', { name: '更多執行方式' }).click()
    await more()
    await menu('儲存查詢…')
    await dlg.locator('input').fill('商品總數')
    await dlg.getByRole('button', { name: '儲存' }).click()
    await p.locator('.tabs:not(.conns) .tab.on', { hasText: '商品總數' }).waitFor()
    // Kept, so it goes without a question.
    await p.locator('.tabs:not(.conns) .tab.on .x').click()
    await p.waitForTimeout(200)
    assert.equal(await dlg.count(), 0)
    await tools()
    await menu('已存查詢…')
    await dlg.getByRole('button', { name: '商品總數' }).click()
    await pane.getByRole('button', { name: '執行', exact: true }).click()
    await cell(0, 0).filter({ hasText: /^40$/ }).waitFor()
    await p.locator('.tabs:not(.conns) .tab.on .x').click()
    await p.keyboard.press('Control+Shift+O')
    await dlg.getByLabel('物件名稱').fill('商品總')
    await option(/商品總數.*已存查詢/).waitFor()
    await p.keyboard.press('Escape')
    await tools()
    await menu('已存查詢…')
    await dlg.getByRole('button', { name: '刪除…' }).click()
    await dlg.last().getByRole('button', { name: '刪除' }).click()
    await dlg.getByText('還沒有已存查詢').waitFor()
    await p.keyboard.press('Escape')
    await pin.click({ button: 'right' })
    await menu('取消釘選')
    await pin.waitFor({ state: 'detached' })
  })
  test('a connection that needs care', async () => {
    const pane = p.locator('.col[role=tabpanel]:visible'),
      dlg = p.locator('.dlg'),
      care = async (on: boolean) => {
        await node('本機商店').click({ button: 'right' })
        await menu('設定…')
        await dlg.getByRole('button', { name: '進階' }).or(dlg.getByRole('tab', { name: '進階' })).first().click()
        await dlg.getByRole('checkbox', { name: /^預設手動提交/ }).setChecked(on)
        await dlg.getByRole('button', { name: '儲存' }).click()
        await dlg.waitFor({ state: 'detached' })
      }
    ok(await db.run('drop table if exists shop.precious; create table shop.precious as select generate_series(1, 3) as id'))
    await care(true)
    await p.locator('.node', { hasText: '本機商店' }).first().filter({ hasText: '正式' }).waitFor()
    await node('本機商店').click({ button: 'right' })
    await menu('新增主控台')
    await pane.getByRole('button', { name: '手動交易' }).waitFor()
    await pane.locator('.chip', { hasText: '正式' }).waitFor()
    // Enter is no answer here, not even to an insert.
    await sql('insert into shop.precious values (4)')
    await p.keyboard.press('Control+Enter')
    await dlg.waitFor()
    await p.keyboard.press('Enter')
    await dlg.waitFor({ state: 'detached' })
    assert.deepEqual(await db.rows('select count(*)::int from shop.precious'), [[3]])
    await sql('delete from shop.precious where id = 1')
    await p.keyboard.press('Control+Enter')
    const yes = dlg.getByRole('button', { name: '執行' })
    assert.equal(await yes.isDisabled(), true)
    await dlg.getByLabel('連線名稱').fill('本機')
    assert.equal(await yes.isDisabled(), true)
    await dlg.getByLabel('連線名稱').fill('本機商店')
    await shot(p, '39-care')
    await yes.click()
    await pane.locator('.log', { hasText: 'delete from shop.precious' }).waitFor()
    // Not final before it is committed.
    assert.deepEqual(await db.rows('select count(*)::int from shop.precious'), [[3]])
    await pane.getByRole('button', { name: '提交', exact: true }).click()
    await pane.locator('.log', { hasText: '已提交' }).waitFor()
    assert.deepEqual(await db.rows('select count(*)::int from shop.precious'), [[2]])
    // A column goes with what is in it, whoever takes it away.
    await sql('alter table shop.precious drop column id')
    await p.keyboard.press('Control+Enter')
    assert.equal(await yes.isDisabled(), true)
    await dlg.getByRole('button', { name: '取消' }).click()
    ok(await db.run('alter table shop.precious add column note text'))
    await node('資料表').first().click({ button: 'right' })
    await menu('重新整理')
    await node('precious').click({ button: 'right' })
    await menu('修改資料表…')
    await dlg.getByRole('button', { name: '刪除欄位' }).last().click()
    await dlg.getByRole('button', { name: '檢視 SQL' }).click()
    await dlg.getByRole('button', { name: '執行' }).click()
    await dlg.getByLabel('連線名稱').waitFor()
    assert.equal(await dlg.last().getByRole('button', { name: '執行' }).isDisabled(), true)
    await dlg.getByLabel('連線名稱').fill('本機商店')
    await dlg.last().getByRole('button', { name: '執行' }).click()
    await dlg.first().waitFor({ state: 'detached' })
    assert.deepEqual(
      await db.rows("select column_name::text from information_schema.columns where table_schema = 'shop' and table_name = 'precious'"),
      [['id']]
    )
    // Nobody knows what a file does.
    await node('shop').click({ button: 'right' })
    const inMenu = p.locator('.menu button', { hasText: '執行 SQL 檔…' })
    if (!(await inMenu.count())) await p.locator('.menu button', { hasText: '匯出與匯入' }).click()
    await inMenu.click()
    await dlg
      .locator('input[type=file]')
      .setInputFiles({ name: 'x.sql', mimeType: 'application/sql', buffer: Buffer.from('delete from shop.precious;') })
    await dlg.getByRole('button', { name: '執行' }).click()
    await dlg.getByLabel('連線名稱').waitFor()
    await p.keyboard.press('Escape')
    await dlg.getByLabel('連線名稱').waitFor({ state: 'detached' })
    await p.keyboard.press('Escape')
    await dlg.waitFor({ state: 'detached' })
    assert.deepEqual(await db.rows('select count(*)::int from shop.precious'), [[2]])
    // An import that empties the table first.
    await node('precious').click({ button: 'right' })
    await menu('匯出與匯入')
    await menu(/^匯入檔案/)
    await dlg.locator('input[type=file]').setInputFiles({ name: 'x.csv', mimeType: 'text/csv', buffer: Buffer.from('id\n9\n') })
    await dlg.getByRole('checkbox', { name: '匯入前先清空資料表' }).check()
    await dlg.getByRole('button', { name: '匯入 1 列' }).click()
    await dlg.getByLabel('連線名稱').waitFor()
    assert.equal(await dlg.getByRole('button', { name: '清空並匯入' }).isDisabled(), true)
    await dlg.getByLabel('連線名稱').fill('本機商店')
    await dlg.getByRole('button', { name: '清空並匯入' }).click()
    await p.locator('.toast', { hasText: '已匯入 1 列' }).waitFor()
    assert.deepEqual(await db.rows('select id from shop.precious'), [[9]])
    // A comparison that deletes what is only on one side.
    ok(await db.run('create table shop.few (id int primary key); create table shop.lots (id int primary key); insert into shop.few values (1); insert into shop.lots values (1), (2)'))
    await p.locator('.side').getByRole('button', { name: '更多' }).click()
    await p.getByRole('menuitem', { name: '比較結構' }).click()
    const side = p.locator('[role=tabpanel]:visible')
    await side.getByRole('tab', { name: '資料', exact: true }).click()
    const at = side.locator('> .col > .col:visible > .bar').first()
    for (const [i, table] of ['lots', 'few'].entries()) {
      await at.locator('select[aria-label="以"], select[aria-label="變成與它相同："]').nth(i).selectOption({ label: '本機商店' })
      const schema = at.getByLabel('Schema').nth(i)
      await schema.locator('option', { hasText: 'shop' }).first().waitFor({ state: 'attached' })
      await schema.selectOption('shop')
      const pick = at.getByLabel('資料表').nth(i)
      await pick.locator(`option:text-is("${table}")`).waitFor({ state: 'attached' })
      await pick.selectOption(table)
    }
    await at.getByRole('button', { name: '比較' }).click()
    await side.getByText('多出 1').waitFor()
    if (!(await side.getByRole('checkbox', { name: /多出/ }).isChecked())) await side.getByRole('checkbox', { name: /多出/ }).check()
    await side.locator('> .col > .col:visible').getByRole('button', { name: '套用…' }).click()
    await dlg.getByLabel('連線名稱').waitFor()
    assert.equal(await dlg.getByRole('button', { name: '套用' }).isDisabled(), true)
    await dlg.getByLabel('連線名稱').fill('本機商店')
    await dlg.getByRole('button', { name: '套用' }).click()
    await side.getByText('兩邊資料相同').waitFor()
    assert.deepEqual(await db.rows('select id from shop.lots'), [[1]])
    await p.locator('.tabs:not(.conns) .tab.on .x').click()
    await p.locator('.tabs.conns .tab', { hasText: '本機商店' }).click()
    ok(await db.run('drop table shop.few, shop.lots'))
    // What the explorer runs is committed by itself, and asks for the name as well.
    await node('資料表').first().click({ button: 'right' })
    await menu('重新整理')
    await node('precious').click({ button: 'right' })
    await menu(/^刪除/)
    await dlg.getByLabel('連線名稱').fill('本機商店')
    await dlg.locator('footer .btn').last().click()
    await node('precious').waitFor({ state: 'detached' })
    assert.deepEqual(await db.rows("select to_regclass('shop.precious')::text"), [[null]])
    await care(false)
    await p.locator('.tabs:not(.conns) .tab', { hasText: '本機商店' }).last().click()
    await p.locator('.tabs:not(.conns) .tab.on .x').click()
    // The last statement there was never run.
    await dlg.getByRole('button', { name: '捨棄並關閉' }).click()
  })
  test('a dialog leaves the session that all share as it was', async () => {
    const pane = p.locator('.col[role=tabpanel]:visible'),
      dlg = p.locator('.dlg'),
      share = async (how: string) => {
        await node('本機商店').click({ button: 'right' })
        await menu('設定…')
        await dlg.getByRole('button', { name: '進階' }).or(dlg.getByRole('tab', { name: '進階' })).first().click()
        await dlg.getByLabel('Session', { exact: true }).selectOption(how)
        await dlg.getByRole('button', { name: '儲存' }).click()
        // A console of an earlier step has a transaction open.
        const ends = dlg.getByRole('button', { name: '中斷並復原' })
        await ends.waitFor({ timeout: 700 }).catch(() => {})
        if (await ends.count()) await ends.click()
        await dlg.first().waitFor({ state: 'detached' })
      },
      drop = async (name: string) => {
        await node('資料表').first().click({ button: 'right' })
        await menu('重新整理')
        await node(name).click({ button: 'right' })
        await menu(/^刪除/)
        await dlg.locator('footer .btn').last().click()
      },
      there = async (name: string) => (await db.rows(`select to_regclass('shop.${name}') is not null`))[0]![0]
    ok(await db.run('drop table if exists shop.one, shop.two; create table shop.one (id int); create table shop.two (id int)'))
    await share('all')
    await node('本機商店').click({ button: 'right' })
    await menu('新增主控台')
    await pane.getByRole('button', { name: '自動提交' }).click()
    if (await p.locator('.menu').count()) await menu('手動')
    await pane.getByRole('button', { name: '手動交易' }).waitFor()
    await drop('one')
    await node('one').waitFor({ state: 'detached' })
    assert.equal(await there('one'), false)
    await pane.getByRole('button', { name: '手動交易' }).waitFor()
    // It would end with what the dialog does.
    await sql('insert into shop.two values (1)')
    await p.keyboard.press('Control+Enter')
    await dlg.getByRole('button', { name: '執行' }).click()
    await pane.locator('.log', { hasText: 'insert into shop.two' }).waitFor()
    await drop('two')
    await p.locator('.toast', { hasText: '共用同一個工作階段' }).waitFor()
    assert.equal(await there('two'), true)
    await pane.getByRole('button', { name: '回復', exact: true }).click()
    await pane.locator('.log', { hasText: '已回復' }).waitFor()
    assert.deepEqual(await db.rows('select count(*)::int from shop.two'), [[0]])
    await pane.getByRole('button', { name: '手動交易' }).click()
    if (await p.locator('.menu').count()) await menu('自動')
    await pane.getByRole('button', { name: '自動提交' }).waitFor()
    // Several statements go together, whether they work or not, and the consoles still commit by themselves.
    const add = async (types: string[]) => {
      await node('two').click({ button: 'right' })
      await menu('修改資料表…')
      for (const [i, type] of types.entries()) {
        await dlg.getByRole('button', { name: '新增欄位' }).click()
        await dlg.locator('input[aria-label=名稱]').last().fill(`${type}_${i}`)
        await dlg.locator('input[aria-label=型別]').last().fill(type)
      }
      await dlg.getByRole('button', { name: '檢視 SQL' }).click()
      await dlg.getByRole('button', { name: '執行' }).click()
    }
    const columns = async () =>
      (await db.rows("select count(*)::int from information_schema.columns where table_schema = 'shop' and table_name = 'two'"))[0]![0]
    await add(['text', 'nosuchtype'])
    await p.locator('.toast', { hasText: '已全部回復' }).waitFor()
    assert.equal(await columns(), 1)
    await dlg.getByRole('button', { name: '取消' }).click()
    await pane.getByRole('button', { name: '自動提交' }).waitFor()
    await add(['text', 'date'])
    await dlg.waitFor({ state: 'detached' })
    assert.equal(await columns(), 3)
    await sql('insert into shop.two (id) values (5)')
    await p.keyboard.press('Control+Enter')
    await dlg.getByRole('button', { name: '執行' }).click()
    await pane.locator('.log', { hasText: 'values (5)' }).waitFor()
    assert.deepEqual(await db.rows('select id from shop.two'), [[5]])
    await p.locator('.tabs:not(.conns) .tab.on .x').click()
    await p.waitForTimeout(300)
    if (await dlg.count()) await dlg.getByRole('button').last().click()
    await share('')
    ok(await db.run('drop table shop.two'))
    await node('資料表').first().click({ button: 'right' })
    await menu('重新整理')
  })
  test('agents read a connection only while it is open to them', async () => {
    const a = agent(tmpdir()),
      row = p.locator('.node', { has: p.locator('.nm', { hasText: /^本機商店$/ }) }).first(),
      names = async () => (await a.tool('list_connections')).connections.map((x: { name: string }) => x.name)
    try {
      assert.deepEqual(await names(), [])
      await row.click({ button: 'right' })
      await menu('MCP 設定…')
      const dlg = p.getByRole('dialog', { name: 'MCP 設定' })
      await dlg.locator('pre', { hasText: 'mcp.cjs' }).waitFor()
      assert.equal(await dlg.getByRole('checkbox', { name: /^本機商店/ }).isChecked(), true)
      assert.equal(await dlg.getByText('目前無法服務 agent').count(), 0)
      await shot(p, '31-agents')
      // Nothing is open before it is saved.
      assert.deepEqual(await names(), [])
      await dlg.getByRole('button', { name: '儲存' }).click()
      await row.locator('.nt', { hasText: 'agent' }).waitFor()
      assert.deepEqual(await names(), ['本機商店'])
      assert.deepEqual((await a.tool('execute_query', { connection: '本機商店', query: 'select 40 + 2 as n' })).rows, [[42]])
      await p.locator('.conns .tab', { hasText: '本機商店' }).first().click()
      await p.locator('.side').getByRole('button', { name: '更多' }).click()
      await menu('查詢歷史')
      await p.locator('.log:visible').locator('..').getByRole('button', { name: '重新整理' }).click()
      await p.locator('.log:visible .e', { hasText: 'select 40 + 2' }).getByText('· agent').waitFor()
      await row.click({ button: 'right' })
      await menu('不再讓 agent 查詢')
      await row.locator('.nt', { hasText: 'agent' }).waitFor({ state: 'detached' })
      assert.deepEqual(await names(), [])
    } finally {
      a.p.kill()
    }
  })
  test('the theme follows Orca while the window is open', async () => {
    const pane = p.locator('[role=tabpanel]:visible'),
      theme = async (dark: boolean) => {
        await p.evaluate((d) => (window as any).setTheme(d), dark)
        await p.waitForTimeout(350)
      }
    // Every visible text against what is painted behind it. Returns the ones that are hard to read.
    const faint = () =>
        p.evaluate(() => {
          const x = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
          x.canvas.width = x.canvas.height = 1
          const rgba = (c: string) => {
            x.clearRect(0, 0, 1, 1)
            x.fillStyle = c
            x.fillRect(0, 0, 1, 1)
            const d = x.getImageData(0, 0, 1, 1).data
            return [d[0]!, d[1]!, d[2]!, d[3]! / 255]
          }
          const over = (a: number[], b: number[]) => [0, 1, 2].map((i) => a[i]! * a[3]! + b[i]! * (1 - a[3]!)).concat(1),
            lum = (c: number[]) =>
              c
                .slice(0, 3)
                .map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
                .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i]!, 0)
          const out: string[] = []
          for (const e of document.querySelectorAll<HTMLElement>('body *')) {
            if (
              ![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim()) ||
              e.closest('script, style, svg, option, :disabled') ||
              !e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
            )
              continue
            const chain: number[][] = []
            for (let n: HTMLElement | null = e; n; n = n.parentElement) chain.push(rgba(getComputedStyle(n).backgroundColor))
            const back = chain.reverse().reduce((b, c) => over(c, b), [255, 255, 255, 1]),
              a = lum(over(rgba(getComputedStyle(e).color), back)),
              b = lum(back),
              r = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
            if (r < 3) out.push(`${e.className || e.tagName} "${e.textContent!.trim().slice(0, 20)}" ${r.toFixed(1)}`)
          }
          return [...new Set(out)]
        }),
      paper = () => p.evaluate(() => getComputedStyle(document.body).backgroundColor)
    await node('本機商店').click({ button: 'right' })
    await p.getByRole('menuitem', { name: '新增主控台' }).click()
    const cm = pane.locator('.cm-content')
    await cm.click()
    await p.keyboard.type("select id, name from shop.customers where name <> 'x' -- 註解")
    await p.keyboard.press('Control+Enter')
    await pane.locator('.grid .c').first().waitFor()
    const light = await paper()
    assert.deepEqual(await faint(), [], 'light')
    await p.evaluate(() => {
      ;(window as any).sameWindow = 1
    })
    await theme(true)
    assert.notEqual(await paper(), light)
    assert.deepEqual(await faint(), [], 'console, dark')
    assert.equal(await p.evaluate(() => (window as any).sameWindow), 1)
    assert.match(await cm.innerText(), /customers where name/)
    await cm.click()
    await p.keyboard.press('Control+f')
    await p.locator('.cm-search').waitFor()
    assert.deepEqual(await faint(), [], 'search, dark')
    const field = () =>
        p
          .locator('.cm-search input')
          .first()
          .evaluate((e) => {
            const s = getComputedStyle(e)
            return [s.color, s.borderTopColor, getComputedStyle(document.querySelector('.cm-panels')!).backgroundColor]
          }),
      /* CodeMirror marks an editor with a class for its own light or dark colours. */ editorDark = () =>
        p.locator('.cm-editor:visible').evaluate((e) => e.className),
      inDark = [await field(), await editorDark()]
    await shot(p, '28-dark-console')
    await theme(false)
    assert.equal(await paper(), light)
    {
      const now = [await field(), await editorDark()]
      for (const i of [0, 1]) assert.notDeepEqual(now[i], inDark[i], `editor ${i}`)
    }
    assert.deepEqual(await faint(), [], 'search, light')
    await p.keyboard.press('Escape')
    await cm.click()
    await p.keyboard.press('Control+End')
    await p.keyboard.press('Enter')
    await p.keyboard.type('sel')
    await p.locator('.cm-tooltip-autocomplete').waitFor()
    await theme(true)
    assert.deepEqual(await faint(), [], 'completion, dark')
    await shot(p, '29-dark-completion')
    await p.keyboard.press('Escape')
    // Every kind of tab that is open, in both themes.
    const seen = new Set<string>()
    for (const c of await p.locator('.conns .tab').all()) {
      await c.click()
      for (const x of await p.locator('.tabs:not(.conns) .tab').all()) {
        await x.click()
        await p.waitForTimeout(120)
        const name = (await x.innerText()).trim()
        if (seen.has(name)) continue
        seen.add(name)
        assert.deepEqual(await faint(), [], `${name}, dark`)
        await theme(false)
        assert.deepEqual(await faint(), [], `${name}, light`)
        await theme(true)
      }
    }
    assert.ok(seen.size > 4)
    await p.getByRole('button', { name: '新增資料來源' }).first().click()
    await p.locator('.dlg').waitFor()
    assert.deepEqual(await faint(), [], 'dialog, dark')
    await shot(p, '30-dark-dialog')
    await theme(false)
    assert.deepEqual(await faint(), [], 'dialog, light')
    await p.keyboard.press('Escape')
  })
  test('a console that is open keeps nothing of another address', async () => {
    const list = p.locator('.cm-tooltip-autocomplete li'),
      type = async (text: string) => {
        await p.keyboard.press('Escape')
        await sql('x')
        await p.keyboard.press('Control+a')
        await p.keyboard.press('Backspace')
        await p.keyboard.type(text, { delay: 5 })
      }
    await node('本機商店').click({ button: 'right' })
    await menu('新增主控台')
    await p.locator('.col[role=tabpanel]:visible').getByLabel('Schema').selectOption('shop')
    // Another address is another database, though the console is open: nothing of the old one is left, and nobody connects for that.
    const ask = <T>(m: string, x: unknown = {}) =>
        p.evaluate(
          async ([m, x]) => {
            const r = await (window as any).orca.plugin.request('rpc', { m, p: x })
            if (r.error) throw new Error(r.error.message)
            return JSON.parse(r.s ?? 'null')
          },
          [m, JSON.stringify(x)] as const
        ) as Promise<T>,
      [src] = (await ask<{ sources: DataSource[] }>('hello')).sources.filter((x) => x.name === '本機商店'),
      offered = async () => {
        await type('select * from customers where em')
        await p.waitForTimeout(300)
        return (await list.allInnerTexts()).filter((x) => /varchar\(120\)/.test(x)).length
      }
    assert.equal(await offered(), 1)
    // Another way to a machine that has nothing to do with it changes nothing.
    await ask('route.set', { place: 'elsewhere', alias: '' })
    await p.waitForTimeout(500)
    assert.equal(await offered(), 1)
    await ask('route.set', { place: 'elsewhere', alias: null })
    await ask('ds.save', { source: { ...src!, port: 1 }, force: true })
    await p.waitForTimeout(500)
    assert.equal(await offered(), 0, 'the columns of the other server are not offered')
    await ask('ds.save', { source: src!, force: true })
    await node('本機商店').click({ button: 'right' })
    await menu('重新整理')
    for (let n = 0; !(await offered()); n++) assert.ok(n < 20, 'they are there again')
  })
  test('a schema that is chosen and dropped is offered no more, also when it was the last one', async () => {
    const pane = p.locator('.col[role=tabpanel]:visible'),
      list = p.locator('.cm-tooltip-autocomplete li'),
      offered = async () => {
        await p.keyboard.press('Escape')
        await sql('select * from only_here where ')
        await p.keyboard.press('Control+End')
        await p.keyboard.type('sol', { delay: 5 })
        await p.waitForTimeout(300)
        return (await list.allInnerTexts()).some((x) => x.includes('solitary'))
      }
    ok(await db.run('create schema odbt_last; create table odbt_last.only_here(solitary int)'))
    await node('本機商店').click({ button: 'right' })
    await menu('重新整理')
    await node('本機商店').click({ button: 'right' })
    await menu('新增主控台')
    await pane.getByLabel('Schema').selectOption('odbt_last')
    for (let n = 0; !(await offered()); n++) assert.ok(n < 20, 'its column is offered')
    ok(await db.run('drop schema odbt_last cascade'))
    await node('本機商店').click({ button: 'right' })
    await menu('重新整理')
    for (let n = 0; await offered(); n++) assert.ok(n < 20, 'its column is offered no more')
  })
  test('the schemas come to a console that is open once there is a line, and again when another way leads there', async () => {
    const pane = p.locator('.col[role=tabpanel]:visible'),
      options = () => pane.getByLabel('Schema').locator('option').allInnerTexts(),
      ask = (m: string, x: unknown) =>
        p.evaluate(
          async ([m, x]) => {
            const r = await (window as any).orca.plugin.request('rpc', { m, p: x })
            if (r.error) throw new Error(r.error.message)
            return JSON.parse(r.s ?? 'null')
          },
          [m, JSON.stringify(x)] as const
        ) as Promise<any>,
      /** The first line is let in, and cut without a word after a while. */
      slow = { first: false },
      lines = { n: 0 },
      late = net.createServer((a) => {
        lines.n++
        a.on('error', () => {})
        if (slow.first) {
          slow.first = false
          setTimeout(() => a.destroy(), 1500)
          return
        }
        const b = net.connect(pg.port, pg.host)
        for (const [x, y] of [
          [a, b],
          [b, a]
        ] as const) {
          x.pipe(y)
          x.on('error', () => y.destroy())
          x.on('close', () => y.destroy())
        }
      }),
      listen = (port: number) => new Promise<void>((ok) => late.listen(port, '127.0.0.1', ok))
    await listen(0)
    const { port } = late.address() as net.AddressInfo
    await new Promise((ok) => late.close(ok))
    const source = { id: 'late', name: '晚到的', kind: 'postgres', host: '127.0.0.1', port, user: 'postgres' }
    try {
      await ask('ds.save', { source, secrets: { password: PW } })
      await node('晚到的').click({ button: 'right' })
      await menu('新增主控台')
      await pane.getByText('ECONNREFUSED').first().waitFor()
      await listen(port)
      await ask('tree.schemas', { ds: 'late' })
      for (let n = 0; !(await options()).includes('shop'); n++) {
        assert.ok(n < 30, 'they come with the connection')
        await p.waitForTimeout(100)
      }
      ok(await db.run('create schema odbt_moved'))
      const other = () => h.events.push({ n: h.events.length + 1, event: 'structure', payload: { ds: 'late', gone: true } }),
        live = async () => (await ask('hello', {})).connected.includes('late')
      other()
      for (let n = 0; !(await options()).includes('odbt_moved'); n++) {
        assert.ok(n < 30, 'they are those of the other way')
        await p.waitForTimeout(100)
      }
      // One that was disconnected is not connected again for that, and shows nothing of before.
      await ask('ds.disconnect', { id: 'late' })
      await p.waitForTimeout(300)
      other()
      await p.waitForTimeout(700)
      assert.equal(await live(), false)
      assert.ok(!(await options()).includes('odbt_moved'), 'nothing of the way before')
      // Nor by what was asked before that, and is answered after it.
      await ask('tree.schemas', { ds: 'late' })
      for (let n = 0; !(await options()).includes('odbt_moved'); n++) {
        assert.ok(n < 30, 'they are back')
        await p.waitForTimeout(100)
      }
      await p.evaluate(() => {
        const w = window as any,
          f = w.fetch
        w.held = 0
        w.go = []
        w.fetch = async (u: string, o: any) => {
          const r = await f(u, o)
          if (w.held !== undefined && String(o?.body).includes('tree.kept')) {
            w.held++
            await new Promise<void>((ok) => w.go.push(ok))
          }
          return r
        }
        // The answer is there as soon as it is told, before anything is drawn again.
        w.orca.plugin.on('structure', (x: any) => {
          if (!x.gone || w.held === undefined) return
          w.held = undefined
          for (const g of w.go) g()
        })
      })
      // What is kept is old by that, so the database would be asked.
      await ask('tree.changed', { ds: 'late' })
      await p.waitForFunction(() => (window as any).held > 0)
      await ask('ds.disconnect', { id: 'late' })
      const before = lines.n
      other()
      await p.waitForTimeout(700)
      assert.deepEqual([await live(), lines.n], [false, before], 'what was asked before connects no more')
      // What asks first is cut only after somebody else got there.
      slow.first = true
      await node('晚到的').click({ button: 'right' })
      await menu('新增主控台')
      await p.waitForTimeout(300)
      await ask('exec.start', { ds: 'late', session: 'other', maxRows: 1, statements: [{ text: 'select 1' }] })
      for (let n = 0; !(await options()).includes('odbt_moved'); n++) {
        assert.ok(n < 40, 'it asks again by itself')
        await p.waitForTimeout(100)
      }
    } finally {
      await ask('ds.delete', { id: 'late', force: true }).catch(() => {})
      late.close()
      ok(await db.run('drop schema if exists odbt_moved'))
    }
  })
  test('a console says why the structure of its schema could not be read, once', async () => {
    const pane = p.locator('.col[role=tabpanel]:visible'),
      ask = (m: string, x: unknown) =>
        p.evaluate(
          async ([m, x]) => {
            const r = await (window as any).orca.plugin.request('rpc', { m, p: x })
            if (r.error) throw new Error(r.error.message)
          },
          [m, JSON.stringify(x)] as const
        )
    // A database of its own, where nobody else waits for what is locked.
    await db.run('drop database if exists odbt_dark with (force)')
    ok(await db.run('create database odbt_dark'))
    const held = await connect({ kind: 'postgres', ...pg, user: 'postgres', database: 'odbt_dark' })
    try {
      ok(await held.run('begin; lock table pg_catalog.pg_attrdef in access exclusive mode'))
      await ask('ds.save', {
        source: { id: 'dark', name: '暗的', kind: 'postgres', ...pg, user: 'postgres', database: 'odbt_dark', session: { startup: 'set lock_timeout = 200' } },
        secrets: { password: PW }
      })
      await node('暗的').click({ button: 'right' })
      await menu('新增主控台')
      const said = pane.getByText('讀不到 public 的結構，補全可能缺少欄位')
      await said.first().waitFor()
      assert.match(await said.first().innerText(), /lock timeout/)
      await ask('tree.changed', { ds: 'dark' })
      await p.waitForTimeout(1200)
      assert.equal(await said.count(), 1)
    } finally {
      await held.run('rollback')
      await held.service.stop()
      await ask('ds.delete', { id: 'dark', force: true }).catch(() => {})
      ok(await db.run('drop database if exists odbt_dark with (force)'))
    }
  })
  test('what may not be read any more goes from every console that shows it, with the reason', async () => {
    const pane = p.locator('.col[role=tabpanel]:visible'),
      list = p.locator('.cm-tooltip-autocomplete li'),
      ask = (m: string, x: unknown) =>
        p.evaluate(
          async ([m, x]) => {
            const r = await (window as any).orca.plugin.request('rpc', { m, p: x })
            if (r.error) throw new Error(r.error.message)
          },
          [m, JSON.stringify(x)] as const
        ),
      offered = async () => {
        await p.keyboard.press('Escape')
        await sql('select * from only_here where ')
        await p.keyboard.press('Control+End')
        await p.keyboard.type('sol', { delay: 5 })
        await p.waitForTimeout(300)
        return (await list.allInnerTexts()).some((x) => x.includes('solitary'))
      },
      clear = async () => {
        await db.run('drop database if exists odbt_shut with (force)')
        await db.run('drop role if exists odbt_shut')
      },
      said = pane.getByText('讀不到 public 的結構，補全可能缺少欄位')
    await clear()
    ok(await db.run(`create role odbt_shut login password '${PW}'`))
    ok(await db.run('create database odbt_shut'))
    // Its own catalog, so that nobody else is refused.
    const inside = await connect({ kind: 'postgres', ...pg, user: 'postgres', database: 'odbt_shut' })
    try {
      ok(await inside.run('create table only_here(solitary int)'))
      await ask('ds.save', {
        source: { id: 'shut', name: '關上的', kind: 'postgres', ...pg, user: 'odbt_shut', database: 'odbt_shut' },
        secrets: { password: PW }
      })
      for (let i = 0; i < 2; i++) {
        await node('關上的').click({ button: 'right' })
        await menu('新增主控台')
        for (let n = 0; !(await offered()); n++) assert.ok(n < 20, 'its column is offered')
      }
      ok(await inside.run('revoke select on pg_catalog.pg_attrdef from public'))
      await node('關上的').click({ button: 'right' })
      await menu('重新整理')
      for (let n = 0; await offered(); n++) assert.ok(n < 20, 'its column is offered no more')
      assert.equal(await said.count(), 1)
      assert.match(await said.innerText(), /pg_attrdef/)
      // The other one that is open had it as well.
      await p.getByRole('tab', { name: /關上的/ }).first().click()
      assert.equal(await offered(), false)
      assert.equal(await said.count(), 1)
    } finally {
      await inside.service.stop()
      await ask('ds.delete', { id: 'shut', force: true }).catch(() => {})
      await clear()
    }
  })
  test('a completion that is still on its way does not open over what was turned to meanwhile', async () => {
    const list = p.locator('.cm-tooltip-autocomplete')
    await node('本機商店').click({ button: 'right' })
    await menu('新增主控台')
    await sql('select 1 ')
    await p.keyboard.type('fr')
    await list.waitFor()
    for (const wait of [0, 40, 80, 95, 100, 105, 120, 200]) {
      await p.keyboard.press('Escape')
      await sql('select 1 ')
      await p.keyboard.type('fr')
      await p.waitForTimeout(wait)
      await p.evaluate(() => (document.querySelector('.side button') as HTMLElement).focus())
      await p.waitForTimeout(500)
      assert.equal(await list.count(), 0, `${wait} ms after it was typed`)
    }
    // It is there again for whoever goes on.
    await p.locator('.cm-content:visible').click()
    await p.keyboard.press('Control+End')
    await p.keyboard.type('o')
    await list.waitFor()
    await p.keyboard.press('Escape')
  })
  test('Oracle offers the columns also in quotes', async () => {
    const pane = p.locator('.col[role=tabpanel]:visible'),
      list = p.locator('.cm-tooltip-autocomplete li'),
      source = { id: 'ora', name: '甲骨文', kind: 'oracle' as const, user: 'system', database: 'FREEPDB1', ...at('oracle', 1521) },
      ora = await connect(source)
    try {
      await ora.run('drop table ui_quoted purge')
      ok(await ora.run('create table ui_quoted(id number primary key, solitary varchar2(9))'))
      await p.evaluate(
        async (x) => {
          const r = await (window as any).orca.plugin.request('rpc', { m: 'ds.save', p: x })
          if (r.error) throw new Error(r.error.message)
        },
        JSON.stringify({ source, secrets: { password: PW } })
      )
      await node('甲骨文').click({ button: 'right' })
      await menu('新增主控台')
      const first = async (typed: string) => {
        await p.keyboard.press('Escape')
        await sql('select * from ui_quoted where ')
        await p.keyboard.press('Control+End')
        await p.keyboard.type(typed, { delay: 5 })
        await p.waitForTimeout(300)
        return (await list.allInnerTexts())[0] ?? ''
      }
      for (let n = 0; !(await first('SOL')).includes('SOLITARY'); n++) assert.ok(n < 60, 'its column is offered')
      assert.match(await first('"SOL'), /SOLITARY/)
      await p.keyboard.press('Tab')
      assert.match(await pane.locator('.cm-content').innerText(), /where "SOLITARY"/)
      // A text is still one.
      assert.equal(await first("'SOL"), '')
    } finally {
      await p.evaluate(() => (window as any).orca.plugin.request('rpc', { m: 'ds.delete', p: JSON.stringify({ id: 'ora', force: true }) }))
      await ora.run('drop table ui_quoted purge')
      await ora.service.stop()
    }
  })
  test('nothing was logged as an error', () => {
    assert.deepEqual(h.problems, [])
    assert.deepEqual(h.logs, [])
  })
})
