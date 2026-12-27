import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { texts } from '../../scripts/texts.ts'
import { LANGUAGES, type Language, WORDS, languageOf, nRows, num, said, speak, t } from '../../src/ui/i18n.ts'
import { SAID } from '../../src/ui/lang/said.ts'

afterEach(() => speak('en'))
const { all, strange } = texts()
const holes = (s: string) => [...new Set(s.match(/\{\d\}|\$\d/g))].sort().join()

test('every text can be read off the source, and both languages at its place have the same values', () => {
  assert.deepEqual(strange, [])
  for (const [english, of] of all) for (const chinese of of.keys()) assert.equal(holes(chinese), holes(english), english)
  for (const [, chinese, english] of SAID) assert.equal(holes(chinese), holes(english), english)
})
test('every language has every text, with the same values in it, and none that is no longer used', () => {
  assert.deepEqual(
    Object.keys(WORDS).sort(),
    Object.keys(LANGUAGES)
      .filter((l) => !['en', 'zh-Hant'].includes(l))
      .sort()
  )
  const keys = new Set(SAID.map((x) => x[2]))
  for (const [english, of] of all) for (const chinese of of.keys()) keys.add(of.size > 1 ? `${english} | ${chinese}` : english)
  for (const [l, words] of Object.entries(WORDS)) {
    assert.deepEqual(
      [...keys].filter((k) => !words[k]?.trim() && k.trim()),
      [],
      `${l} lacks`
    )
    assert.deepEqual(
      Object.keys(words).filter((k) => !keys.has(k)),
      [],
      `${l} has too much`
    )
    for (const [k, v] of Object.entries(words)) {
      assert.equal(holes(v), holes(k), `${l}: ${k}`)
      assert.equal(/^\n/.test(v), /^\n/.test(k), `${l}: ${k}`)
    }
  }
})
test('a dialog is one component: what is typed would not outlive a change of the language in anything else', () => {
  const ui = join(process.env['ODBT_ROOT']!, 'src/ui')
  let n = 0
  for (const f of readdirSync(ui).filter((x) => x.endsWith('.tsx')))
    for (const [call] of readFileSync(join(ui, f), 'utf8').matchAll(/(?<!function )openDialog(<[^(]*>)?\([\s\S]{0,60}/g)) {
      n++
      assert.match(call, /^openDialog(<[^(]*>)?\(\s*\(close\) => \(?\s*</, f)
    }
  assert.ok(n > 30, String(n))
})
test('the language of Orca, or of the system, is one of ours', () => {
  const l: [unknown, Language][] = [
    ['en', 'en'],
    ['en-GB', 'en'],
    ['zh', 'zh'],
    ['zh-CN', 'zh'],
    ['zh-SG', 'zh'],
    ['zh-Hans-TW', 'zh'],
    ['zh-TW', 'zh-Hant'],
    ['zh_HK', 'zh-Hant'],
    ['zh-Hant', 'zh-Hant'],
    ['pt-BR', 'pt'],
    ['pt-PT', 'pt'],
    ['de-AT', 'de'],
    ['TR', 'tr'],
    ['nl', 'en'],
    ['constructor', 'en'],
    ['not a tag!', 'en'],
    ['', 'en'],
    [undefined, 'en'],
    [null, 'en']
  ]
  for (const [tag, want] of l) assert.equal(languageOf(tag), want, String(tag))
})
test('values, numbers and what the worker says', () => {
  assert.equal(t('在 {0} 執行？', 'Run on {0}?', '{1}$&'), 'Run on {1}$&?')
  assert.equal(t('用 {0}', 'use {0}'), 'use {0}')
  assert.equal(nRows(1), '1 row')
  assert.equal(nRows(2000), '2,000 rows')
  assert.equal(said('SSH a.b: no answer'), 'SSH a.b: no answer')
  speak('zh-Hant')
  assert.equal(said('Unclosed quote in row 2'), '第 2 列的引號沒有結尾')
  assert.equal(said('Rows 1–500: duplicate key'), '第 1–500 列：duplicate key')
  assert.equal(said('$& was not found'), '找不到 $&')
  assert.equal(nRows(2000), '2,000 列')
  assert.equal(said('SSH a.b: no answer'), 'SSH 主機 a.b 沒有回應')
  assert.equal(said('ERROR: relation "x" does not exist'), 'ERROR: relation "x" does not exist')
  speak('de')
  assert.equal(num(2000.5), '2.000,5')
  assert.match(said('SSH a.b: no answer'), /a\.b/)
  assert.notEqual(said('SSH a.b: no answer'), 'SSH a.b: no answer')
  speak('ja')
  assert.equal(t('主鍵', 'Key'), '主キー')
  assert.equal(t('私鑰', 'Key'), '秘密鍵')
})
