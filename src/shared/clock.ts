/** `0:07`, `12:30`, `1:05:00`. */
export function clock(ms: number): string {
  const s = Math.floor(ms / 1000),
    two = (n: number) => String(n).padStart(2, '0')
  return s < 3600 ? `${Math.floor(s / 60)}:${two(s % 60)}` : `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`
}
