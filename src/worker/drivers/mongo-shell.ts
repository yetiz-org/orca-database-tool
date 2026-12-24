import { BSON, Binary, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp, UUID } from 'mongodb'
import { DbError } from './base.ts'

const { EJSON } = BSON

/**
 * Parses the part of the mongo shell people type at a prompt: `db.coll.find({…}).sort({…})`.
 * A parser, not `eval`: the text never runs as code.
 */
export interface Call {
  name: string
  args: unknown[]
}
type ShellStatement =
  { type: 'show'; what: string } | { type: 'use'; database: string } | { type: 'calls'; collection?: string; calls: Call[] }

export function parseShell(text: string): ShellStatement {
  const p = new Parser(text)
  return p.statement()
}
/** One relaxed JSON value, as typed into a grid cell or filter. */
export function parseValue(text: string): unknown {
  const p = new Parser(text)
  const v = p.value()
  p.end()
  return v
}

class Parser {
  private i = 0
  constructor(private readonly s: string) {}
  private fail(what: string): never {
    throw new DbError(`${what} at position ${this.i + 1}`, { pos: this.i + 1 })
  }
  private ws(): void {
    for (;;) {
      while (/\s/.test(this.s[this.i] ?? '')) this.i++
      if (this.s.startsWith('//', this.i)) {
        const e = this.s.indexOf('\n', this.i)
        this.i = e < 0 ? this.s.length : e
      } else if (this.s.startsWith('/*', this.i)) {
        const e = this.s.indexOf('*/', this.i)
        this.i = e < 0 ? this.s.length : e + 2
      } else return
    }
  }
  private eat(c: string): boolean {
    this.ws()
    if (this.s.startsWith(c, this.i)) {
      this.i += c.length
      return true
    }
    return false
  }
  private need(c: string): void {
    if (!this.eat(c)) this.fail(`Expected ${c}`)
  }
  private ident(): string {
    this.ws()
    const m = /^[A-Za-z_$][\w$]*/.exec(this.s.slice(this.i, this.i + 200))
    if (!m) this.fail('Expected a name')
    this.i += m![0].length
    return m![0]
  }
  end(): void {
    this.ws()
    while (this.eat(';'));
    this.ws()
    if (this.i < this.s.length) this.fail('Unexpected text')
  }

