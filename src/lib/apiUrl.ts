import type { ApiRouteKey, RouteInput } from '../../shared/api'

type Value = string | number | undefined
type Parts = { query?: Record<string, Value | readonly Value[]> } & Record<string, unknown>

/** A route's URL, by its key in shared/api. `call` (src/lib/api.ts) is how the app asks a route;
 *  this is for what the browser opens by itself, a download or a link that sends it on, and for a
 *  request with headers or a failure of its own. */
export function urlOf<Key extends ApiRouteKey>(key: Key, input: RouteInput<Key>): string {
  const { query = {}, ...params } = input as Parts
  /* in one pass, so a value with a colon in it (a page's id) is not read as a parameter */
  const path = key
    .slice(key.indexOf('/'))
    .replace(/:(\w+)/g, (_, name: string) => encodeURIComponent(String(params[name])))
  /* a list repeats its name; what is undefined is left out */
  const given = Object.entries(query).flatMap(([name, value]) =>
    [value].flat().flatMap((one) => (one === undefined ? [] : [[name, String(one)]])),
  )
  return given.length ? `${path}?${new URLSearchParams(given)}` : path
}
