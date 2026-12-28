import assert from 'node:assert/strict'
import { test } from 'node:test'
import { aliasOf, joinConditions, lint, nameAt, plainSelect, scopeAt } from '../../src/shared/lint.ts'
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
test('knows what can be named where the cursor is', () => {
  /** `|` is where the word begins. */
  const at = (sql: string, kind: DbKind = 'postgres') => {
    const s = scopeAt(sql.replace('|', ''), sql.indexOf('|'), kind)
    return s && [s.want, ...s.tables.map((t) => `${t.schema ? `${t.schema}.` : ''}${t.name}${t.as ? ` ${t.as}` : ''}`)].join(', ')
  }
  for (const [sql, want] of [
    ['SELECT *\nFROM users\nwhere |email', 'value, users'],
    ['select * from users where |', 'value, users'],
    ['select |em from users u', 'value, users u'],
    ['select id, |em from shop.users as u', 'value, shop.users u'],
    ['select * from users where id = 1 and |em', 'value, users'],
    ['select * from users where lower(|em', 'value, users'],
    ['select * from users where lower(|em) = 1', 'value, users'],
    ['select * from users where id in (1, |em', 'value, users'],
    ['select * from users where email |li', 'word, users'],
    ['select * from users where id = 1 |an', 'word, users'],
    ['select * |fr', 'word'],
    ['select a * |b from t', 'value, t'],
    ['select * from |us', 'table'],
    ['select * from users u join |or', 'table, users u'],
    ['select * from users |wh', 'word, users'],
    ['select * from users u join orders o on |u', 'value, users u, orders o'],
    ['select * from users, |or', 'table, users'],
    ['select * from users order |b', 'word, users'],
    ['select * from users order by |em', 'value, users'],
    ['select * from users group by id, |em', 'value, users'],
    ['update users set |em', 'value, users'],
    ['update users set a = 1, |em = 2 where id = 1', 'value, users'],
    ['update users set a = 1 where |em', 'value, users'],
    ['delete from users where |em', 'value, users'],
    ['insert into users (id, |em', 'value, users'],
    ['insert into users (id, |em) values (1, 2)', 'value, users'],
    ['insert into users (id) select |a from b', 'value, b'],
    ['insert into users (id) values (1) on conflict (|id', 'value, users'],
    ['insert into users (id) select a from b returning |id', 'value, users, b'],
    // The closest first, and what is around it as well.
    ['select * from users u where exists (select 1 from orders o where |x)', 'value, orders o, users u'],
    ['select * from users u where id in (select user_id from orders) and |x', 'value, users u'],
    ['select a from users union select |b from orders', 'value, orders'],
    ['select |a from users union select b from orders', 'value, users'],
    ['with r as (select |a from users) select * from r', 'value, users'],
    // Not those that are joined later, nor what a query is beside of.
    ['select * from a join b on |x join c on true', 'value, a, b'],
    ['select * from a join b on true join c on |x', 'value, a, b, c'],
    ['with r as (select * from a where |x) select * from b', 'value, a'],
    ['with r as (select * from a where |x) select * from b where exists (select 1 from c)', 'value, a'],
    ['select * from b join (select * from a where |x) d on true', 'value, a'],
    ['select * from b, lateral (select * from a where |x) d', 'value, a, b'],
    ['select * from b join lateral (select * from a where |x) d on true join c on true', 'value, a, b'],
    ['select (select |x from a) from b', 'value, a, b'],
    ['select * from a join b on exists (select 1 from d where |x) join c on true', 'value, d, a, b'],
    // An inner name hides the outer one.
    ['select * from users t where exists (select 1 from orders t where |x)', 'value, orders t'],
    ['select * from users t where exists (select 1 from (select 1 as id) t where |x)', 'value'],
    ['select * from users t where exists (select 1 from (select 1 as id) o where |x)', 'value, users t'],
    ['with t as (select 1 as id) select * from users u where exists (select 1 from t u where |x)', 'value'],
    ['select * from users t where exists (select 1 from unnest(array[1]) as t where |x)', 'value'],
    ['select * from other.shop.t where |x', 'value'],
    ['select * from "Shop".Customers where |x', 'value, Shop.customers'],
    // Where only the case tells them apart.
    ['select * from users "T" where exists (select 1 from (select 1 as id) t where |x)', 'value, users T'],
    ['select * from users T where exists (select 1 from (select 1 as id) t where |x)', 'value'],
    ['with "Users" as (select 1 as id) select * from users where |x', 'value, users'],
    ['with Users as (select 1 as id) select * from users where |x', 'value'],
    // Its columns are not known.
    ['with r as (select a from users) select |b from r', 'value'],
    ['select |b from (select 1 as b) x', 'value'],
    ['select u.|em from users u', undefined],
    ['select id as |em from users', undefined],
    ["select * from users where a = '|em'", undefined],
    ['select * from users limit |1', undefined],
    ['create table |x', undefined]
  ] as [string, string | undefined][])
    assert.equal(at(sql), want, sql)
  assert.equal(at('select * from [dbo].[Odd ]] Name] where |x', 'sqlserver'), 'value, dbo.Odd ] Name')
  assert.equal(at('merge into t using s on |x', 'sqlserver'), 'value, t, s')
  assert.equal(at('select * from users T where exists (select 1 from (select 1 as id) t where |x)', 'mysql'), 'value')
  assert.equal(at('select * from default.t where |x', 'clickhouse'), 'value, default.t')
  assert.equal(at('select * from t default |x', 'clickhouse'), 'word, t')
  for (const [sql, want] of [
    ['select top 10 |x from t', 'value, t'],
    ['select top (10) |x from t', 'value, t'],
    ['select distinct top (10) percent |x from t', 'value, t'],
    ['select top 10 percent with ties |x from t', 'value, t'],
    ['select top 10 x |y from t', 'word, t'],
    ['select 10 |x from t', 'word, t'],
    ['merge t using s on |x', 'value, t, s'],
    ['merge |t', 'table'],
    ['merge t as a using s on a.id = s.id when matched then update set |x', 'value, t a, s'],
    ['merge into t using s on |x', 'value, t, s'],
    ['with q as (select 1 as id) merge into t using s as src on |x', 'value, t, s src'],
    ['with q as (select 1 as id), r(a) as (select 2) merge t using s on |x', 'value, t, s'],
    ['with q as (select 1 as id) merge into t using |s', 'table, t'],
    ['with q as (select 1 as id) merge into t using q on |x', 'value, t'],
    ['with q as (select |x from s) merge into t using q on 1 = 1', 'value, s'],
    ['with q as (select 1 as id) delete from t where |x', 'value, t']
  ] as [string, string][])
    assert.equal(at(sql, 'sqlserver'), want, sql)
  for (const [sql, want] of [
    ['select distinct on (|x) y from t', 'value, t'],
    ['select distinct on (x) |y from t', 'value, t'],
    ['select a from t where x in (1) |an', 'word, t'],
    ['select * from t a join u b on (a.x = b.x) |wh', 'word, t a, u b']
  ] as [string, string][])
    assert.equal(at(sql), want, sql)
  for (const [sql, want] of [
    ['insert into t (a) values (1) on duplicate key update |x', 'value, t'],
    ['insert into t (a) values (1) on duplicate key update a = 1, |x', 'value, t'],
    ['select * from t straight_join u on |x', 'value, t, u'],
    ['select * from t straight_join |u', 'table, t'],
    ['select straight_join |x from t join u', 'value, t, u'],
    ['update t set |x', 'value, t']
  ] as [string, string][])
    assert.equal(at(sql, 'mysql'), want, sql)
})
