import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Spans } from '../../src/worker/dump.ts'

const db = new DatabaseSync(':memory:')
db.exec('create table spans(n integer)')
const /** What a sequence of these limits is moved to, as a database works it out. */
  reached = (s: Spans, step: number, low: number, high: number) =>
    db.prepare(`SELECT ${s.within(String(step), String(low), String(high), { at: 'spans', q: '"n"' })} AS m`).get()!['m'] as number | null,
  of = (numbers: number[], low = 1, high = 1e15, most?: number) => {
    const s = new Spans(BigInt(low), BigInt(high), most),
      row = db.prepare('insert into spans values (?)')
    db.exec('delete from spans; begin')
    for (const n of numbers) {
      s.add(BigInt(n))
      row.run(n)
    }
    db.exec('commit')
    return s
  },
  /** The same each time. */
  dice = (seed: number) => (n: number) => ((seed = (seed * 48271) % 2147483647), seed % n)

test('the numbers a sequence cannot come to are left aside', () => {
  const s = of([1, 2, 3, 500, 40, 41])
  assert.deepEqual(
    s.list.map((x) => x.map(Number)),
    [
      [1, 3],
      [40, 41],
      [500, 500]
    ]
  )
  assert.equal(reached(s, 1, 1, 1000), 500)
  assert.equal(reached(s, 1, 1, 499), 41)
  assert.equal(reached(s, 1, 1, 40), 40)
  assert.equal(reached(s, 1, 1, 39), 3)
  assert.equal(reached(s, -1, 1, 1000), 1)
  assert.equal(reached(s, -1, 4, 1000), 40)
  assert.equal(reached(s, -1, 501, 1000), null)
  assert.equal(reached(s, 1, -9, 0), null)
  assert.equal(of([5, 90], 1, 50).given(false), 5n)
  assert.equal(of([5, 90], 50, 100).given(true), 90n)
  assert.equal(of([5, 90], 6, 89).given(true), undefined)
})
test('it is the furthest number within the limits, in whatever order they come', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const next = dice(seed * 7919),
      numbers = Array.from({ length: 1 + next(60) }, () => next(200) - 50),
      s = of(numbers),
      low = next(150) - 60,
      high = low + next(120)
    const within = numbers.filter((n) => n >= low && n <= high)
    assert.equal(reached(s, 1, low, high), numbers.some((n) => n <= high) ? Math.max(...numbers.filter((n) => n <= high)) : null, `${seed}`)
    assert.equal(reached(s, -1, low, high), numbers.some((n) => n >= low) ? Math.min(...numbers.filter((n) => n >= low)) : null, `${seed}`)
    if (within.length) {
      const own = of(numbers, low, high)
      assert.deepEqual([own.given(false), own.given(true)].map(Number), [Math.max(...within), Math.min(...within)], `${seed}`)
    }
  }
})
test('of very many stretches the closest become one, but none across an end', () => {
  const next = dice(4242),
    // Far from each other, on both sides of the end and of the largest integers.
    numbers = [...Array.from({ length: 3000 }, () => 10 * next(100_000)), 32767, 40000, 2147483647, 2147483660, 5_000_000_011],
    s = of(numbers, 1, 500_000)
  assert.ok(s.list.length <= 128, String(s.list.length))
  for (const high of [32767, 500_000, 2147483647]) {
    const want = Math.max(...numbers.filter((n) => n <= high))
    assert.equal(reached(s, 1, 1, high), want, `up to ${high}`)
  }
  // Elsewhere the rows tell.
  for (let i = 0; i < 200; i++) {
    const high = next(1_000_000)
    assert.equal(reached(s, 1, 1, high), Math.max(...numbers.filter((n) => n <= high)), `up to ${high}`)
    assert.equal(reached(s, -1, high, 1e15), Math.min(...numbers.filter((n) => n >= high)), `down to ${high}`)
  }
  // Every second number, more often than there is room for.
  const odd = of(
    Array.from({ length: 129 }, (_, i) => 2 * i + 1),
    1,
    1000
  )
  assert.equal(reached(odd, 1, 1, 2), 1)
  assert.equal(reached(odd, 1, 1, 1000), 257)
  assert.equal(reached(odd, -1, 2, 1000), 3)
  assert.equal(reached(odd, -1, 256, 1000), 257)
  // Rows that are kept from the account must not make it give a number twice.
  db.exec('delete from spans')
  assert.deepEqual([reached(odd, 1, 1, 2), reached(odd, -1, 2, 1000)], [2, 2])
  assert.equal(reached(odd, -1, 1, 1000), 1)
})
