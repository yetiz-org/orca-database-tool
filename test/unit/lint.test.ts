import assert from 'node:assert/strict'
import { test } from 'node:test'
import { aliasOf, lint, nameAt } from '../../src/shared/lint.ts'
import type { DbKind, TableInfo } from '../../src/shared/types.ts'

const T = (name: string, ...cols: string[]): TableInfo => ({
  name,
  kind: 'table',
  columns: cols.map((n) => ({ name: n, type: 'int', nullable: true })),
  indexes: [],
  foreignKeys: []
})
const model = [T('orders', 'id', 'customer_id', 'total'), T('customers', 'id', 'name'), T('Odd Name', 'a')]
const see = (sql: string, kind: DbKind = 'postgres') => lint(sql, kind, model, 'shop').map((f) => `${f.rule}:${sql.slice(f.from, f.to)}`)
test('finds likely mistakes', () => {
  assert.deepEqual(see('select * from orderz'), ['unknown-table:orderz'])
  assert.deepEqual(see('select o.totl from orders o'), ['unknown-column:totl'])
  assert.deepEqual(see('select * from shop.nope join customers c on c.nme = 1'), ['unknown-table:nope', 'unknown-column:nme'])
  assert.deepEqual(see('select * from orders where id = null'), ['null-compare:= null'])
  assert.deepEqual(see('delete from orders; update orders set total = 1'), ['no-where:delete', 'no-where:update'])
  assert.deepEqual(see('select * from orders o, customers c'), ['no-join:,'])
  assert.deepEqual(see('select * from orders o join customers o on true'), ['same-alias:o'])
  assert.deepEqual(see('insert into orders (id, total) values (1, 2), (3)'), ['values-count:(3)'])
  assert.deepEqual(see("select 'abc"), ["unclosed:'abc"])
  assert.deepEqual(see('select (1 + 2'), ['paren:('])
  assert.deepEqual(see('select 1)'), ['paren:)'])
  assert.deepEqual(see('select (select x.nope from customers x where x.id = o.customer_id) from orders o'), ['unknown-column:nope'])
})
test('stays quiet about what is right, or beyond it', () => {
  for (const [sql, kind] of [
    ['update o set total = 1 from orders o join customers c on c.id = o.customer_id', 'sqlserver'],
    ['update o set o.total = 1 from orders as o where o.id = 1', 'sqlserver'],
    ['select * from orders o, lateral (select 1) x', 'postgres'],
    ['update orders o join customers c on c.id = o.customer_id set o.total = 1', 'mysql'],
    ['with recent as (select id from orders) select r.id, r.anything from recent r', 'postgres'],
    ['with a(x) as (select 1), b as (select * from a) select * from b', 'postgres'],
    ['update orders set total = null where id = 1', 'postgres'],
    ['select o.id from orders as o where exists (select 1 from customers c where c.id = o.customer_id and o.total > 1)', 'postgres'],
    ['select * from other.thing t where t.x = 1', 'postgres'],
    ['select * from generate_series(1, 3) g, orders o', 'postgres'],
    ['select extract(year from now()) from orders', 'postgres'],
    ["select trim(both ' ' from name) from customers", 'postgres'],
    ['select * from orders o, customers c where o.customer_id = c.id', 'postgres'],
    ['select s.n from (select count(*) n from orders) s', 'postgres'],
    ['insert into orders (id, total) values (1, (select max(id) from customers))', 'postgres'],
    ['insert into orders select * from orders', 'postgres'],
    ['select "a" from "Odd Name"', 'postgres'],
    ['select * from [Odd Name]', 'sqlserver'],
    ['select * from #tmp', 'sqlserver'],
    ['select sysdate from dual', 'oracle'],
    ['delete from orders using customers c where c.id = orders.customer_id', 'postgres'],
    ['select id from orders union select id from customers', 'postgres'],
    ['select * from orders o cross join customers c', 'postgres'],
    ['select ORDERS.ID from ORDERS', 'postgres'],
    ['create table x (a int default null)', 'postgres'],
    ['select * from orders where total is not distinct from null', 'postgres'],
    ['select a.id from orders a left join lateral (select * from customers z where z.id = a.id) q on true', 'postgres'],
    ['db.c.find({ a: null })', 'mongodb'],
    ['merge into orders o using customers c on (o.id = c.id) when matched then update set total = 1', 'oracle'],
    ['select t.x[1], t.a.b.c from other.z t', 'postgres'],
    ['delete o from orders o join customers c on c.id = o.customer_id where c.id = 1', 'mysql']
  ] as [string, DbKind][])
    assert.deepEqual(see(sql, kind), [], sql)
  assert.deepEqual(lint('select * from whatever', 'postgres'), [], 'no model, no opinion on names')
})
test('the name under the cursor', () => {
  assert.deepEqual(nameAt('select * from shop.orders o', 21, 'postgres'), ['shop', 'orders'])
  assert.deepEqual(nameAt('select * from [Odd Name]', 18, 'sqlserver'), ['Odd Name'])
  assert.deepEqual(nameAt('select 1', 7, 'postgres'), [])
  assert.equal(aliasOf('select o.id from shop.orders as o', 'o', 'postgres'), 'orders')
})
