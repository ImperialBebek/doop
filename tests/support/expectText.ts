export function expectText(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Expected text')
  return value
}
