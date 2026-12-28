import type { Cell, Column, DbKind, ExportFormat, ObjRef, TableInfo } from './types.ts'
import { isCql, isHex, literal, prettyId, qualify, quoteId, without, written } from './dialects.ts'
import { changeSql } from './sqlgen.ts'

interface FormatOptions {
  format: Exclude<ExportFormat, 'xlsx'>
  columns: Column[]
  header?: boolean
  /** Text written for NULL in CSV and TSV. */
  nullText?: string
  delimiter?: string
  sql?: {
    kind: DbKind
    ref: ObjRef
    key?: string[]
    batch?: number
    /** For a file that some client will read, not for this program itself. */ file?: boolean
    /** Goes before VALUES. */ clause?: string
    /** Tells the parts of a CQL key apart. */ table?: TableInfo
  }
  template?: Template
}
/** Text around and for each row, with `${column}` for its values. */
export interface Template {
  head: string
  row: string
  between: string
  foot: string
}
/** Text pieces for a stream of rows. */
interface RowFormatter {
  start(): string
  row(cells: Cell[]): string
  end(): string
}

const xmlEsc = (s: string) =>
  s
    .replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '\ufffd')
const mdEsc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
const str = (c: Cell) => (c === null ? '' : String(c))

function jsonValue(c: Cell, col: Column): unknown {
  // JSON has no NaN or infinity; as text they can still be read back.
  if (typeof c === 'number' && !Number.isFinite(c)) return String(c)
  if (typeof c !== 'string') return c
  if (col.kind === 'json') {
    try {
      return JSON.parse(c)
    } catch {
      return c
    }
  }
  // Only when nothing is lost: 12345678901234567890 stays text.
  if (col.kind === 'number' && c.trim() !== '' && Number.isFinite(Number(c)) && String(Number(c)) === c) return Number(c)
  return c
}

