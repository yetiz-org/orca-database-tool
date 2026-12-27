// Every text of the interface that the languages in src/ui/lang translate. `node scripts/texts.ts de` lists what German lacks.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

interface Arg {
  code: string
  texts: string[]
}
const ui = join(process.env['ODBT_ROOT'] ?? join(import.meta.dirname, '..'), 'src/ui')
/** The arguments of a call whose bracket opens at `i`, and what is written in quotes in each. */
function argsAt(src: string, i: number): Arg[] {
  const args: Arg[] = [{ code: '', texts: [] }]
  let depth = 0
  for (; i < src.length; i++) {
    const c = src[i]!,
      arg = args.at(-1)!
    if (c === "'" || c === '"') {
      const from = i
      for (i++; src[i] !== c; i++) if (src[i] === '\\') i++
      const text = src.slice(from + 1, i)
      arg.texts.push(text.replace(/\\(.)/g, (_, x: string) => (x === 'n' ? '\n' : x)))
      arg.code += `'${text}'`
    } else if ('([{'.includes(c)) {
      if (depth++) arg.code += c
    } else if (')]}'.includes(c)) {
      if (!--depth) return args
      arg.code += c
    } else if (c === ',' && depth === 1) args.push({ code: '', texts: [] })
    else arg.code += c
  }
  throw new Error('This call does not end')
}
/** By the English, then by the Chinese: the places. */
type Texts = Map<string, Map<string, string[]>>
/** `strange` are the calls whose texts cannot be read off, because they are put together. */
export function texts(): { all: Texts; strange: string[] } {
  const all: Texts = new Map(),
    strange: string[] = [],
    add = (english: string, chinese: string, at: string) => {
      if (!all.has(english)) all.set(english, new Map())
      const of = all.get(english)!
      of.set(chinese, [...(of.get(chinese) ?? []), at])
    }
  for (const f of readdirSync(ui).filter((x) => /\.tsx?$/.test(x) && x !== 'i18n.ts')) {
    const src = readFileSync(join(ui, f), 'utf8')
    for (const m of src.matchAll(/(?<![\w.$])t\(/g)) {
      const at = `${f}:${src.slice(0, m.index).split('\n').length}`,
        [chinese, english] = argsAt(src, m.index + 1)
      // One text, or one of two by a condition.
      const plain = (a: Arg | undefined): a is Arg => !!a && /^\s*'[^`]*'\s*$/.test(a.code) && a.texts.length === 1,
        choice = (a: Arg | undefined): a is Arg => !!a && /^[^`'?]*\?\s*'[^`]*'\s*:\s*'[^`]*'\s*$/.test(a.code) && a.texts.length === 2
      if (!plain(chinese) || !(plain(english) || choice(english))) strange.push(at)
      else for (const e of english.texts) add(e, chinese.texts[0]!, at)
    }
  }
  add('{0} row', '{0} 列', 'i18n.ts')
  add('{0} rows', '{0} 列', 'i18n.ts')
  return { all, strange }
}
if (/texts\.ts$/.test(process.argv[1] ?? '')) {
  const { SAID } = await import('../src/ui/lang/said.ts'),
    words: Record<string, string> = process.argv[2] ? (await import(`../src/ui/lang/${process.argv[2]}.ts`)).default : {},
    { all } = texts()
  for (const [, chinese, english] of SAID) if (!all.has(english)) all.set(english, new Map([[chinese, ['said.ts']]]))
  const out: Record<string, string> = {}
  for (const [english, of] of all)
    for (const [chinese, at] of of) {
      const key = of.size > 1 ? `${english} | ${chinese}` : english
      if (!words[key] && !words[english]) out[key] = `${chinese} (${[...new Set(at.map((x) => x.split(':')[0]))].join(' ')})`
    }
  console.log(JSON.stringify(out, null, 1))
}
