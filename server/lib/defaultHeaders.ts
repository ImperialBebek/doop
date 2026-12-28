/**
 * Request headers with defaults under the caller's own. `{ ...defaults, ...init.headers }` reads only a plain object:
 * a `Headers` instance spreads to nothing and a `[name, value][]` list to `"0"` and `"1"`, so going through `Headers`
 * keeps every form of `HeadersInit`, with names matched case-insensitively.
 */
export function withDefaultHeaders(defaults: Record<string, string>, given?: HeadersInit): Headers {
  const headers = new Headers(defaults)
  new Headers(given).forEach((value, name) => headers.set(name, value))
  return headers
}