/** For a format that has to see every row before it can write the first. */
function whole(write: (rows: Cell[][]) => string): RowFormatter {
  const rows: Cell[][] = []
  return {
    start: () => '',
    row: (r) => {
      if (rows.push(r) > 200_000) throw new Error('This format holds all rows in memory and takes at most 200,000')
      return ''
    },
    end: () => write(rows)
  }
}
export function createFormatter(o: FormatOptions): RowFormatter {
  const cols = o.columns
  if (o.format === 'csv' || o.format === 'tsv') {
    const d = o.delimiter ?? (o.format === 'tsv' ? '\t' : ','),
      nul = o.nullText ?? ''
    const cell = (c: Cell) => {
      if (c === null) return nul
      const s = String(c)
      // An empty string is quoted so it can be told from NULL.
      return s === '' || s === nul || s.includes(d) || /["\r\n]|^\s|\s$/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
    }
    const line = (cells: Cell[]) => cells.map(cell).join(d) + '\n'
    return { start: () => (o.header === false ? '' : line(cols.map((c) => c.name))), row: line, end: () => '' }
  }
  if (o.format === 'json' || o.format === 'ndjson') {
    const names = uniqueNames(cols)
    // JSON goes in as the database wrote it: parsing would round long numbers.
    const one = (c: Cell, col: Column) => {
      if (col.kind === 'json' && typeof c === 'string') {
        try {
          JSON.parse(c)
          return c.trim().replace(/[\r\n]+/g, ' ')
        } catch {
          /* not JSON after all */
        }
      }
      return JSON.stringify(jsonValue(c, col))
    }
    const obj = (cells: Cell[]) => `{${cells.map((c, i) => `${JSON.stringify(names[i]!)}:${one(c, cols[i]!)}`).join(',')}}`
    if (o.format === 'ndjson') return { start: () => '', row: (r) => obj(r) + '\n', end: () => '' }
    let first = true
    return {
      start: () => '[',
      row: (r) => {
        const s = (first ? '\n  ' : ',\n  ') + obj(r)
        first = false
        return s
      },
      end: () => (first ? ']\n' : '\n]\n')
    }
  }
  if (o.format === 'markdown') {
    return {
      start: () =>
        `| ${cols.map((c) => mdEsc(c.name)).join(' | ')} |\n| ${cols.map((c) => (c.kind === 'number' ? '---:' : '---')).join(' | ')} |\n`,
      row: (r) => `| ${r.map((c) => (c === null ? 'NULL' : mdEsc(String(c)))).join(' | ')} |\n`,
      end: () => ''
    }
  }
  if (o.format === 'html') {
    return {
      start: () =>
        `<!doctype html>\n<meta charset="utf-8">\n<table>\n<thead><tr>${cols.map((c) => `<th>${xmlEsc(c.name)}</th>`).join('')}</tr></thead>\n<tbody>\n`,
      row: (r) => `<tr>${r.map((c) => `<td>${xmlEsc(str(c))}</td>`).join('')}</tr>\n`,
      end: () => '</tbody>\n</table>\n'
    }
  }
  if (o.format === 'xml') {
    return {
      start: () => '<?xml version="1.0" encoding="UTF-8"?>\n<rows>\n',
      row: (r) =>
        `  <row>${r.map((c, i) => (c === null ? `<field name="${xmlEsc(cols[i]!.name)}" null="true"/>` : `<field name="${xmlEsc(cols[i]!.name)}">${xmlEsc(String(c))}</field>`)).join('')}</row>\n`,
      end: () => '</rows>\n'
    }
  }
  if (o.format === 'template') {
    const t = o.template ?? { head: '', row: '', between: '', foot: '' },
      at = new Map(cols.map((c, i) => [c.name.toLowerCase(), i])),
      un = (s: string) => s.replace(/\\([nt\\])/g, (_, c: string) => ({ n: '\n', t: '\t' })[c] ?? c)
    const parts = un(t.row)
      .split(/(\$\{[^}]*\})/)
      .map((p) => {
        const m = /^\$\{([^}|]*)(?:\|(\w+))?\}$/.exec(p)
        if (!m) return p
        const name = m[1]!.trim(),
          how = m[2] ?? '',
          i = at.get(name.toLowerCase())
        if (name !== '#' && i === undefined) throw new Error(`The template uses ${name}, which is not a column`)
        if (how && !/^(json|sql|csv|html|raw)$/.test(how)) throw new Error(`Unknown filter ${how}: use json, sql, csv or html`)
        return { i: i ?? -1, how }
      })
    let n = 0
    const value = (c: Cell, how: string, col: Column) =>
      how === 'json'
        ? JSON.stringify(jsonValue(c, col))
        : how === 'sql'
          ? literal(o.sql?.kind ?? 'postgres', c, col.type, col.kind)
          : how === 'html'
            ? xmlEsc(str(c))
            : how === 'csv'
              ? /[",\r\n]/.test(str(c))
                ? `"${str(c).replaceAll('"', '""')}"`
                : str(c)
              : str(c)
    return {
      start: () => un(t.head),
      end: () => un(t.foot),
      row: (r) => {
        n++
        return (
          (n > 1 ? un(t.between) : '') +
          parts.map((p) => (typeof p === 'string' ? p : p.i < 0 ? String(n) : value(r[p.i]!, p.how, cols[p.i]!))).join('')
        )
      }
    }
  }
  if (o.format === 'table') {
    const wide = (x: string) => [...x].reduce((n, ch) => n + (ch > '\u2e7f' ? 2 : 1), 0),
      pad = (x: string, n: number, right: boolean) => (right ? ' '.repeat(n - wide(x)) + x : x + ' '.repeat(n - wide(x)))
    return whole((rows) => {
      const lines = [
          cols.map((c) => c.name),
          ...rows.map((r) => r.map((c) => (c === null ? 'NULL' : String(c).replace(/\s*[\r\n]+\s*/g, ' '))))
        ],
        n = cols.map((_, i) => lines.reduce((m, l) => Math.max(m, wide(l[i]!)), 0)),
        line = (l: string[], head = false) =>
          l
            .map((x, i) => pad(x, n[i]!, !head && cols[i]!.kind === 'number'))
            .join(' | ')
            .trimEnd() + '\n'
      return (
        line(lines[0]!, true) +
        n.map((x) => '-'.repeat(x)).join('-+-') +
        '\n' +
        lines
          .slice(1)
          .map((l) => line(l))
          .join('')
      )
    })
  }
  if (o.format === 'pandas') {
    const names = uniqueNames(cols),
      py = (c: Cell, col: Column) => {
        const v = jsonValue(c, col)
        return v === null
          ? 'None'
          : v === true
            ? 'True'
            : v === false
              ? 'False'
              : typeof v === 'number'
                ? String(v)
                : JSON.stringify(typeof v === 'string' ? v : c)
      }
    return whole(
      (rows) =>
        `import pandas as pd\n\ndf = pd.DataFrame({\n${cols.map((c, i) => `    ${JSON.stringify(names[i])}: [${rows.map((r) => py(r[i]!, c)).join(', ')}],\n`).join('')}})\n`
    )
  }
  const s = o.sql
  if (!s) throw new Error('SQL formats need a target table')
  const types = Object.fromEntries(cols.map((c) => [c.name, c.type])),
    value = (c: Cell, i: number): string =>
      s.file && s.kind === 'sqlserver' && typeof c === 'string' && c.includes('$(') && cols[i]!.kind !== 'binary'
        ? noVariable(c)
        : literal(s.kind, c, cols[i]!.type, cols[i]!.kind)
  if (o.format === 'list') return whole((rows) => rows.flatMap((r) => r.map(value)).join(', ') + '\n')
  if (o.format === 'sql-where')
    return whole((rows) =>
      cols
        .map((c, i) => {
          const all = new Set(rows.map((r) => (r[i] === null ? null : value(r[i]!, i)))),
            l = [...all].filter((x) => x !== null),
            q = prettyId(s.kind, c.name)
          return [l.length === 1 ? `${q} = ${l[0]}` : l.length ? `${q} IN (${l.join(', ')})` : '', all.has(null) ? `${q} IS NULL` : '']
            .filter(Boolean)
            .join(' OR ')
        })
        .map((x, _i, a) => (a.length > 1 ? `(${x})` : x))
        .join(' AND ')
    )
  const cql = isCql(s.kind) ? cqlRow(cols, s, value) : undefined
  if (cql?.counters) return { start: () => '', end: () => '', row: cql.row }
  if (o.format === 'sql-update') {
    const key = s.key ?? []
    if (!key.length) throw new Error('UPDATE statements need a primary key')
    const set = cols.map((_, i) => i).filter((i) => !key.includes(cols[i]!.name)),
      name = (i: number) => quoteId(s.kind, cols[i]!.name)
    const update = (r: Cell[], v: string[]) =>
      `UPDATE ${qualify(s.kind, s.ref)} SET ${set.map((i) => `${name(i)} = ${v[i]}`).join(', ')} WHERE ${cols.flatMap((c, i) => (key.includes(c.name) ? [r[i] === null ? `${name(i)} IS NULL` : `${name(i)} = ${v[i]}`] : [])).join(' AND ')}`
    if (written(s.kind) === 'oracle')
      return { start: () => '', end: () => '', row: (r) => (set.length ? oracleRow(cols, r, (v) => update(r, v)) : '') }
    if (s.kind === 'sqlserver' || s.kind === 'sqlite')
      return { start: () => '', end: () => '', row: (r) => (set.length ? update(r, r.map(value)) + ';\n' : '') }
    return {
      start: () => '',
      end: () => '',
      row: (r) => {
        const all = Object.fromEntries(r.map((c, i) => [cols[i]!.name, c]))
        const values = Object.fromEntries(Object.entries(all).filter(([n]) => !key.includes(n)))
        if (!Object.keys(values).length) return ''
        return (
          changeSql(
            s.kind,
            s.ref,
            { type: 'update', key: Object.fromEntries(key.map((k) => [k, all[k] ?? null])), values },
            types,
            'inline'
          ).sql + ';\n'
        )
      }
    }
  }
  // Couchbase takes one row per VALUES.
  const batch = s.kind === 'couchbase' || o.format === 'sql-rows' ? 1 : (s.batch ?? 100)
  const head = `INSERT INTO ${qualify(s.kind, s.ref)} (${cols.map((c) => quoteId(s.kind, c.name)).join(', ')})${s.clause ? ` ${s.clause}` : ''} VALUES`
  if (s.kind === 'dynamodb')
    return {
      start: () => '',
      end: () => '',
      row: (r) =>
        changeSql(s.kind, s.ref, { type: 'insert', values: Object.fromEntries(r.map((c, i) => [cols[i]!.name, c])) }, types, 'inline').sql +
        ';\n'
    }
  if (written(s.kind) === 'oracle')
    return {
      start: () => '',
      end: () => '',
      row: (r) => oracleRow(cols, r, (v) => `${head} (${v.join(v.join().length > 2000 ? ',\n' : ', ')})`)
    }
  if (cql) return { start: () => '', end: () => '', row: cql.row }
  let n = 0,
    size = 0
  return {
    start: () => '',
    row: (r) => {
      const v = `(${r.map((c, i) => value(c, i)).join(', ')})`
      const out = n === 0 ? `${head}${batch === 1 ? ' ' : '\n  '}${v}` : `,\n  ${v}`
      n++
      size += out.length
      // Servers and clients take only so much at once.
      if (n < batch && size < 1e6) return out
      n = 0
      size = 0
      return out + ';\n'
    },
    end: () => {
      const open = n > 0
      n = 0
      size = 0
      return open ? ';\n' : ''
    }
  }
}
/** Counters only take additions. Those of a whole partition come with each of its rows, and are added once. */
function cqlRow(
  cols: Column[],
  s: NonNullable<FormatOptions['sql']>,
  value: (c: Cell, i: number) => string
): { counters: boolean; row(r: Cell[]): string } {
  const at = qualify(s.kind, s.ref),
    name = (i: number) => quoteId(s.kind, cols[i]!.name),
    all = cols.map((_, i) => i),
    counter = all.filter((i) => /^counter\b/i.test(cols[i]!.type))
  const shared = new Set(s.table?.columns.filter((c) => / static$/.test(c.type)).map((c) => c.name)),
    keys = s.table?.primaryKey?.columns ?? [],
    part = new Set(keys.slice(0, s.table?.partition ?? keys.length)),
    rest = all.filter((i) => keys.includes(cols[i]!.name) && !part.has(cols[i]!.name))
  if (!counter.length)
    return {
      counters: false,
      row: (r) => {
        // A partition with nothing but its shared columns has no key for a row.
        const l = rest.some((i) => r[i] === null) ? all.filter((i) => r[i] !== null) : all
        return `INSERT INTO ${at} (${l.map(name).join(', ')})${s.clause ? ` ${s.clause}` : ''} VALUES (${l.map((i) => value(r[i]!, i)).join(', ')});\n`
      }
    }
  const key = all.filter((i) => !counter.includes(i)),
    mine = key.filter((i) => part.has(cols[i]!.name))
  const add = (r: Cell[], l: number[], where: number[]) => {
    const set = l.filter((i) => r[i] !== null)
    return set.length
      ? `UPDATE ${at} SET ${set.map((i) => `${name(i)} = ${name(i)} + ${value(r[i]!, i)}`).join(', ')} WHERE ${where.map((i) => `${name(i)} = ${value(r[i]!, i)}`).join(' AND ')};\n`
      : ''
  }
  let last = ''
  return {
    counters: true,
    row: (r) => {
      const now = JSON.stringify(mine.map((i) => r[i])),
        first = now !== last
      last = now
      return (
        (first
          ? add(
              r,
              counter.filter((i) => shared.has(cols[i]!.name)),
              mine
            )
          : '') +
        add(
          r,
          counter.filter((i) => !shared.has(cols[i]!.name)),
          key
        )
      )
    }
  }
}
/** sqlcmd puts the value of a variable, or of the environment, in place of $(NAME), inside quotes too. */
function noVariable(s: string): string {
  const { text, open, close } = without(
    s,
    ['$'],
    () => "N'$'",
    (c) => `N'${c}'`
  )
  return `${open}${literal('sqlserver', text)} COLLATE Latin1_General_BIN2${close}`
}
/** Longer than a literal of Oracle's SQL may be: 4000 bytes. */
export const longForOracle = (v: Cell, kind: Column['kind']): v is string =>
  typeof v === 'string' &&
  (kind === 'binary' ? v.length > 4002 : v.length > 4000 || (v.length > 1333 && new TextEncoder().encode(v).length > 4000))