  statement(): ShellStatement {
    this.ws()
    const word = /^(show|use)\s+(\S+?)\s*;?\s*$/i.exec(this.s.slice(this.i))
    if (word) return word[1]!.toLowerCase() === 'use' ? { type: 'use', database: word[2]! } : { type: 'show', what: word[2]!.toLowerCase() }
    if (this.ident() !== 'db') this.fail('A statement starts with db, show or use')
    const path: string[] = [],
      calls: Call[] = []
    for (;;) {
      if (this.eat('[')) {
        const v = this.value()
        if (typeof v !== 'string') this.fail('Expected a collection name')
        path.push(v as string)
        this.need(']')
        continue
      }
      if (!this.eat('.')) break
      const name = this.ident()
      if (this.eat('(')) {
        const args = this.args()
        if (!calls.length && !path.length && (name === 'getCollection' || name === 'collection')) {
          path.push(String(args[0]))
          continue
        }
        calls.push({ name, args })
      } else if (calls.length) this.fail(`Expected ( after ${name}`)
      else path.push(name)
    }
    this.end()
    return { type: 'calls', ...(path.length ? { collection: path.join('.') } : {}), calls }
  }
  private args(): unknown[] {
    const out: unknown[] = []
    if (this.eat(')')) return out
    do {
      this.ws()
      if (this.s[this.i] === ')') break
      out.push(this.value())
    } while (this.eat(','))
    this.need(')')
    return out
  }
  value(): unknown {
    this.ws()
    const c = this.s[this.i]
    if (c === '{') {
      this.i++
      const o: Record<string, unknown> = {}
      while (!this.eat('}')) {
        this.ws()
        const q = this.s[this.i]
        const key = q === '"' || q === "'" ? this.string() : /[\d-]/.test(q ?? '') ? String(this.number()) : this.ident()
        this.need(':')
        // Plain assignment to __proto__ would change the object instead of adding a field.
        Object.defineProperty(o, key, { value: this.value(), enumerable: true, configurable: true, writable: true })
        if (!this.eat(',')) {
          this.need('}')
          break
        }
      }
      return EJSON.deserialize(o, { relaxed: true }) === undefined ? o : ejson(o)
    }
    if (c === '[') {
      this.i++
      const a: unknown[] = []
      while (!this.eat(']')) {
        a.push(this.value())
        if (!this.eat(',')) {
          this.need(']')
          break
        }
      }
      return a
    }
    if (c === '"' || c === "'" || c === '`') return this.string()
    if (c === '/') return this.regex()
    if (/[\d.+-]/.test(c ?? '')) return this.number()
    const name = this.ident()
    switch (name) {
      case 'true':
        return true
      case 'false':
        return false
      case 'null':
        return null
      case 'undefined':
        return undefined
      case 'NaN':
        return NaN
      case 'Infinity':
        return Infinity
      case 'new':
        return this.value()
    }
    if (!this.eat('(')) this.fail(`Unknown word ${name}`)
    return construct(name, this.args(), (m) => this.fail(m))
  }
  private string(): string {
    const q = this.s[this.i++]!
    let out = ''
    for (;;) {
      const c = this.s[this.i++]
      if (c === undefined) this.fail('Unclosed string')
      if (c === q) return out
      if (c !== '\\') {
        out += c
        continue
      }
      const e = this.s[this.i++]!
      if (e === 'u' || e === 'x') {
        const n = e === 'u' ? 4 : 2
        out += String.fromCharCode(parseInt(this.s.slice(this.i, this.i + n), 16))
        this.i += n
      } else out += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', 0: '\0', '\n': '' } as Record<string, string>)[e] ?? e
    }
  }
  private regex(): RegExp {
    let j = this.i + 1,
      set = false
    while (j < this.s.length && (set || this.s[j] !== '/')) {
      if (this.s[j] === '\\') j++
      else if (this.s[j] === '[') set = true
      else if (this.s[j] === ']') set = false
      j++
    }
    const body = this.s.slice(this.i + 1, j),
      flags = /^[a-z]*/.exec(this.s.slice(j + 1))![0]
    this.i = j + 1 + flags.length
    try {
      return new RegExp(body, flags)
    } catch (e) {
      return this.fail((e as Error).message)
    }
  }
  private number(): unknown {
    const m = /^[+-]?(0x[\da-f]+|Infinity|(\d+\.?\d*|\.\d+)(e[+-]?\d+)?)/i.exec(this.s.slice(this.i, this.i + 400))
    if (!m) this.fail('Expected a value')
    this.i += m![0].length
    const n = Number(m![0])
    return /^[+-]?\d+$/.test(m![0]) && !Number.isSafeInteger(n) ? Long.fromString(m![0]) : n
  }
}
/** `{ $oid: … }`, `{ $date: … }` and friends are values, not documents. */
function ejson(o: Record<string, unknown>): unknown {
  const k = Object.keys(o)
  if (
    k.length &&
    k.every((x) => /^\$(oid|date|numberLong|numberInt|numberDouble|numberDecimal|binary|uuid|timestamp|minKey|maxKey)$/.test(x))
  )
    return EJSON.deserialize({ v: o }, { relaxed: false })['v']
  return o
}
function construct(name: string, a: unknown[], fail: (m: string) => never): unknown {
  const s = a[0] === undefined ? undefined : String(a[0])
  switch (name) {
    case 'ObjectId':
    case 'ObjectID':
      return s === undefined ? new ObjectId() : new ObjectId(s)
    case 'ISODate':
    case 'Date': {
      const d = a.length ? new Date(typeof a[0] === 'number' ? a[0] : s!) : new Date()
      return Number.isNaN(d.getTime()) ? fail(`Invalid date ${s}`) : d
    }
    case 'NumberLong':
    case 'Long':
      return Long.fromString(s ?? '0')
    case 'NumberInt':
    case 'Int32':
      return new Int32(Number(s))
    case 'NumberDecimal':
    case 'Decimal128':
      return Decimal128.fromString(s ?? '0')
    case 'Double':
      return new Double(Number(s))
    case 'UUID':
      return s === undefined ? new UUID() : new UUID(s)
    case 'BinData':
      return new Binary(Buffer.from(String(a[1]), 'base64'), Number(a[0]))
    case 'Timestamp':
      return new Timestamp({ t: Number(a[0]), i: Number(a[1] ?? 0) })
    case 'RegExp':
      return new RegExp(s ?? '', a[1] === undefined ? '' : String(a[1]))
    case 'MinKey':
      return new MinKey()
    case 'MaxKey':
      return new MaxKey()
  }
  return fail(`Unknown function ${name}`)
}
