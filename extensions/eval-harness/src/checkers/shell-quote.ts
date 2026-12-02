/** POSIX single-quote wrapping for one `sh -c` word (no nesting). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
