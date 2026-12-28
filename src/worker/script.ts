import { isMy, isPg, literal, quoteId } from '../shared/dialects.ts'
import { familyOf, holds, skipToken, splitStatements, stripLeading } from '../shared/split.ts'
import type { DbKind } from '../shared/types.ts'
import { type Connection, DbError, commit, doubtful, theirsOf, unsure } from './drivers/base.ts'
import { quiet } from './transfer.ts'

const PIECE = 1 << 18
/** What psql writes for a value of COPY: a backslash hides tabs, line ends and itself. */
const COPIED: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' }

/** Runs a script on a connection as it comes in, however long it is. */
export class Script {
  statements = 0
  /** What failed and was passed over. */
  readonly failed: string[] = []
  private rest = ''
  private line = 1
  private wait = PIECE
  private readonly part = { delimiter: ';', end: 0, more: true }
  /** While the rows of a COPY come in. It is one statement to psql, so all of them are written or none. */
  private copy: { insert: string; own: boolean; bad: number } | undefined
  constructor(
    private readonly conn: Connection,
    private readonly kind: DbKind,
    private readonly o: { edit?: (sql: string) => string; /** Statements that may fail. */ optional?: RegExp; step?: () => void } = {}
  ) {}
  async write(text: string): Promise<void> {
    this.rest += text
    if (this.rest.length >= this.wait) await this.run(true)
  }
  async end(): Promise<void> {
    await this.run(false)
    if (this.conn.inTx?.()) throw new DbError('The file ends in the middle of a transaction, so nothing after its BEGIN was kept')
  }
  private take(n: number): void {
    for (let i = this.rest.indexOf('\n'); i >= 0 && i < n; i = this.rest.indexOf('\n', i + 1)) this.line++
    this.rest = this.rest.slice(n)
  }
  private async run(more: boolean): Promise<void> {
    again: for (;;) {
      if (this.copy && !(await this.rows(more))) break
      // Whole lines only: what a line means, as with GO or DELIMITER, shows at its end.
      const sql = more ? this.rest.slice(0, this.rest.lastIndexOf('\n') + 1) : this.rest,
        list = splitStatements(sql, this.kind, Object.assign(this.part, { more })),
        end = this.part.end
      let line = this.line,
        at = 0
      for (const s of list) {
        // Where its code starts, after the comments.
        const code = s.end - stripLeading(s.text, familyOf(this.kind)).length
        for (let i = sql.indexOf('\n', at); i >= 0 && i < code; i = sql.indexOf('\n', i + 1)) line++
        at = code
        const text = isPg(this.kind) ? this.psql(s.text, line) : s.text,
          copy = isPg(this.kind) ? /^COPY\s+([\s\S]+?)\s+FROM\s+stdin\b\s*([\s\S]*)/i.exec(text) : null
        if (copy) {
          if (copy[2]) throw new DbError(`Line ${line}: COPY … FROM stdin works here without options only`)
          this.copy = {
            insert: `INSERT INTO ${copy[1]}${this.kind === 'postgres' ? ' OVERRIDING SYSTEM VALUE' : ''} VALUES `,
            own: !this.conn.inTx?.(),
            bad: this.failed.length
          }
          if (this.copy.own) await this.conn.begin!()
          this.take(sql.indexOf('\n', s.end) + 1 || sql.length)
          continue again
        }
        if (text) for (let n = s.repeat ?? 1; n > 0; n--) await this.one(text, line)
      }
      this.take(end)
      break
    }
    // An unfinished statement is read again from its start, so not after every piece.
    this.wait = Math.max(PIECE, this.rest.length * 2)
  }
  private async one(text: string, line: number): Promise<void> {
    for (let n = 0; ; n++) {
      // It may stop here, which is no failure of the statement.
      this.o.step?.()
      // Asked before: a COMMIT that is refused ends the transaction, and by itself it would not do it again.
      const alone = this.kind === 'cockroachdb' && !this.conn.inTx?.()
      let sql = text
      try {
        sql = this.o.edit?.(text) ?? text
        await this.conn.run(sql, quiet)
        this.statements++
        return
      } catch (e: any) {
        // It did nothing, and asks to be told again, as somebody else changed something at the same time.
        if (!alone || e.code !== '40001' || n > 8) return this.fail(e, sql, line)
      }
      await new Promise((ok) => setTimeout(ok, 50 * (n + 1)))
    }
  }
  private fail(e: any, sql: string, line: number): void {
    const said = `Line ${line}: ${e.message}\n`,
      why = said + (sql.length > 200 ? sql.slice(0, 200) + '…' : sql),
      // From what the database said on, or only the statement: neither is ours to translate.
      theirs = why.slice(theirsOf(e) ? why.indexOf(theirsOf(e)!) : said.length),
      x = new DbError(why, { code: e.code, theirs })
    // What is in a transaction goes with the connection.
    if (doubtful(e, this.conn) && !(this.conn.open && this.conn.inTx?.() && holds(sql, this.kind))) throw unsure(x)
    if (!this.o.optional?.test(sql)) throw x
    this.failed.push(why)
  }
  /** Commands of psql are lines of their own; pg_dump puts a pair around its file. */
  private psql(text: string, line: number): string {
    for (;;) {
      const s = stripLeading(text, 'pg')
      if (!s.startsWith('\\')) return s
      if (!/^\\(un)?restrict\b/.test(s)) throw new DbError(`Line ${line}: only psql knows ${/^\S+/.exec(s)![0]}`)
      text = s.replace(/^.*\n?/, '')
    }
  }
  /** Rows of a COPY up to the line that ends them; whether that came. */
  private async rows(more: boolean): Promise<boolean> {
    const copy = this.copy!
    let values: string[] = [],
      at = 0,
      size = 0
    const flush = async () => {
      if (values.length && this.failed.length === copy.bad) await this.one(copy.insert + values.join(', '), this.line)
      this.take(at)
      values = []
      at = size = 0
    }
    for (;;) {
      const e = this.rest.indexOf('\n', at)
      if (e < 0) {
        await flush()
        if (!more) throw new DbError(`Line ${this.line}: the rows of COPY do not end`)
        return false
      }
      const line = this.rest.slice(at, e).replace(/\r$/, '')
      at = e + 1
      if (line === '\\.') {
        await flush()
        if (copy.own) await (this.failed.length === copy.bad ? commit(this.conn) : this.conn.rollback!())
        this.copy = undefined
        return true
      }
      const row = line.split('\t').map((v) =>
        v === '\\N'
          ? 'NULL'
          : literal(
              this.kind,
              v.replace(/\\([0-7]{1,3}|x[0-9a-fA-F]{1,2}|[\s\S])/g, (_, c: string) =>
                /^[0-7]/.test(c)
                  ? String.fromCharCode(parseInt(c, 8))
                  : /^x./.test(c)
                    ? String.fromCharCode(parseInt(c.slice(1), 16))
                    : (COPIED[c] ?? c)
              )
            )
      )
      values.push(`(${row.join(', ')})`)
      size += line.length
      if (values.length >= 500 || size > PIECE) await flush()
    }
  }
}

