import { describe, expect, it } from 'vitest'
import {
  currentAuthPath,
  OAuthRequestError,
  presentClientCredentials,
  registrationBody,
  ssoStartBody,
  storedToken,
  tokenFields,
} from '../server/accounts/mcpOAuth.ts'

/* What server/accounts/mcpOAuth.ts does to a request before better-auth 1.7 reads it, so the addresses
   and request shapes agents and identity providers learned from 1.6 keep working. The HTTP
   side is in mcpOAuthAliases.server.test.ts. */

describe('where the old provider endpoints live now', () => {
  it('maps every path 1.6 served', () => {
    expect(currentAuthPath('/api/auth/mcp/authorize')).toBe('/api/auth/oauth2/authorize')
    expect(currentAuthPath('/api/auth/mcp/token')).toBe('/api/auth/oauth2/token')
    expect(currentAuthPath('/api/auth/mcp/register')).toBe('/api/auth/oauth2/register')
    expect(currentAuthPath('/api/auth/mcp/userinfo')).toBe('/api/auth/oauth2/userinfo')
    expect(currentAuthPath('/api/auth/mcp/jwks')).toBe('/api/auth/jwks')
    expect(currentAuthPath('/api/auth/sign-in/oauth2')).toBe('/api/auth/sign-in/social')
  })

  it('answers the SSO callback identity providers were configured with', () => {
    expect(currentAuthPath('/api/auth/oauth2/callback/oidc')).toBe('/api/auth/callback/oidc')
    /* only a provider id: nothing deeper, and nothing else under /oauth2 */
    expect(currentAuthPath('/api/auth/oauth2/callback/oidc/extra')).toBe('/api/auth/oauth2/callback/oidc/extra')
    expect(currentAuthPath('/api/auth/oauth2/callback/')).toBe('/api/auth/oauth2/callback/')
  })

  it('leaves every other path alone', () => {
    for (const path of ['/api/auth/oauth2/token', '/api/auth/sign-in/email', '/api/auth/mcp/authorize/x', '/mcp'])
      expect(currentAuthPath(path)).toBe(path)
  })
})

describe('a token request', () => {
  it('reads a form as it is', () => {
    const fields = tokenFields('grant_type=refresh_token&refresh_token=a%2Bb', 'application/x-www-form-urlencoded')
    expect(Object.fromEntries(fields)).toEqual({ grant_type: 'refresh_token', refresh_token: 'a+b' })
  })

  it('reads JSON, which the old endpoint also took', () => {
    const body = JSON.stringify({
      grant_type: 'authorization_code',
      code: 'c&d=e',
      nested: { no: 1 },
      n: 3,
      none: null,
    })
    const fields = tokenFields(body, 'application/json; charset=utf-8')
    expect(Object.fromEntries(fields)).toEqual({ grant_type: 'authorization_code', code: 'c&d=e', n: '3' })
    expect(fields.toString()).toContain('code=c%26d%3De')
    expect([...tokenFields('', 'application/json')]).toEqual([])
    expect([...tokenFields('[1]', 'application/json')]).toEqual([])
  })

  it('refuses JSON it cannot read', () => {
    expect(() => tokenFields('{', 'application/json')).toThrow(OAuthRequestError)
  })
})

const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`

describe("a token request's client credentials", () => {
  it('drops a secret a public client sends, wherever it sends it', () => {
    const inBody = new URLSearchParams({ client_id: 'pub', client_secret: '' })
    expect(presentClientCredentials(inBody, undefined, 'none')).toBeUndefined()
    expect(Object.fromEntries(inBody)).toEqual({ client_id: 'pub' })

    const inHeader = new URLSearchParams({ grant_type: 'refresh_token' })
    expect(presentClientCredentials(inHeader, basic('pub', ''), 'none')).toBeUndefined()
    expect(inHeader.get('client_id')).toBe('pub')
  })

  it("moves a confidential client's secret to where the client is registered to send it", () => {
    const toBody = new URLSearchParams({ grant_type: 'refresh_token' })
    expect(presentClientCredentials(toBody, basic('web', 's3cret'), 'client_secret_post')).toBeUndefined()
    expect(Object.fromEntries(toBody)).toEqual({
      grant_type: 'refresh_token',
      client_id: 'web',
      client_secret: 's3cret',
    })

    const toHeader = new URLSearchParams({ client_id: 'web', client_secret: 's3:cret' })
    const header = presentClientCredentials(toHeader, undefined, 'client_secret_basic')
    expect(Buffer.from(header!.slice(6), 'base64').toString()).toBe('web:s3%3Acret')
    expect(toHeader.has('client_secret')).toBe(false)
  })

  it('leaves alone what it cannot place: an unknown client, another scheme, another method', () => {
    const fields = new URLSearchParams({ client_id: 'x', client_secret: 'y' })
    expect(presentClientCredentials(fields, undefined, undefined)).toBeUndefined()
    expect(fields.get('client_secret')).toBe('y')
    expect(presentClientCredentials(fields, 'Bearer abc', 'none')).toBe('Bearer abc')
    expect(presentClientCredentials(fields, basic('x', 'y'), 'private_key_jwt')).toBe(basic('x', 'y'))
    expect(fields.get('client_secret')).toBe('y')
  })
})

describe('a registration', () => {
  it('loses the scopes Doop does not offer and the response types it never served', () => {
    const sent = { client_name: 'Agent', scope: 'openid mcp offline_access', response_types: ['code', 'token'] }
    expect(JSON.parse(registrationBody(JSON.stringify(sent)))).toEqual({
      client_name: 'Agent',
      scope: 'openid offline_access',
      response_types: ['code'],
    })
    expect(JSON.parse(registrationBody(JSON.stringify({ client_name: 'Agent', scope: 'mcp' })))).toEqual({
      client_name: 'Agent',
    })
  })

  it('goes on as it came when there is nothing to change or nothing to read', () => {
    const plain = JSON.stringify({ client_name: 'Agent', redirect_uris: ['http://127.0.0.1:1/cb'] })
    expect(JSON.parse(registrationBody(plain))).toEqual(JSON.parse(plain))
    expect(registrationBody('not json')).toBe('not json')
    expect(registrationBody('[]')).toBe('[]')
    /* a response type list without `code` is the provider's to refuse */
    expect(JSON.parse(registrationBody('{"response_types":["token"]}'))).toEqual({ response_types: ['token'] })
  })
})

it("names the old SSO start's provider the way the social sign-in does", () => {
  expect(JSON.parse(ssoStartBody('{"providerId":"oidc","callbackURL":"/"}'))).toEqual({
    provider: 'oidc',
    callbackURL: '/',
  })
  expect(ssoStartBody('{"provider":"oidc"}')).toBe('{"provider":"oidc"}')
  expect(ssoStartBody('nope')).toBe('nope')
})

it('stores a token as migration 0074 hashes one in SQL: unpadded base64url of its SHA-256', () => {
  expect(storedToken('abc')).toBe('ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0')
})
