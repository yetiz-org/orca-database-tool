// The columns to offer while somebody types the filter or the order of a table: a piece of SQL, or an object of MongoDB.
import { DIALECTS, prettyId, quoteId } from './dialects.ts'
import { nameAt, scopeAt, viewAlias, viewHead } from './lint.ts'
import { familyOf, skipToken } from './split.ts'
import type { DbKind } from './types.ts'

export interface Suggestion {
  name: string
  /** What is written for it. */ text: string
}
export interface Suggestions {
  /** What gets replaced. */ from: number
  to: number
  list: Suggestion[]
}

/** A name without quotes, as the database reads it. */
const read = (kind: DbKind, name: string): string =>
  /^(pg|cql)$/.test(familyOf(kind))
    ? name.replace(/[A-Z]+/g, (x) => x.toLowerCase())
    : familyOf(kind) === 'oracle' || kind === 'jdbc'
      ? name.toUpperCase()
      : name

/** The brackets that are open at a position and the last sign before it; undefined within a text, a quoted name or a remark. */
function around(text: string, at: number, kind: DbKind): { open: string[]; last: string } | undefined {
  // With something behind it, a quote just before the position is seen to be open.
  const s = `${text.slice(0, at)}x`,
    open: string[] = []
  let last = ''
  for (let i = 0; i < at;) {
    const c = s[i]!,
      j = skipToken(s, i, familyOf(kind))
    if (j > at) return undefined
    if ('([{'.includes(c)) open.push(c)
    else if (')]}'.includes(c)) open.pop()
    if (/\S/.test(c)) last = c
    i = Math.max(j, i + 1)
  }
  return { open, last }
}

/** `asked`: also where nothing is typed yet. */
export function suggest(
  o: { kind: DbKind; table: string; columns: string[]; part: 'where' | 'order'; asked: boolean },
  text: string,
  at: number
): Suggestions | undefined {
  const { kind } = o,
    mongo = kind === 'mongodb',
    typed = /[\p{L}\p{N}_@#$]*$/u.exec(text.slice(0, at))![0],
    start = at - typed.length,
    before = text[start - 1] ?? '',
    quote = before && (mongo ? `"'` : DIALECTS[kind].quote[0]).includes(before) ? before : '',
    from = start - quote.length,
    place = around(text, from, kind),
    eq = (a: string, b?: string) => a.toLowerCase() === b?.toLowerCase()
  // A quote behind another one is part of the name.
  if (quote && text[from - 1] === quote) return undefined
  if (!place || (!quote && (/^\d/.test(typed) || (!typed && !o.asked)))) return undefined
  const dot = !mongo && place.last === '.'
  if (mongo) {
    if (place.open.at(-1) !== '{' || !/[{,]/.test(place.last)) return undefined
  } else if (dot) {
    if (!eq(viewAlias(kind) ?? o.table, nameAt(`${text.slice(0, from)}x`, from, kind).at(-2))) return undefined
  } else {
    const head = viewHead(kind, o.table, o.part),
      scope = scopeAt(head + text, head.length + from, kind)
    if (scope?.want !== 'value' || !scope.tables.some((x) => eq(x.name, o.table))) return undefined
    // Words that stand where a name could, and the type of a cast.
    if (/(\bis\s+(not\s+)?|::\s*)$/i.test(text.slice(0, from)) || (!quote && /^(null|true|false|not|exists|case)$/i.test(typed))) return undefined
  }
  let to = at + /^[\p{L}\p{N}_@#$]*/u.exec(text.slice(at))![0].length
  // All of a name in quotes; where it is not closed, the next quote belongs to another one.
  if (quote && around(text, text.length, kind)) to = Math.max(to, skipToken(text, from, familyOf(kind)))
  const quoted = (name: string) =>
      !mongo ? quoteId(kind, name) : quote === "'" ? `'${name.replace(/[\\']/g, '\\$&')}'` : JSON.stringify(name),
    written = (name: string) => {
      const id = quote || (mongo && !/^[A-Za-z_$][\w$]*$/.test(name)) ? quoted(name) : mongo ? name : prettyId(kind, name)
      if (mongo) return /^\s*:/.test(text.slice(to)) ? id : `${id}: `
      if (kind !== 'couchbase' || dot) return id
      return name === '_id' ? 'META(d).id' : `d.${id}`
    },
    want = typed.toLowerCase(),
    now = text.slice(from, to),
    // All of a name in quotes, whether they are closed yet or not.
    whole = quote ? [now, now + (mongo ? quote : DIALECTS[kind].quote[1])] : [now],
    // The column that is meant comes first, before another one that differs in nothing but case.
    rank = ({ name }: Suggestion) => {
      const same = quote ? quoted(name) : name
      return [
        !quote && name === read(kind, now),
        whole.includes(same),
        whole.some((x) => eq(x, same)),
        eq(name, typed),
        name.toLowerCase().startsWith(want),
        true
      ].indexOf(true)
    },
    list = o.columns
      .filter((name) => name.toLowerCase().includes(want))
      .map((name) => ({ name, text: written(name) }))
      .sort((a, b) => rank(a) - rank(b))
  return list.length ? { from, to, list } : undefined
}
