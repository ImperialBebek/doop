import { env } from '../../env.ts'
import { handleLocalAgentMcp } from '../../models/routes/localAgent.ts'
import { handleGeminiCloudMcp } from '../../models/routes/geminiCloudMcp.ts'
import type express from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from '@better-auth/oauth-provider'
import { auth } from '../../accounts/auth.ts'
import { consentClient, MCP_SCOPES } from '../../accounts/mcpOAuth.ts'
import { handleMcpRequest } from '../mcp.ts'

export function mountAgentMcpRoutes(app: express.Express): void {
  app.all('/gemini-cloud/mcp/:id', (req, res, next) => {
    handleGeminiCloudMcp(req, res).catch(next)
  })
  app.all('/local-agent/mcp/:id', (req, res, next) => {
    handleLocalAgentMcp(req, res).catch(next)
  })
}

export function mountMcpConsentRoutes(app: express.Express): void {
  /* The consent page (/oauth/consent) is opened by the provider with the authorize request in
     its query string, signed. The page sends that string back as `oauth_query`: the client's name
     is read from it once the signature checks (server/accounts/mcpOAuth.ts), never from a name or id the
     page supplies, and the answer is recorded for the account whose session asks. */
  const CONSENT_EXPIRED = 'This connection request has expired. Start again from your agent.'

  app.get('/api/mcp-consent', async (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store')
      const query = typeof req.query.oauth_query === 'string' ? req.query.oauth_query : ''
      const client = await consentClient(query, (await auth.$context).secret)
      if (!client) return res.status(404).json({ error: CONSENT_EXPIRED })
      res.json(client)
    } catch (error) {
      next(error)
    }
  })

  app.post('/api/mcp-consent', async (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store')
      if (typeof req.body?.accept !== 'boolean') return res.status(400).json({ error: 'Choose whether to connect.' })
      const query = typeof req.body.oauth_query === 'string' ? req.body.oauth_query.replace(/^\?/, '') : ''
      if (!(await consentClient(query, (await auth.$context).secret)))
        return res.status(404).json({ error: CONSENT_EXPIRED })
      const result = await auth.api.oauth2Consent({
        headers: fromNodeHeaders(req.headers),
        body: { accept: req.body.accept, oauth_query: query },
      })
      res.json({ redirectURI: result.url })
    } catch (error) {
      next(error)
    }
  })
}

export function mountMcpRoutes(app: express.Express): void {
  /* MCP endpoint — point any MCP-capable AI at http://localhost:PORT/mcp.
     Protected by OAuth: unauthenticated calls get 401 + discovery pointers. */
  app.all('/mcp', handleMcpRequest)

  /* OAuth discovery metadata at the root, where MCP clients look for it
     (better-auth serves these under /api/auth; we bridge the web-standard
     handlers into Express). The provider names its end-session endpoint, which Doop keeps
     closed (UNUSED_AUTH_PATHS): a document must not send a client to an address that answers
     404, so it is left out. */
  function discoveryDocument(handler: (req: globalThis.Request) => Promise<globalThis.Response>) {
    return async (req: express.Request, res: express.Response) => {
      const out = await handler(new globalThis.Request(`${req.protocol}://${req.get('host')}${req.originalUrl}`))
      const { end_session_endpoint: _closed, ...document } = (await out.json()) as Record<string, unknown>
      res.status(out.status)
      out.headers.forEach((v, k) => k.toLowerCase() !== 'content-length' && res.setHeader(k, v))
      res.send(JSON.stringify(document))
    }
  }
  app.get('/.well-known/oauth-authorization-server', (req, res) =>
    discoveryDocument(oauthProviderAuthServerMetadata(auth))(req, res),
  )
  /* The same document under the OpenID Connect name: ChatGPT accepts either,
     but its Enterprise workspace-domain restriction reads only this one (it
     needs the userinfo_endpoint better-auth already lists there). */
  app.get('/.well-known/openid-configuration', (req, res) =>
    discoveryDocument(oauthProviderOpenIdConfigMetadata(auth))(req, res),
  )

  /* Protected-resource metadata must name the exact endpoint the CLIENT
     connected to (RFC 9728 §3.3 — strict clients such as Muse reject a `resource`
     that differs from the URL they called, so it is `<origin>/mcp`, never the bare
     origin), while the authorization server stays on the canonical origin. In dev
     the app may be reached via :4300, :4301 (vite port bump) or :4400 — all must
     validate, so the origin is echoed from the request. Both well-known paths
     serve the same document, the shape Linear ships. */
  function protectedResourceMetadata(req: express.Request, res: express.Response) {
    res.json({
      resource: `${req.protocol}://${req.get('host')}/mcp`,
      authorization_servers: [env.BETTER_AUTH_URL],
      jwks_uri: `${env.BETTER_AUTH_URL}/api/auth/jwks`,
      scopes_supported: MCP_SCOPES,
      bearer_methods_supported: ['header'],
      resource_signing_alg_values_supported: ['RS256'],
    })
  }
  app.get('/.well-known/oauth-protected-resource', protectedResourceMetadata)
  /* path-aware variant some clients probe for a resource at /mcp */
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResourceMetadata)
}
