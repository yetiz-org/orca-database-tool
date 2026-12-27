import assert from 'node:assert/strict'
import { test } from 'node:test'
import { aliasOf, joinConditions, lint, nameAt, plainSelect } from '../../src/shared/lint.ts'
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

test('a join is offered the foreign keys between its tables', () => {
  const key = (refTable: string, columns: string[], refColumns: string[], refSchema?: string) => ({
      name: 'k',
      columns,
      refTable,
      refColumns,
      ...(refSchema ? { refSchema } : {})
    }),
    m: TableInfo[] = [
      {
        ...T('orders', 'id', 'customer_id', 'Ship To'),
        schema: 'shop',
        foreignKeys: [key('customers', ['customer_id'], ['id'], 'shop'), key('customers', ['Ship To'], ['id'])]
      },
      { ...T('customers', 'id', 'boss'), schema: 'shop', foreignKeys: [key('customers', ['boss'], ['id'])] },
      { ...T('items', 'a', 'b'), schema: 'shop', foreignKeys: [key('orders', ['a', 'b'], ['x', 'y'])] },
      { ...T('customers', 'id'), schema: 'other' }
    ],
    f = (sql: string, kind: DbKind = 'postgres') => joinConditions(sql, sql.length, kind, m)
  assert.deepEqual(f('select * from orders o join customers c on '), ['c.id = o.customer_id', 'c.id = o."Ship To"'])
  assert.deepEqual(f('select * from customers as c left join shop.orders on c'), ['orders.customer_id = c.id', 'orders."Ship To" = c.id'])
  assert.deepEqual(f('select * from orders o join customers c on c.id = o.customer_id join items i on i.'), ['i.a = o.x AND i.b = o.y'])
  assert.deepEqual(f('select * from customers a join customers b on ', 'mysql'), ['b.boss = a.id', 'b.id = a.boss'])
  // One that stands inside is a query of its own.
  assert.deepEqual(f('select * from items where exists (select 1 from orders o join customers c on '), [
    'c.id = o.customer_id',
    'c.id = o."Ship To"'
  ])
  assert.deepEqual(f('with q as (select 1) select * from orders o join customers c on '), ['c.id = o.customer_id', 'c.id = o."Ship To"'])
  for (const none of [
    'select * from orders o join customers c on c.id = ',
    'select * from orders o join customers c ',
    'select * from items i join customers c on ',
    'create index x on ',
    'with q as (select * from customers) select * from q join orders o on ',
    'with customers as (select 1 id) select * from customers join orders o on ',
    'with customers(a) as (select 1) select * from orders o join customers on ',
    'with customers (a, b) as not materialized (select 1, 2) select * from orders o join customers on ',
    'select * from (select * from customers) q join orders o on ',
    'select * from customers union select * from orders o join items i2 on o.x = i2.a join customers2 c on ',
    'select * from customers union select 1 from items i join orders2 o on ',
    'select * from orders o join customers c on c.id = o.customer_id join (select 1) z on ',
    'select 1'
  ])
    assert.deepEqual(f(none), [], none)
})
test('whose rows a query shows', () => {
  const f = (sql: string, kind: DbKind = 'postgres') => plainSelect(sql, kind)
  assert.deepEqual(f('select * from Orders;'), { name: 'orders', columns: ['*'] })
  assert.deepEqual(f('select * from Orders', 'oracle'), { name: 'ORDERS', columns: ['*'] })
  assert.deepEqual(f('select * from `Orders` limit 5', 'mysql'), { name: 'Orders', columns: ['*'] })
  assert.deepEqual(
    f(
      'select o.ID, "Ship To", o.total as t, total + 1, upper(name) n, count(*) over () from shop."Orders" as o where id in (select 1 from a join b on true) order by 1'
    ),
    {
      name: 'Orders',
      schema: 'shop',
      columns: ['id', 'Ship To', 'total', undefined, undefined, undefined]
    }
  )
  assert.deepEqual(f('select top (5) id, x.name from t', 'sqlserver'), { name: 't', columns: ['id', undefined] })
  for (const no of [
    'select 1',
    'select * from a, b',
    'select * from a join b on true',
    'select distinct a from t',
    'select a from t group by a',
    'select * from t union select * from u',
    'with t as (select 1) select * from t',
    'select * from (select 1) t',
    'select * from f(1)',
    'select * from x.y.z',
    'select * into u from t',
    'select * from t; select 2',
    'delete from t returning *',
    "select * from t where a = 'x"
  ])
    assert.equal(f(no), undefined, no)
})