/** One row for Oracle, as a client reads it from a file. SQL*Plus takes & for a variable, and a line that is empty, or holds only a /, for the end. */
function oracleRow(cols: Column[], row: Cell[], make: (values: string[]) => string): string {
  const quoted = (v: string): string => {
    const { text: s, open, close } = without(v, ['&', '\n', '\r', '\0'], (c) => `CHR(${c.charCodeAt(0)})`)
    const parts: string[] = []
    for (let i = 0; i < s.length;) {
      let e = Math.min(i + 500, s.length)
      if (/[\ud800-\udbff]/.test(s[e - 1]!) && e < s.length) e++
      parts.push(`'${s.slice(i, e).replaceAll("'", "''")}'`)
      i = e
    }
    return `${open}${parts.join('||\n') || "''"}${close}`
  }
  const lobs: string[] = [],
    values = row.map((c, i) => {
      const { type, kind } = cols[i]!,
        n = lobs.length + 1
      // A stand-in outside ASCII takes three bytes where the character took one.
      const grown =
        typeof c === 'string' &&
        c.length > 1333 &&
        kind !== 'binary' &&
        /[&\r\n\0]/.test(c) &&
        longForOracle(without(c, ['&', '\n', '\r', '\0'], String).text, kind)
      if (!longForOracle(c, kind) && !grown) {
        const l = literal('oracle', c, type, kind)
        return typeof c === 'string' && (l.length > 1000 || /[&\r\n\0]/.test(c)) && l.startsWith("'") ? quoted(c) : l
      }
      const whole = String(c),
        bin = kind === 'binary' && isHex(whole),
        text = bin ? whole.slice(2) : whole,
        step = 8000
      let s = `  DBMS_LOB.CREATETEMPORARY(v${n}, TRUE);\n`
      for (let a = 0; a < text.length;) {
        let e = Math.min(a + step, text.length)
        if (/[\ud800-\udbff]/.test(text[e - 1]!) && e < text.length) e++
        s += `  DBMS_LOB.APPEND(v${n}, ${bin ? `TO_BLOB(HEXTORAW(${quoted(text.slice(a, e))}))` : `TO_CLOB(${quoted(text.slice(a, e))})`});\n`
        a = e
      }
      lobs.push(`  v${n} ${bin ? 'BLOB' : 'CLOB'};\0${s}`)
      return /^(XMLTYPE|JSON)$/i.test(type) ? `${type.toUpperCase()}(v${n})` : `v${n}`
    })
  const sql = make(values)
  return lobs.length
    ? `DECLARE\n${lobs.map((l) => l.split('\0', 1)[0]).join('\n')}\nBEGIN\n${lobs.map((l) => l.slice(l.indexOf('\0') + 1)).join('')}  ${sql};\n${lobs.map((_, i) => `  DBMS_LOB.FREETEMPORARY(v${i + 1});\n`).join('')}END;\n/\n`
    : `${sql};\n`
}
export function uniqueNames(cols: Column[]): string[] {
  const seen = new Map<string, number>()
  return cols.map((c) => {
    const n = seen.get(c.name) ?? 0
    seen.set(c.name, n + 1)
    return n ? `${c.name}_${n + 1}` : c.name
  })
}

