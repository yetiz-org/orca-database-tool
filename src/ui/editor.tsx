import {
  type CompletionContext,
  acceptCompletion,
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  closeCompletion,
  type CompletionSource,
  completeFromList,
  completionKeymap,
  completionStatus,
  snippetCompletion,
  startCompletion
} from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab, toggleComment } from '@codemirror/commands'
import {
  Cassandra,
  MSSQL,
  MariaSQL,
  MySQL,
  PLSQL,
  PostgreSQL,
  type SQLNamespace,
  SQLite,
  StandardSQL,
  keywordCompletionSource,
  schemaCompletionSource
} from '@codemirror/lang-sql'
import { HighlightStyle, LanguageSupport, bracketMatching, indentOnInput, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { type Diagnostic, forceLinting, linter } from '@codemirror/lint'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState, StateEffect, StateField } from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  hoverTooltip,
  keymap,
  lineNumbers,
  placeholder
} from '@codemirror/view'
import { tags as T } from '@lezer/highlight'
import { useEffect, useRef } from 'preact/hooks'
import { DIALECTS, prettyId, quoteId } from '../shared/dialects.ts'
import { type Finding, type Scope, aliasOf, caseCounts, joinConditions, lint, nameAt, scopeAt } from '../shared/lint.ts'
import { splitStatements, statementAt } from '../shared/split.ts'
import type { DbKind, TableInfo } from '../shared/types.ts'
import { t, tag } from './i18n.ts'
import { mac } from './kit.tsx'

const LANG = { PostgreSQL, MySQL, MariaSQL, MSSQL, SQLite, Cassandra, PLSQL, StandardSQL }
const colors = HighlightStyle.define([
  { tag: [T.keyword, T.operatorKeyword, T.modifier], color: 'var(--blue)', fontWeight: '500' },
  { tag: [T.string, T.special(T.string)], color: 'var(--good)' },
  { tag: [T.number, T.bool, T.null], color: 'var(--key)' },
  { tag: [T.lineComment, T.blockComment], color: 'var(--dim)', fontStyle: 'italic' },
  { tag: [T.typeName, T.standard(T.name)], color: 'color-mix(in srgb, var(--blue) 60%, var(--fg))' },
  { tag: T.special(T.name), color: 'var(--warn)' }
])
/** Tells CodeMirror which of its own colours to use where the style sheet sets none. */
const dark = () => EditorView.darkTheme.of(document.documentElement.classList.contains('dark'))
/** What the editor says itself. */
const phrases = () =>
  EditorState.phrases.of({
    Find: t('尋找', 'Find'),
    Replace: t('取代為', 'Replace'),
    next: t('下一個', 'next'),
    previous: t('上一個', 'previous'),
    all: t('全選', 'all'),
    'match case': t('區分大小寫', 'match case'),
    regexp: t('正規表示式', 'regexp'),
    'by word': t('全字', 'by word'),
    replace: t('取代', 'replace'),
    'replace all': t('全部取代', 'replace all'),
    close: t('關閉', 'close'),
    'Go to line': t('跳到行', 'Go to line'),
    go: t('前往', 'go'),
    'No diagnostics': t('沒有問題', 'No diagnostics')
  })
const setMarks = StateEffect.define<{ now?: [number, number]; err?: number } | null>()
const marks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(v, tr) {
    v = v.map(tr.changes)
    for (const e of tr.effects)
      if (e.is(setMarks)) {
        const out = [],
          len = tr.state.doc.length,
          m = e.value
        if (m?.now && m.now[1] > m.now[0])
          out.push(Decoration.mark({ class: 'cm-now' }).range(Math.min(m.now[0], len), Math.min(m.now[1], len)))
        if (m?.err !== undefined && m.err < len) {
          const w = /^[\w$]+|^\S/.exec(tr.state.sliceDoc(m.err, m.err + 60))
          out.push(Decoration.mark({ class: 'cm-err' }).range(m.err, Math.min(len, m.err + (w?.[0].length ?? 1))))
        }
        v = Decoration.set(
          out.filter((r) => r.from < r.to),
          true
        )
      }
    return tr.docChanged && !tr.effects.some((e) => e.is(setMarks)) ? Decoration.none : v
  },
  provide: (f) => EditorView.decorations.from(f)
})

