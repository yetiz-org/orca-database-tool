import de from './lang/de.ts'
import es from './lang/es.ts'
import fr from './lang/fr.ts'
import ja from './lang/ja.ts'
import ko from './lang/ko.ts'
import pt from './lang/pt.ts'
import ru from './lang/ru.ts'
import { SAID } from './lang/said.ts'
import tr from './lang/tr.ts'
import zh from './lang/zh.ts'

/** The languages of Orca, in the order and with the names of its settings. */
export const LANGUAGES = {
  en: 'English',
  zh: '中文（简体）',
  'zh-Hant': '繁體中文（台灣）',
  ko: '한국어',
  ja: '日本語',
  es: 'Español',
  fr: 'Français',
  pt: 'Português (Brasil)',
  ru: 'Русский',
  tr: 'Türkçe',
  de: 'Deutsch'
}
export type Language = keyof typeof LANGUAGES
/** English and Traditional Chinese are written where they are used; the others are looked up by the English. */
export const WORDS: Partial<Record<Language, Record<string, string>>> = { zh, ko, ja, es, fr, pt, ru, tr, de }
/** As Orca maps the language of a system to one of its own. */
export function languageOf(tag: unknown): Language {
  try {
    const { language, script, region } = new Intl.Locale(String(tag).replace(/_/g, '-'))
    if (language === 'zh') {
      if (script) return script === 'Hans' ? 'zh' : script === 'Hant' ? 'zh-Hant' : 'en'
      return ['TW', 'HK', 'MO'].includes(region ?? '') ? 'zh-Hant' : 'zh'
    }
    return Object.hasOwn(LANGUAGES, language) ? (language as Language) : 'en'
  } catch {
    return 'en'
  }
}
let now: Language = 'en'
/** The language of the interface, also for dates and numbers. */
export const tag = (): Language => now
export function speak(l: Language): void {
  now = l
}
/**
 * Both languages sit side by side at the place of use, so neither can go missing; `{0}` is the first of `values`.
 * Where one English word stands for several things, the others tell them apart by the Chinese: `Key | 主鍵`.
 */
export function t(chinese: string, english: string, ...values: unknown[]): string {
  const words = WORDS[now],
    s = now === 'zh-Hant' ? chinese : (words?.[`${english} | ${chinese}`] ?? words?.[english] ?? english)
  return values.length ? s.replace(/\{(\d)\}/g, (_, i) => String(values[i])) : s
}
/** Ours stands on a line before it or behind it. A short text can be in ours by chance. */
function placeOf(theirs: string, m: string): number {
  for (let i = m.indexOf(theirs); i >= 0; i = m.indexOf(theirs, i + 1))
    if (/^$|\s/.test(m.slice(Math.max(i - 1, 0), i)) && /^$|\n/.test(m.slice(i + theirs.length, i + theirs.length + 1))) return i
  return m.indexOf(theirs)
}
/** What the worker says, in the language of the interface; `theirs` is what the database said in it, and stays as it is. */
export function said(m: string, theirs?: string): string {
  if (now === 'en') return m
  const at = theirs ? placeOf(theirs, m) : -1
  if (at >= 0) return said(m.slice(0, at)) + theirs + said(m.slice(at + theirs!.length))
  return SAID.reduce((s, [a, c, e]) => s.replace(a, (...found) => t(c, e).replace(/\$(\d)/g, (_, i) => found[i] ?? '')), m)
}
/** `2,000`, or `2.000` in German. */
export const num = (n: number): string => n.toLocaleString(now)
/** `2,000 列`, `1 row`, `2,000 rows`. */
export const nRows = (n: number): string => t('{0} 列', n === 1 ? '{0} row' : '{0} rows', num(n))