export function formatRows(o: FormatOptions, rows: Cell[][]): string {
  const f = createFormatter(o)
  return f.start() + rows.map((r) => f.row(r)).join('') + f.end()
}

// ---- import --------------------------------------------------------------

export interface Parsed {
  header: string[]
  rows: Cell[][]
  /** Source text of every value, for columns that hold JSON. */ raw?: (string | null)[][]
}

/** RFC 4180, plus any single-character delimiter. An unquoted empty field is NULL, a quoted one is ''. */
export function parseDelimited(text: string, o: { delimiter?: string; header?: boolean; nullText?: string } = {}): Parsed {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const d = o.delimiter ?? guessDelimiter(text),
    nul = o.nullText ?? ''
  const rows: Cell[][] = []
  let row: Cell[] = [],
    field = '',
    quoted = false,
    i = 0
  const endField = () => {
    row.push(!quoted && field === nul ? null : field)
    field = ''
    quoted = false
  }
  const endRow = () => {
    endField()
    rows.push(row)
    row = []
  }
  while (i < text.length) {
    const c = text[i]!
    if (c === '"' && field === '' && !quoted) {
      quoted = true
      i++
      for (;;) {
        const e = text.indexOf('"', i)
        if (e < 0) throw new Error(`Unclosed quote in row ${rows.length + 1}`)
        field += text.slice(i, e)
        if (text[e + 1] === '"') {
          field += '"'
          i = e + 2
        } else {
          i = e + 1
          break
        }
      }
      continue
    }
    if (c === d) {
      endField()
      i++
      continue
    }
    if (c === '\r' && text[i + 1] === '\n') {
      endRow()
      i += 2
      continue
    }
    if (c === '\n' || c === '\r') {
      endRow()
      i++
      continue
    }
    field += c
    i++
  }
  if (field !== '' || quoted || row.length) endRow()
  const width = rows.reduce((m, r) => Math.max(m, r.length), 0)
  // An empty line is a NULL where there is one column, and only an empty line anywhere else.
  if (width > 1) for (let k = rows.length - 1; k >= 0; k--) if (rows[k]!.length === 1 && rows[k]![0] === null) rows.splice(k, 1)
  const header =
    o.header === false
      ? Array.from({ length: width }, (_, k) => `column${k + 1}`)
      : (rows.shift() ?? []).map((h, k) => (h === null ? `column${k + 1}` : String(h).trim()))
  return { header, rows }
}
export function guessDelimiter(text: string): string {
  const line = text.slice(0, 5000).split(/\r?\n/)[0] ?? ''
  return [',', '\t', ';', '|'].map((d) => [d, line.split(d).length] as const).sort((a, b) => b[1] - a[1])[0]![0]
}
/** A JSON array of objects, one object per line, or an object holding one array. */
export function parseJsonRows(text: string): Parsed {
  let list: string[]
  // JSON.parse only checks the text; the values are cut out of it, so long numbers keep every digit.
  try {
    JSON.parse(text)
    list = jsonParts(text)
  } catch (error) {
    try {
      list = text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
      for (const l of list) JSON.parse(l)
    } catch {
      throw error
    }
  }
  if (text.trim().startsWith('{') && list.length % 2 === 0 && !list[0]?.startsWith('{')) {
    const inner = list.find((x, i) => i % 2 && x.startsWith('['))
    list = inner ? jsonParts(inner) : [text.trim()]
  } else if (!text.trim().startsWith('[') && !text.trim().startsWith('{')) throw new Error('Expected a JSON array of objects')
  const header: string[] = [],
    at = new Map<string, number>(),
    raw: (string | null)[][] = []
  for (const r of list) {
    const row: (string | null)[] = []
    if (r.startsWith('{')) {
      const p = jsonParts(r)
      for (let i = 0; i < p.length; i += 2) {
        const k = JSON.parse(p[i]!) as string
        if (!at.has(k)) {
          at.set(k, header.length)
          header.push(k)
        }
        row[at.get(k)!] = p[i + 1]!
      }
    }
    raw.push(row)
  }
  for (const r of raw) for (let i = 0; i < header.length; i++) r[i] = r[i] === undefined || r[i] === 'null' ? null : r[i]!
  return {
    header,
    raw,
    rows: raw.map((r) =>
      r.map((v): Cell =>
        v === null
          ? null
          : v[0] === '{' || v[0] === '['
            ? v
            : v[0] === '"' || v === 'true' || v === 'false'
              ? (JSON.parse(v) as Cell)
              : exact(v)
                ? Number(v)
                : v
      )
    )
  }
}
/** Whether a JS number holds a JSON number with all its digits, however it is written: 3.0 and 1e3 are numbers too. */
const exact = (v: string) =>
  v
    .replace(/[eE].*$/, '')
    .replace(/[-.]/g, '')
    .replace(/^0+/, '').length <= 15 && Number.isFinite(Number(v))
