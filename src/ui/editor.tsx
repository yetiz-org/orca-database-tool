import {
  type CompletionContext,
  acceptCompletion,
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completeFromList,
  completionKeymap,
  snippetCompletion,
  startCompletion
} from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab, toggleComment } from '@codemirror/commands'
import { Cassandra, MSSQL, MariaSQL, MySQL, PLSQL, PostgreSQL, type SQLNamespace, SQLite, StandardSQL, sql } from '@codemirror/lang-sql'
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language'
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
import { DIALECTS } from '../shared/dialects.ts'
import { type Finding, aliasOf, joinConditions, lint, nameAt } from '../shared/lint.ts'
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

const SAY: Record<Finding['rule'], (n: string[]) => string> = {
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
  const language = () => {
    const h = DIALECTS[kind].highlight
    return h === 'none'
      ? []
      : sql({ dialect: LANG[h], upperCaseKeywords: false, ...(schema ? { schema } : {}), ...(defaultSchema ? { defaultSchema } : {}) })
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
          EditorState.languageData.of(() => (DIALECTS[cb.current.kind].sql ? [{ autocomplete: snippets }, { autocomplete: onKeys }] : [])),
          lineNumbers(),
          highlightActiveLineGutter(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          autocompletion({ maxRenderedOptions: 60 }),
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
  const silent = useRef(false)
  useEffect(() => view.current?.dispatch({ effects: words.current.reconfigure(own()) }), [tag(), hint])
  useEffect(() => {
    const v = view.current
    if (!v) return
    v.dispatch({ effects: lang.current.reconfigure(language()) })
    // The names after this dot may be what has just been read.
    const at = v.state.selection.main.head
    if (v.hasFocus && /[\w$"`\]]\.[\w$]*$/.test(v.state.sliceDoc(Math.max(0, at - 200), at))) startCompletion(v)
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