export const SAY: Record<Finding['rule'], (n: string[]) => string> = {
  'unknown-table': ([a]) => t('目前的 schema 沒有「{0}」', 'There is no {0} in the current schema', a),
  'unknown-column': ([a, b]) => t('「{0}」沒有「{1}」這個欄位', '{0} has no column {1}', b, a),
  'null-compare': ([a]) => t('與 NULL 比較永遠不成立，請改用 {0}', 'A comparison with NULL is never true; use {0}', a),
  'no-where': ([a]) => t('{0} 沒有 WHERE，會影響所有資料列', '{0} without WHERE changes every row', a),
  'no-join': () => t('資料表之間沒有連接條件，會產生所有組合', 'No condition joins these tables, so every combination is returned'),
  'same-alias': ([a]) => t('「{0}」重複使用', '{0} is used twice', a),
  'values-count': ([a, b]) => t('欄位有 {0} 個，值有 {1} 個', '{0} columns but {1} values', a, b),
  unclosed: () => t('引號或註解沒有結尾', 'This quote or comment is not closed'),
  paren: () => t('括號不成對', 'Unbalanced parenthesis')
}
/** Short forms that open out into a statement; Tab goes from one gap to the next. */
const SNIPPETS: [string, string, string][] = [
  ['sel', 'SELECT … FROM …', 'SELECT ${*}\nFROM ${table}\nWHERE ${condition};'],
  ['selg', 'SELECT … GROUP BY …', 'SELECT ${column}, COUNT(*)\nFROM ${table}\nGROUP BY ${column}\nORDER BY 2 DESC;'],
  ['ins', 'INSERT INTO …', 'INSERT INTO ${table} (${columns})\nVALUES (${values});'],
  ['upd', 'UPDATE … WHERE …', 'UPDATE ${table}\nSET ${column} = ${value}\nWHERE ${condition};'],
  ['del', 'DELETE … WHERE …', 'DELETE FROM ${table}\nWHERE ${condition};'],
  ['ij', 'INNER JOIN … ON …', 'INNER JOIN ${table} ON ${condition}'],
  ['lj', 'LEFT JOIN … ON …', 'LEFT JOIN ${table} ON ${condition}'],
  ['cte', 'WITH … AS (…)', 'WITH ${name} AS (\n  ${query}\n)\nSELECT *\nFROM ${name};'],
  ['cas', 'CASE WHEN … END', 'CASE WHEN ${condition} THEN ${value} ELSE ${other} END'],
  ['tab', 'CREATE TABLE …', 'CREATE TABLE ${name} (\n  id int PRIMARY KEY,\n  ${column} ${type}\n);'],
  ['view', 'CREATE VIEW …', 'CREATE VIEW ${name} AS\n${query};'],
  ['ind', 'CREATE INDEX …', 'CREATE INDEX ${name} ON ${table} (${columns});']
]
const snippets = completeFromList(
  SNIPPETS.map(([label, detail, text]) => snippetCompletion(text, { label, detail, type: 'text', boost: -50 }))
)
/** The kinds of names, in the order that suits the place. */
const RANKS: Record<Scope['want'], ('columns' | 'words' | 'tables')[]> = {
  value: ['columns', 'words', 'tables'],
  word: ['words', 'columns', 'tables'],
  table: ['tables', 'words', 'columns']
}
/** Before the many that are rarely meant. */
const COMMON = new Set(
  'select from where and or not in is null like between exists join left right inner full cross on using group order by having limit offset union all distinct as asc desc case when then else end insert into values update set delete returning with count sum min max avg coalesce'.split(
    ' '
  )
)
const section = (s: Scope, what: 'columns' | 'words' | 'tables') => ({
  name: { columns: t('欄位', 'Columns'), words: t('關鍵字', 'Keywords'), tables: t('資料表', 'Tables') }[what],
  rank: RANKS[s.want].indexOf(what)
})
/** What is known about a table or a column of the schema at hand. */
function about(
  parts: string[],
  sql: string,
  kind: DbKind,
  model: TableInfo[] | undefined,
  schema: string | undefined
): HTMLElement | undefined {
  const eq = (a: string, b?: string) => a.toLowerCase() === b?.toLowerCase(),
    last = parts.at(-1)!,
    before = parts.at(-2),
    table = (n?: string) => model?.find((x) => x.name === n) ?? model?.find((x) => eq(x.name, n))
  let tb = !before || eq(before, schema) ? table(last) : undefined,
    col = undefined as TableInfo['columns'][number] | undefined
  if (!tb && before) {
    tb = table(aliasOf(sql, before, kind) ?? before)
    col = tb?.columns.find((c) => eq(c.name, last))
    if (!col) return undefined
  }
  if (!tb) {
    const own = table(aliasOf(sql, last, kind))
    if (own) tb = own
    else {
      const l =
        model?.filter(
          (x) =>
            x.columns.some((c) => eq(c.name, last)) &&
            new RegExp(`(?<![\\w$])${x.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`, 'i').test(sql)
        ) ?? []
      if (l.length !== 1) return undefined
      tb = l[0]!
      col = tb.columns.find((c) => eq(c.name, last))
    }
  }
  const el = (tag: string, text: string, cls = '') => {
      const e = document.createElement(tag)
      e.textContent = text
      e.className = cls
      return e
    },
    box = el('div', '', 'cm-doc'),
    key = (n: string) => tb!.primaryKey?.columns.includes(n),
    to = (n: string) => tb!.foreignKeys.find((f) => f.columns.includes(n))
  const line = (c: TableInfo['columns'][number]) =>
    [
      c.type,
      c.nullable ? '' : 'not null',
      key(c.name) ? t('主鍵', 'primary key') : '',
      to(c.name) ? `→ ${to(c.name)!.refTable}` : '',
      c.default ? `= ${c.default.slice(0, 60)}` : ''
    ]
      .filter(Boolean)
      .join(' · ')
  if (col) {
    box.append(el('b', `${tb.name}.${col.name}`), el('div', line(col)))
    if (col.comment) box.append(el('div', col.comment, 'dim'))
    return box
  }
  box.append(el('b', tb.name))
  if (tb.comment) box.append(el('div', tb.comment, 'dim'))
  const g = document.createElement('table')
  for (const c of tb.columns.slice(0, 20)) {
    const r = document.createElement('tr')
    r.append(el('td', c.name), el('td', line(c), 'dim'))
    g.append(r)
  }
  box.append(g)
  if (tb.columns.length > 20) box.append(el('div', t('還有 {0} 欄', '{0} more', tb.columns.length - 20), 'dim'))
  return box
}
/** Underlines a name while the key for following it is held. */
const setDef = StateEffect.define<[number, number] | null>()
const def = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(v, tr) {
    v = v.map(tr.changes)
    for (const e of tr.effects)
      if (e.is(setDef)) v = e.value ? Decoration.set([Decoration.mark({ class: 'cm-def' }).range(...e.value)]) : Decoration.none
    return v
  },
  provide: (f) => EditorView.decorations.from(f)
})