/** The parts of a JSON array, or the keys and values of an object in turn, as their own text. The text is known to be valid. */
function jsonParts(text: string): string[] {
  const out: string[] = []
  let depth = 0,
    start = -1,
    i = 0
  const cut = (end: number) => {
    const s = start < 0 ? '' : text.slice(start, end).trim()
    if (s) out.push(s)
    start = -1
  }
  for (; i < text.length; i++) {
    const c = text[i]!
    if (c === '"') {
      if (start < 0) start = i
      for (i++; text[i] !== '"'; i++) if (text[i] === '\\') i++
      continue
    }
    if (c === '[' || c === '{') {
      if (depth++ === 1 && start < 0) start = i
      continue
    }
    if (c === ']' || c === '}') {
      if (--depth === 0) cut(i)
      continue
    }
    if (depth === 1 && (c === ',' || c === ':')) {
      cut(i)
      continue
    }
    if (depth === 1 && start < 0 && !/\s/.test(c)) start = i
  }
  return out
}
/** Column types for a new table made from imported text. */
export function guessTypes(p: Parsed): ('integer' | 'number' | 'bool' | 'date' | 'timestamp' | 'text')[] {
  return p.header.map((_, i) => {
    const v = p.rows
      .slice(0, 2000)
      .map((r) => r[i])
      .filter((x) => x !== null && x !== undefined)
      .map(String)
    if (!v.length) return 'text'
    if (v.every((x) => /^-?(0|[1-9]\d{0,17})$/.test(x))) return 'integer'
    if (v.every((x) => /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(x))) return 'number'
    if (v.every((x) => /^(true|false)$/i.test(x))) return 'bool'
    if (v.every((x) => /^\d{4}-\d\d-\d\d$/.test(x))) return 'date'
    if (v.every((x) => /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(x))) return 'timestamp'
    return 'text'
  })
}
/** The closest type for a generic class in each database, for imports and copies between databases. */
export function typeFor(kind: DbKind, cls: ReturnType<typeof guessTypes>[number] | 'binary' | 'json' | 'timestamptz'): string {
  const m: Record<string, Record<Exclude<typeof cls, 'timestamptz'>, string>> = {
    pg: {
      integer: 'bigint',
      number: 'numeric',
      bool: 'boolean',
      date: 'date',
      timestamp: 'timestamp',
      text: 'text',
      binary: 'bytea',
      json: 'jsonb'
    },
    my: {
      integer: 'bigint',
      number: 'decimal(38,10)',
      bool: 'tinyint(1)',
      date: 'date',
      timestamp: 'datetime(6)',
      text: 'longtext',
      binary: 'longblob',
      json: 'json'
    },
    sqlserver: {
      integer: 'bigint',
      number: 'decimal(38,10)',
      bool: 'bit',
      date: 'date',
      timestamp: 'datetime2',
      text: 'nvarchar(max)',
      binary: 'varbinary(max)',
      json: 'nvarchar(max)'
    },
    oracle: {
      integer: 'NUMBER(19)',
      number: 'NUMBER',
      bool: 'NUMBER(1)',
      date: 'DATE',
      timestamp: 'TIMESTAMP',
      text: 'VARCHAR2(4000)',
      binary: 'BLOB',
      json: 'CLOB'
    },
    sqlite: {
      integer: 'INTEGER',
      number: 'NUMERIC',
      bool: 'INTEGER',
      date: 'TEXT',
      timestamp: 'TEXT',
      text: 'TEXT',
      binary: 'BLOB',
      json: 'TEXT'
    },
    clickhouse: {
      integer: 'Nullable(Int64)',
      number: 'Nullable(Float64)',
      bool: 'Nullable(Bool)',
      date: 'Nullable(Date32)',
      timestamp: 'Nullable(DateTime64(6))',
      text: 'Nullable(String)',
      binary: 'Nullable(String)',
      json: 'Nullable(String)'
    },
    cassandra: {
      integer: 'bigint',
      number: 'decimal',
      bool: 'boolean',
      date: 'date',
      timestamp: 'timestamp',
      text: 'text',
      binary: 'blob',
      json: 'text'
    },
    jdbc: {
      integer: 'BIGINT',
      number: 'DECIMAL(31,10)',
      bool: 'BOOLEAN',
      date: 'DATE',
      timestamp: 'TIMESTAMP',
      text: 'VARCHAR(4000)',
      binary: 'BLOB',
      json: 'VARCHAR(4000)'
    }
  }
  kind = written(kind)
  const family =
    kind === 'jdbcticks'
      ? 'jdbc'
      : /^(postgres|cockroachdb|redshift|greenplum)$/.test(kind)
        ? 'pg'
        : kind === 'mysql' || kind === 'mariadb'
          ? 'my'
          : isCql(kind)
            ? 'cassandra'
            : kind
  if (cls === 'timestamptz') {
    const zoned: Record<string, string> = { pg: 'timestamptz', sqlserver: 'datetimeoffset', oracle: 'TIMESTAMP(9) WITH TIME ZONE' }
    return zoned[family] ?? m[family]?.['timestamp'] ?? 'text'
  }
  return m[family]?.[cls] ?? 'text'
}
