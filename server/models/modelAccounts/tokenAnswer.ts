/** The provider can return an error string or an object. */
export function describe(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of ['message', 'error_description', 'error', 'detail']) {
      if (typeof record[key] === 'string') return record[key]
    }
    return JSON.stringify(value).slice(0, 200)
  }
  return ''
}

export interface IdTokenClaims {
  email?: string
  exp?: number
  'https://api.openai.com/auth'?: {
    chatgpt_account_id?: string
    chatgpt_plan_type?: string
  }
}

/**
 * Decode only tokens received directly from the token endpoint. Reading claims here does not authenticate a
 * caller.
 */
export function readIdToken(idToken: string | undefined): IdTokenClaims {
  if (!idToken) return {}
  const payload = idToken.split('.')[1]
  if (!payload) return {}
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as IdTokenClaims
  } catch {
    return {}
  }
}