export interface EditorHandle {
  /** The name at the cursor, with what stands before its dots, and the statement around it. */
  name(): { parts: string[]; sql: string }
  text(): string
  /** The selection, or the statement at the cursor. */
  current(): { text: string; from: number; selected: boolean }
  replace(text: string): void
  insert(text: string): void
  mark(m: { now?: [number, number]; err?: number } | null): void
  focus(): void
}
export function SqlEditor({
  value,
  model,
  joins,
  onDefine,
  kind,
  schema,
  defaultSchema,
  onChange,
  handle,
  onRun,
  onRunAll,
  onFormat,
  readOnly,
  hint,
  rev
}: {
  value: string
  /** Tables of the current schema, to check names against. */ model?: TableInfo[]
  /** Those that can be joined, also of other schemas. */ joins?: TableInfo[]
  /** Go to what a name stands for. */ onDefine?: (parts: string[], sql: string) => void
  /** Counts the times `value` was replaced from outside. */ rev?: number
  kind: DbKind
  schema?: SQLNamespace
  defaultSchema?: string
  onChange?: (s: string) => void
  handle?: { current: EditorHandle | null }
  onRun?: () => void
  onRunAll?: () => void
  onFormat?: () => void
  readOnly?: boolean
  hint?: string
}) {
  const box = useRef<HTMLDivElement>(null),
    view = useRef<EditorView | null>(null),
    lang = useRef(new Compartment()),
    words = useRef(new Compartment()),
    own = () => [phrases(), ...(hint ? [placeholder(hint)] : [])],
    look = useRef(new Compartment()),
    cb = useRef({ onChange, onRun, onRunAll, onFormat, kind, model, joins, defaultSchema, onDefine })
  cb.current = { onChange, onRun, onRunAll, onFormat, kind, model, joins, defaultSchema, onDefine }
  /** The statement around a position, up to which it is written. */
  const around = (state: EditorState, pos: number) => {
    const l = cb.current.joins ?? cb.current.model
    if (!l?.length || state.doc.length > 200_000) return undefined
    const all = state.doc.toString(),
      st = splitStatements(all, cb.current.kind).find((s) => pos >= s.start && pos <= s.end + 1)
    return st && { sql: all.slice(st.start, Math.max(st.end, pos)), pos: pos - st.start, model: l }
  }
  /** What the place of a word asks for, and the columns that can be named there. */
  const scopeOf = (c: CompletionContext) => {
    const word = c.matchBefore(/["`[]?[\p{L}\p{N}_@#$]*$/u),
      from = word?.from ?? c.pos,
      st = around(c.state, from),
      node = syntaxTree(c.state).resolveInner(c.pos, -1),
      // The one of Oracle takes a name in quotes for a text.
      named = node.name === 'String' && c.state.sliceDoc(node.from, node.from + 1) === DIALECTS[cb.current.kind].quote[0],
      s = st && (named || !/Comment|String/.test(node.name)) ? scopeAt(st.sql, st.pos, cb.current.kind) : undefined
    if (!s) return undefined
    const eq = (a: string, b?: string) => a.toLowerCase() === b?.toLowerCase(),
      here = cb.current.model ?? [],
      tables = s.tables.flatMap((x) => {
        // Without a schema it is that of the schema at hand, or nobody knows which.
        const { kind } = cb.current,
          strict = caseCounts(kind),
          same = (a: string, b?: string) => (strict ? a === b : eq(a, b)),
          l = x.schema ? st!.model.filter((y) => y.schema && same(y.schema, x.schema)) : here,
          info = l.find((y) => y.name === x.name) ?? l.find((y) => same(y.name, x.name))
        return info ? [{ info, as: x.as ?? x.name }] : []
      })
    // Without its columns there is nothing to put first.
    return s.want === 'value' && !tables.length ? undefined : { s, tables, from, typed: word?.text ?? '' }
  }
  // Every source asks for the same.
  let last: { state: EditorState; pos: number; is: ReturnType<typeof scopeOf> } | undefined
  const scope = (c: CompletionContext) => {
    if (last?.state !== c.state || last.pos !== c.pos) last = { state: c.state, pos: c.pos, is: scopeOf(c) }
    return last.is
  }
  const sorted =
    (source: CompletionSource, what: 'words' | 'tables'): CompletionSource =>
    async (c) => {
      const r = await source(c),
        at = r && scope(c)
      return at
        ? {
            ...r,
            options: r.options.map((o) => ({
              ...o,
              section: section(at.s, what),
              ...(what === 'words' && COMMON.has(o.label.toLowerCase()) ? { boost: 20 } : {})
            }))
          }
        : r
    }
  const columns: CompletionSource = (c) => {
    const at = scope(c)
    if (!at || at.s.want === 'table' || (!at.typed && !c.explicit)) return null
    const { kind } = cb.current,
      [open, close] = DIALECTS[kind].quote,
      quoted = at.typed.startsWith(open),
      seen = new Map<string, number>()
    if (/["`[]/.test(at.typed) && !quoted) return null
    const id = (name: string) => (caseCounts(kind) ? name : name.toLowerCase())
    for (const { info } of at.tables) for (const x of info.columns) seen.set(id(x.name), (seen.get(id(x.name)) ?? 0) + 1)
    return {
      from: at.from,
      ...(quoted && c.state.sliceDoc(c.pos, c.pos + 1) === close ? { to: c.pos + 1 } : {}),
      validFor: quoted ? /^["`[][\p{L}\p{N}_@#$]*$/u : /^[\p{L}\p{N}_@#$]*$/u,
      options: at.tables.flatMap(({ info, as }, i) =>
        info.columns.map((x) => {
          const name = quoted ? quoteId(kind, x.name) : prettyId(kind, x.name),
            twice = seen.get(id(x.name))! > 1
          return {
            label: quoted ? name : x.name,
            ...(quoted ? { displayLabel: x.name } : {}),
            apply: twice ? `${prettyId(kind, as)}.${name}` : name,
            type: 'property',
            detail: at.tables.length > 1 ? `${as} · ${x.type}` : x.type,
            ...(x.comment ? { info: x.comment } : {}),
            // Those of the closest table first.
            boost: Math.max(-90, 90 - i),
            section: section(at.s, 'columns')
          }
        })
      )
    }
  }
  const language = () => {
    const h = DIALECTS[kind].highlight
    return h === 'none'
      ? []
      : new LanguageSupport(
          LANG[h].language,
          [
            sorted(
              schemaCompletionSource({ dialect: LANG[h], ...(schema ? { schema } : {}), ...(defaultSchema ? { defaultSchema } : {}) }),
              'tables'
            ),
            sorted(keywordCompletionSource(LANG[h], false), 'words'),
            sorted(snippets, 'words'),
            columns
          ].map((autocomplete) => LANG[h].language.data.of({ autocomplete }))
        )
  }
  useEffect(() => {
    const run = (f: 'onRun' | 'onRunAll' | 'onFormat') => () => {
      cb.current[f]?.()
      return true
    }
    const near = (view: EditorView, pos: number) => {
      const all = view.state.doc.toString(),
        st = splitStatements(all, cb.current.kind).find((s) => pos >= s.start && pos <= s.end)
      return { parts: st ? nameAt(st.text, pos - st.start, cb.current.kind) : [], sql: st?.text ?? '' }
    }
    /** Conditions for a join, by the foreign keys. */
    const links = (state: EditorState, pos: number): string[] => {
      const l = cb.current.joins ?? cb.current.model
      if (!l?.length || state.doc.length > 200_000 || !DIALECTS[cb.current.kind].foreignKeys) return []
      const all = state.doc.toString(),
        st = splitStatements(all, cb.current.kind).find((s) => pos >= s.start && pos <= s.end + 1)
      return st ? joinConditions(all.slice(st.start, pos), pos - st.start, cb.current.kind, l) : []
    }
    const onKeys = (c: CompletionContext) => {
      const word = c.matchBefore(/[\w$"`.]*$/),
        l = links(c.state, c.pos)
      return l.length
        ? {
            from: word?.from ?? c.pos,
            options: l.map((label, i) => ({ label, type: 'keyword', detail: t('外鍵', 'foreign key'), boost: 99 - i }))
          }
        : null
    }
    const follow = (view: EditorView, pos: number) => {
      const n = near(view, pos)
      if (!n.parts.length || !cb.current.onDefine) return false
      cb.current.onDefine(n.parts, n.sql)
      return true
    }
    const held = (e: MouseEvent | KeyboardEvent) => (mac ? e.metaKey : e.ctrlKey),
      hover = (e: MouseEvent, view: EditorView) => {
        const pos = held(e) && cb.current.onDefine ? view.posAtCoords({ x: e.clientX, y: e.clientY }) : null,
          w = pos === null ? null : view.state.wordAt(pos),
          now = view.state.field(def)
        if (w && near(view, pos!).parts.length) view.dispatch({ effects: setDef.of([w.from, w.to]) })
        else if (now.size) view.dispatch({ effects: setDef.of(null) })
      }
    const v = new EditorView({
      parent: box.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          keymap.of([
            { key: 'Mod-Enter', run: run('onRun') },
            { key: 'Mod-Shift-Enter', run: run('onRunAll') },
            { key: 'Shift-Alt-f', run: run('onFormat') },
            { key: 'Mod-/', run: toggleComment },
            { key: 'F12', run: (x) => follow(x, x.state.selection.main.head) },
            // Without a list it indents, as before.
            { key: 'Tab', run: acceptCompletion }
          ]),
          ...(readOnly
            ? []
            : [
                linter(
                  (x) =>
                    lint(
                      x.state.doc.length > 200_000 ? '' : x.state.doc.toString(),
                      cb.current.kind,
                      cb.current.model,
                      cb.current.defaultSchema
                    ).map((f): Diagnostic => ({
                      from: f.from,
                      to: Math.max(f.to, f.from + 1),
                      severity: f.serious ? 'error' : 'warning',
                      message: SAY[f.rule](f.names)
                    })),
                  { delay: 700 }
                )
              ]),
          def,
          EditorView.domEventHandlers({
            mousemove: (e, x) => {
              hover(e, x)
            },
            keyup: (_e, x) => {
              if (x.state.field(def).size) x.dispatch({ effects: setDef.of(null) })
            },
            mousedown: (e, x) => {
              const pos = held(e) && e.button === 0 ? x.posAtCoords({ x: e.clientX, y: e.clientY }) : null
              if (pos === null || !follow(x, pos)) return false
              e.preventDefault()
              return true
            }
          }),
          hoverTooltip((x, pos) => {
            if (x.state.doc.length > 200_000 || !cb.current.model) return null
            const n = near(x, pos),
              w = x.state.wordAt(pos),
              dom = n.parts.length && w ? about(n.parts, n.sql, cb.current.kind, cb.current.model, cb.current.defaultSchema) : undefined
            return dom && w ? { pos: w.from, end: w.to, create: () => ({ dom }) } : null
          }),
          EditorState.languageData.of(() => (DIALECTS[cb.current.kind].sql ? [{ autocomplete: onKeys }] : [])),
          lineNumbers(),
          highlightActiveLineGutter(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          autocompletion({ maxRenderedOptions: 60 }),
          // The editor closes only a list that is open. One that is still on its way would open over what was turned to, such as a menu.
          EditorView.updateListener.of((u) => {
            if (!u.view.hasFocus && completionStatus(u.state) === 'active') setTimeout(() => u.view.hasFocus || closeCompletion(u.view))
          }),
          EditorView.domEventHandlers({
            blur: (_e, x) => {
              if (completionStatus(x.state) === 'pending') setTimeout(() => x.hasFocus || closeCompletion(x))
            }
          }),
          highlightActiveLine(),
          highlightSelectionMatches(),
          EditorView.lineWrapping,
          marks,
          syntaxHighlighting(colors),
          lang.current.of(language()),
          look.current.of(dark()),
          words.current.of(own()),
          keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...completionKeymap, indentWithTab]),
          EditorState.readOnly.of(!!readOnly),
          EditorState.allowMultipleSelections.of(true),
          EditorView.updateListener.of((u) => {
            if (u.docChanged && !silent.current) cb.current.onChange?.(u.state.doc.toString())
            if (u.transactions.some((x) => x.isUserEvent('input.type'))) typed.current = Date.now()
            // A space opens no list by itself.
            const at = u.state.selection.main.head
            if (
              u.docChanged &&
              u.transactions.some((x) => x.isUserEvent('input.type')) &&
              /\bon $/i.test(u.state.sliceDoc(Math.max(0, at - 4), at)) &&
              links(u.state, at).length
            )
              setTimeout(() => u.view.dom.isConnected && startCompletion(u.view))
          })
        ]
      })
    })
    view.current = v
    // Orca switches the class in place; the page is not loaded again.
    const theme = new MutationObserver(() => v.dispatch({ effects: look.current.reconfigure(dark()) }))
    theme.observe(document.documentElement, { attributeFilter: ['class'] })
    if (handle)
      handle.current = {
        name: () => near(v, v.state.selection.main.head),
        text: () => v.state.doc.toString(),
        current() {
          const s = v.state.selection.main
          if (!s.empty) return { text: v.state.sliceDoc(s.from, s.to), from: s.from, selected: true }
          const all = v.state.doc.toString(),
            at = statementAt(splitStatements(all, cb.current.kind), s.head)
          return { text: at?.text ?? '', from: at?.start ?? 0, selected: false }
        },
        replace: (text) => v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text } }),
        insert: (text) => {
          v.dispatch(v.state.replaceSelection(text))
          v.focus()
        },
        mark: (m) => v.dispatch({ effects: setMarks.of(m) }),
        focus: () => v.focus()
      }
    return () => {
      theme.disconnect()
      v.destroy()
      view.current = null
      if (handle) handle.current = null
    }
  }, [])
  const silent = useRef(false),
    typed = useRef(0)
  useEffect(() => view.current?.dispatch({ effects: words.current.reconfigure(own()) }), [tag(), hint])
  useEffect(() => {
    const v = view.current
    if (!v) return
    v.dispatch({ effects: lang.current.reconfigure(language()) })
    // The names after this dot, or of what is being typed, may be what has just been read.
    const at = v.state.selection.main.head,
      typing = Date.now() - typed.current < 3000 ? /[\p{L}\p{N}_$]$/u : /[\w$"`\]]\.[\w$]*$/
    if (v.hasFocus && typing.test(v.state.sliceDoc(Math.max(0, at - 200), at))) startCompletion(v)
  }, [kind, schema, defaultSchema])
  useEffect(() => {
    if (view.current && model) forceLinting(view.current)
  }, [model, tag()])
  // Only a change from outside, such as the file being written on disk, replaces the text. Comparing with `value` on
  // every render would put back what the person had typed one keystroke ago.
  useEffect(() => {
    const v = view.current
    if (v && rev && v.state.doc.toString() !== value) {
      silent.current = true
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } })
      silent.current = false
    }
  }, [rev])
  return <div class="cm" ref={box} />
}
