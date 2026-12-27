/** The same JSON over several lines. Only the space between its parts changes: read and written again, `1.0` and long numbers would become others. Undefined when it is no JSON. */
export function indentJson(s: string): string | undefined {
  try {
    JSON.parse(s)
  } catch {
    return undefined
  }
  let out = '',
    depth = 0
  const line = () => `\n${'  '.repeat(depth)}`
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (/\s/.test(c)) continue
    if (c === '"') {
      const from = i
      for (i++; s[i] !== '"'; i++) if (s[i] === '\\') i++
      out += s.slice(from, i + 1)
    } else if (c === '{' || c === '[') {
      const next = /\S/.exec(s.slice(i + 1, i + 200))?.[0] ?? /\S/.exec(s.slice(i + 1))![0]
      if (next === '}' || next === ']') {
        out += c + next
        i = s.indexOf(next, i)
      } else {
        depth++
        out += c + line()
      }
    } else if (c === '}' || c === ']') {
      depth--
      out += line() + c
    } else if (c === ',') out += c + line()
    else if (c === ':') out += ': '
    else out += c
  }
  return out
}
