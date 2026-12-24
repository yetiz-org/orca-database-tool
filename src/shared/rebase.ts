type Fields = Record<string, unknown>
const nested = (x: unknown): x is Fields => !!x && typeof x === 'object' && !Array.isArray(x),
  same = (a: unknown, b: unknown): boolean =>
    nested(a) && nested(b)
      ? [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => same(a[k], b[k]))
      : JSON.stringify(a) === JSON.stringify(b)
/** `mine`, which began as `base`, with what became different in `now` meanwhile. Where both changed, mine stays. */
export function rebased<T extends object>(mine: T, base: T, now: T): T {
  const out = { ...mine } as Fields,
    [a, b, c] = [mine, base, now] as Fields[] as [Fields, Fields, Fields]
  for (const k of new Set([...Object.keys(b), ...Object.keys(c)])) {
    if (same(b[k], c[k])) continue
    if (same(a[k], b[k])) {
      if (c[k] === undefined) delete out[k]
      else out[k] = c[k]
    } else if (nested(a[k]) && nested(b[k]) && nested(c[k])) out[k] = rebased(a[k] as Fields, b[k] as Fields, c[k] as Fields)
  }
  return out as T
}
