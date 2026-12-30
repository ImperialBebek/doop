import { env } from '../env.ts'
import { fetchPinnedPublicUrl, parsePublicHttpUrl } from '../lib/publicUrl.ts'
import type { RequestInit as UndiciRequestInit } from 'undici'

/**
 * Treat custom endpoints as untrusted. Unless the operator allows private hosts, require public HTTPS and pin
 * the approved addresses to prevent DNS rebinding. A redirect would need a fresh check. Cap even streamed bodies
 * to bound memory use.
 */

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024

export class CustomProviderUrlError extends Error {}

export function customProvidersEnabled(): boolean {
  return env.DOOP_CUSTOM_PROVIDERS
}

function privateHostsAllowed(): boolean {
  return env.DOOP_CUSTOM_PROVIDER_PRIVATE_HOSTS
}

/** URL validation alone cannot rule out a private DNS answer. */
export function reachableUrl(raw: string | URL): URL {
  let url: URL
  try {
    url = new URL(String(raw))
  } catch {
    throw new CustomProviderUrlError('That base URL is not a valid URL')
  }
  if (privateHostsAllowed()) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new CustomProviderUrlError('The base URL must start with https:// or http://')
    }
    return url
  }
  if (url.protocol !== 'https:') {
    throw new CustomProviderUrlError('The base URL must start with https:// (this server only reaches public APIs)')
  }
  try {
    return parsePublicHttpUrl(url.href)
  } catch {
    throw new CustomProviderUrlError(
      'This server can only reach public APIs: that host is local or private. Self-hosted instances can allow private hosts (DOOP_CUSTOM_PROVIDER_PRIVATE_HOSTS).',
    )
  }
}

export async function customProviderFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = reachableUrl(input instanceof Request ? input.url : input)
  const options = { ...init, redirect: 'error' as const }
  let response: Response
  if (privateHostsAllowed()) {
    response = await fetch(url, options)
  } else {
    try {
      response = await fetchPinnedPublicUrl(url, options as Omit<UndiciRequestInit, 'dispatcher'>)
    } catch (error) {
      if (error instanceof Error && error.message === 'that host is not reachable from here') {
        throw new CustomProviderUrlError(
          'This server can only reach public APIs: that host resolves to a local or private address.',
        )
      }
      throw error
    }
  }
  return capped(response, MAX_RESPONSE_BYTES)
}

/** The response with its body cut off (as a stream error) past `max` bytes. */
function capped(response: Response, max: number): Response {
  /* a null-body status cannot be rebuilt with a stream */
  if (!response.body || [101, 204, 205, 304].includes(response.status)) return response
  let total = 0
  const limit = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength
      if (total > max) controller.error(new Error('the provider’s response was too large'))
      else controller.enqueue(chunk)
    },
  })
  const headers = new Headers(response.headers)
  /* the body below is already decoded and may be cut short */
  headers.delete('content-encoding')
  headers.delete('content-length')
  return new Response(response.body.pipeThrough(limit), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
