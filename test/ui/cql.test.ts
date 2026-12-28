import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, ExecuteStatementCommand } from '@aws-sdk/client-dynamodb'
import type { Page } from 'playwright-core'
import { at } from '../db/env.ts'
import { KEY, SERVICE, type StandIn, standIn } from '../db/keyspaces-server.ts'
import { open } from './harness.ts'

const SHOTS = process.env['ODBT_SHOTS']
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const shot = (p: Page, name: string) => (SHOTS ? p.screenshot({ path: `${SHOTS}/${name}.png` }) : undefined)

describe('Amazon Keyspaces and Cassandra in the window', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof open>>, p: Page, s: StandIn
  const node = (name: string) => p.locator('.node', { has: p.locator('.nm', { hasText: new RegExp(`^${name}$`) }) }).first(),
    dlg = () => p.locator('.dlg').last()
  const field = (label: string) => dlg().getByLabel(label, { exact: true }),
    under = (label: string) => dlg().locator(`label:text-is("${label}") + input`)
  before(async () => {
    s = await standIn(at('cassandra3', 9042), 400)
    h = await open()
    p = await h.page('workbench', { doc: { text: '' } })
  })
  after(async () => {
    await shot(p, 'cql-last')
    await h.close()
    s.stop()
  })

  test('DynamoDB signs in with a key or with the AWS settings of this computer', async () => {
    const at_ = at('dynamodb', 8000)
    await p.getByRole('button', { name: '新增資料來源' }).last().click()
    await dlg().locator('select').first().selectOption('dynamodb')
    assert.deepEqual(await field('登入方式').locator('option').count(), 2)
    await under('Access key ID').fill('x')
    await dlg().locator('input[type=password]').fill('y')
    await under('Region').fill('us-east-1')
    await dlg().getByRole('button', { name: '進階' }).click()
    await dlg().locator('textarea').last().fill(`endpoint=http://${at_.host}:${at_.port}`)
    await dlg().getByRole('button', { name: '測試連線' }).click()
    await dlg().locator('.good-t', { hasText: 'Amazon DynamoDB' }).waitFor()
    await dlg().getByRole('button', { name: '一般' }).click()
    await field('登入方式').selectOption('profile')
    await field('設定檔名稱').fill('nobody')
    assert.equal(await dlg().locator('input[type=password]').count(), 0)
    await dlg().getByRole('button', { name: '測試連線' }).click()
    await dlg()
      .locator('.bad-t', { hasText: /nobody|credential/i })
      .waitFor()
    await field('登入方式').selectOption('key')
    await under('名稱').fill('Dynamo')
    await dlg().getByRole('button', { name: '儲存' }).click()
    await dlg().waitFor({ state: 'detached' })
  })
  test('a set stays a set when it is edited in the grid, also in a row far down', async () => {
    const { host, port } = at('dynamodb', 8000),
      TableName = 'odbt.grid'
    const admin = new DynamoDBClient({
      region: 'us-east-1',
      endpoint: `http://${host}:${port}`,
      credentials: { accessKeyId: 'x', secretAccessKey: 'y' }
    })
    const send = (Statement: string) => admin.send(new ExecuteStatementCommand({ Statement }))
    await admin.send(new DeleteTableCommand({ TableName })).catch(() => {})
    await admin.send(
      new CreateTableCommand({
        TableName,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }]
      })
    )
    try {
      for (let i = 0; i < 40; i++) await send(`INSERT INTO "odbt.grid" VALUE {'pk': 'k${i}'}`)
      const pk = (await send('SELECT * FROM "odbt.grid"')).Items![33]!['pk']!.S!
      await send(`UPDATE "odbt.grid" SET tags = <<'a', 'b'>> WHERE pk = '${pk}'`)
      await node('Dynamo').click()
      await node('資料表').click()
      await node(TableName).dblclick()
      await p.getByLabel('WHERE').fill(`pk = '${pk}'`)
      await p.keyboard.press('Enter')
      const cell = p.locator('.grid:visible .c', { hasText: '["a","b"]' })
      await cell.dblclick()
      await p.locator('.ed').fill('["a","b","c"]')
      await p.keyboard.press('Enter')
      await p.getByRole('button', { name: /送出 1 個變更/ }).click()
      await dlg().getByRole('button', { name: '送出' }).click()
      await p.locator('.grid:visible .c', { hasText: '["a","b","c"]' }).waitFor()
      await p.locator('.toast', { hasText: '已送出' }).waitFor()
      assert.deepEqual((await send(`SELECT tags FROM "odbt.grid" WHERE pk = '${pk}'`)).Items, [{ tags: { SS: ['a', 'b', 'c'] } }])
      await node('Dynamo').click({ button: 'right' })
      await p.locator('.menu button', { hasText: '移除' }).click()
      await dlg().getByRole('button', { name: '移除' }).click()
      await node('Dynamo').waitFor({ state: 'detached' })
    } finally {
      await admin.send(new DeleteTableCommand({ TableName }))
    }
  })
  test('the connection form', async () => {
    await p.getByRole('button', { name: '新增資料來源' }).last().click()
    await dlg().locator('select').first().selectOption('keyspaces')
    assert.equal(await dlg().getByPlaceholder('localhost').inputValue(), 'cassandra.us-east-1.amazonaws.com')
    await field('AWS 區域').fill('ap-northeast-1')
    assert.equal(await dlg().getByPlaceholder('localhost').inputValue(), 'cassandra.ap-northeast-1.amazonaws.com')
    assert.equal(await field('連接埠').inputValue(), '9142')
    await dlg().getByText('Access key ID', { exact: true }).waitFor()
    await shot(p, 'cql-1-key')
    await field('登入方式').selectOption('profile')
    await field('設定檔名稱').waitFor()
    assert.equal(await dlg().getByText('Access key ID', { exact: true }).count(), 0)
    assert.equal(await dlg().locator('input[type=password]').count(), 0)
    await field('登入方式').selectOption('password')
    await under('使用者').fill(SERVICE.user)
    await dlg().locator('input[type=password]').fill('wrong')
    await dlg().getByPlaceholder('localhost').fill('127.0.0.1')
    await field('連接埠').fill(String(s.port))
    await under('名稱').fill('AWS 商店')
    await under('Keyspace').fill('')
    await dlg().getByRole('button', { name: 'SSL / SSH' }).click()
    assert.deepEqual(
      await dlg()
        .locator('select')
        .first()
        .locator('option')
        .evaluateAll((l) => l.map((o) => (o as HTMLOptionElement).value)),
      ['require', 'verify']
    )
    assert.equal(await dlg().locator('select').first().inputValue(), 'verify')
    await dlg().getByPlaceholder('/path/file.pem').first().fill(s.ca)
    await dlg().getByRole('button', { name: '測試連線' }).click()
    await dlg().locator('.bad-t', { hasText: 'incorrect' }).waitFor()
    await dlg().getByRole('button', { name: '一般' }).click()
    await dlg().locator('input[type=password]').fill(SERVICE.password)
    await dlg().getByRole('button', { name: '測試連線' }).click()
    await dlg().locator('.good-t', { hasText: 'Amazon Keyspaces' }).waitFor()
    // Now with keys: the region cannot be read from this address.
    await field('登入方式').selectOption('key')
    await under('Access key ID').fill(KEY.accessKeyId)
    await dlg().locator('input[type=password]').fill(KEY.secretAccessKey)
    await dlg().getByRole('button', { name: '測試連線' }).click()
    await dlg().locator('.bad-t', { hasText: '看不出 AWS 區域' }).waitFor()
    await dlg().getByRole('button', { name: '進階' }).click()
    await dlg().locator('textarea').last().fill('region=eu-west-1')
    await dlg().getByRole('button', { name: '測試連線' }).click()
    await dlg().locator('.good-t', { hasText: 'Amazon Keyspaces' }).waitFor()
    await dlg().getByRole('button', { name: '儲存' }).click()
    await node('AWS 商店').waitFor()
    const kept = JSON.stringify(await h.host.storage.get('dataSources'))
    assert.match(kept, /"aws":\{"auth":"key"\}/)
    assert.ok(!kept.includes(KEY.secretAccessKey))
  })
  test('a table made in the dialog, its rows, and only what can be done', async () => {
    await node('AWS 商店').click({ button: 'right' })
    await p.locator('.menu button', { hasText: '新增主控台' }).click()
    await p.locator('.cm-content:visible').click()
    await p.keyboard.insertText(
      "DROP KEYSPACE IF EXISTS odbt_u; CREATE KEYSPACE odbt_u WITH replication = {'class': 'SingleRegionStrategy'}"
    )
    await p.keyboard.press('Control+Shift+Enter')
    await dlg().getByRole('button', { name: '執行' }).click()
    await dlg().waitFor({ state: 'detached' })
    // It asks how far the keyspace is once the server has answered. The one before asked the same about its own.
    const made = () => {
      const l = s.seen.map((x) => x.sql),
        at = l.findIndex((x) => /^CREATE KEYSPACE odbt_u/.test(x))
      return at >= 0 && l.slice(at).some((x) => /system_schema_mcs\.keyspaces/.test(x))
    }
    for (let i = 0; i < 400 && !made(); i++) await p.waitForTimeout(100)
    assert.ok(made())
    await p.waitForTimeout(900)
    await node('AWS 商店').click({ button: 'right' })
    await p.locator('.menu button', { hasText: '重新整理' }).click()
    await node('AWS 商店').click()
    await node('odbt_u').waitFor()
    await node('odbt_u').click({ button: 'right' })
    await p.locator('.menu button', { hasText: '新增資料表' }).click()
    await under('名稱').fill('orders')
    for (const i of [1, 2, 3]) {
      await dlg().getByRole('button', { name: '新增欄位' }).click()
      await dlg()
        .locator('input[aria-label=名稱]')
        .nth(i)
        .fill(['shop', 'at', 'note'][i - 1]!)
    }
    await dlg().locator('input[aria-label=型別]').nth(2).fill('timestamp')
    assert.equal(await dlg().getByLabel('主鍵').nth(0).inputValue(), 'p')
    await dlg().getByLabel('主鍵').nth(2).selectOption('c')
    await dlg().getByLabel('主鍵').nth(1).selectOption('p')
    await shot(p, 'cql-2-table')
    assert.equal(await dlg().getByRole('button', { name: /^索引/ }).count(), 0)
    assert.equal(await dlg().getByText('NOT NULL').count(), 0)
    await dlg().getByRole('button', { name: '檢視 SQL' }).click()
    assert.match(await dlg().locator('pre').innerText(), /PRIMARY KEY \(\("id", "shop"\), "at"\)/)
    await dlg().getByRole('button', { name: '執行' }).click()
    await dlg().waitFor({ state: 'detached' })
    await node('odbt_u').click()
    await node('資料表').click()
    await node('orders').dblclick()
    await p
      .getByRole('button', { name: '新增一列' })
      .click()
      .catch(() => p.locator('.btn[title*=新增]:visible').last().click())
    const cell = (c: number) => p.locator('.col[role=tabpanel]:visible .grid .r').first().locator('.c').nth(c)
    for (const [i, v] of ['7', '台北店', '2024-01-02 03:04:05', "it's"].entries()) {
      await cell(i).dblclick()
      await p.locator('.ed').fill(v)
      await p.keyboard.press('Enter')
    }
    await p.getByRole('button', { name: /送出 1 個變更/ }).click()
    await dlg().getByRole('button', { name: '送出' }).click()
    await p.locator('.toast', { hasText: '已送出' }).waitFor()
    await cell(1).filter({ hasText: '台北店' }).waitFor()
    await shot(p, 'cql-3-grid')
    await node('orders').click({ button: 'right' })
    const items = await p.locator('.menu button').allInnerTexts()
    assert.ok(
      items.some((x) => /刪除/.test(x)),
      items.join()
    )
    assert.ok(!items.some((x) => /清空|重新命名/.test(x)), items.join())
    await p.keyboard.press('Escape')
    await node('AWS 商店').click({ button: 'right' })
    await p.locator('.menu button', { hasText: '新增主控台' }).click()
    await p.locator('.cm-content:visible').click()
    await p.keyboard.insertText('DROP KEYSPACE odbt_u')
    await p.keyboard.press('Control+Shift+Enter')
    await dlg().getByRole('button', { name: '執行' }).click()
    await dlg().waitFor({ state: 'detached' })
    await p.waitForTimeout(800)
  })
  test('nothing was logged as an error', () => {
    assert.deepEqual(h.problems, [])
    assert.deepEqual(h.logs, [])
  })
})