const ESCAPED: Record<string, string> = { '0': '\0', b: '\b', n: '\n', r: '\r', t: '\t', Z: '\x1a' }
/** A statement read byte by byte. mysqldump writes binary values as they are, between text in UTF-8. */
export function fromBytes(sql: string): string {
  if (!/[^\x00-\x7f]/.test(sql)) return sql
  let out = ''
  for (let i = 0; i < sql.length;) {
    const j = Math.max(skipToken(sql, i, 'mysql'), i + 1),
      token = sql.slice(i, j)
    out +=
      token.length > 2 && token[0] === "'" && out.endsWith('_binary ')
        ? `0x${Buffer.from(
            token.slice(1, -1).replace(/\\([\s\S])|''/g, (_, c?: string) => (c === undefined ? "'" : (ESCAPED[c] ?? c))),
            'latin1'
          ).toString('hex')}`
        : token
    i = j
  }
  const d = new TextDecoder('utf-8', { fatal: true })
  return utf8(d, Buffer.from(out, 'latin1')) + utf8(d)
}
/** Without `b`, whatever is left at the end. */
export const utf8 = (d: TextDecoder, b?: Buffer): string => {
  try {
    return b ? d.decode(b, { stream: true }) : d.decode()
  } catch {
    throw new DbError('The file is not UTF-8 text')
  }
}

/** A statement of a dump for a schema of another name. Text in quotes stays, but for the names PostgreSQL puts there. */
export function moved(sql: string, kind: DbKind, from: string, to: string): string {
  const family = familyOf(kind),
    name = quoteId(kind, to),
    was = quoteId(kind, from)
  if (from === to || !from || !to) return sql
  // The rows are long, and are nobody's names.
  const insert = /^INSERT INTO /.exec(sql)
  if (insert && sql.startsWith(`${was}.`, insert[0].length)) return insert[0] + name + sql.slice(insert[0].length + was.length)
  if (sql === `USE ${was}`) return `USE ${name}`
  let out = '',
    i = 0
  while (i < sql.length) {
    const word = /[A-Za-z_\u0080-\uffff]/.test(sql[i]!) ? /^[\w$\u0080-\uffff]+/.exec(sql.slice(i, i + 300))![0] : '',
      j = word ? i + word.length : Math.max(skipToken(sql, i, family), i + 1),
      token = sql.slice(i, j)
    if ((word === from || token === was) && /^\s*\./.test(sql.slice(j, j + 9)) && !/\.\s*$/.test(out.slice(-9))) out += name
    else if (
      family === 'pg' &&
      token[0] === "'" &&
      (/^::regclass\b/.test(sql.slice(j, j + 11)) || /(\bsetval|_serial_sequence)\($/.test(out.slice(-24)))
    )
      out += literal(kind, moved(token.slice(1, -1).replaceAll("''", "'"), kind, from, to))
    // The body of a function.
    else if (family === 'pg' && token[0] === '$' && token.length > 3) {
      const tag = /^\$[^$]*\$/.exec(token)![0]
      out += tag + moved(token.slice(tag.length, -tag.length), kind, from, to) + tag
    } else out += token
    i = j
  }
  return family === 'pg' ? out.replace(/^ SET search_path TO .*$/m, (l) => l.replace(literal(kind, from), () => literal(kind, to))) : out
}
/** Views and routines of MySQL belong to an account that need not exist elsewhere; there they belong to whoever makes them. */
export const unowned = (sql: string, kind: DbKind): string =>
  isMy(kind)
    ? sql.replace(
        /^(CREATE\s+(?:OR\s+REPLACE\s+)?(?:ALGORITHM\s*=\s*\w+\s+)?)DEFINER\s*=\s*(?:`(?:[^`]|``)*`|[^\s@]+)(?:@(?:`(?:[^`]|``)*`|\S+))?\s+/i,
        '$1'
      )
    : sql
