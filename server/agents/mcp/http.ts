import { recordOf } from '../../../shared/isRecord.ts'
import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { db } from '../../db/index.ts'
import * as authSchema from '../../db/authSchema.ts'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Request, Response } from 'express'
import { isAgentKeySecret, verifyAgentKey } from '../../accounts/agentKeys.ts'
import { touchMcpToken } from '../../accounts/mcpConnections.ts'
import { MCP_SCOPES, mcpGrant } from '../../accounts/mcpOAuth.ts'
import { getUserName, isBanned } from '../../accounts/auth.ts'
import { agentConnectionEvent } from '../../extensions.ts'
import { captureDaily, captureThrottled } from '../../ops/analytics.ts'
import { observeMcpRequest, type McpDiagnostics } from './diagnostics.ts'

/** Stateless streamable-HTTP MCP endpoint. */

const ANONYMOUS_METHODS = new Set(['ping', 'resources/list', 'resources/read'])

/** True for a single JSON-RPC message that only reads static server metadata. */
function isAnonymousDiscovery(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const method = (body as { method?: unknown }).method
  return typeof method === 'string' && ANONYMOUS_METHODS.has(method)
}

/* Every HTTP request gets a fresh server, so the name a client sent in
   initialize is gone by the time it calls a tool. Remember it per credential
   (a hash of the bearer, never the bearer itself); for OAuth clients the
   registered application name also survives a restart. */
const MAX_REMEMBERED_CLIENTS = 10_000

const clientNamesByCredential = new Map<string, string>()

const oauthClientNames = new Map<string, string | undefined>()

const credentialKey = (bearer: string) => createHash('sha256').update(bearer).digest('hex')

function rememberClientName(bearer: string, name: unknown) {
  if (typeof name !== 'string' || !name.trim()) return
  const key = credentialKey(bearer)
  clientNamesByCredential.delete(key)
  clientNamesByCredential.set(key, name.trim().slice(0, 80))
  if (clientNamesByCredential.size > MAX_REMEMBERED_CLIENTS) {
    const oldest = clientNamesByCredential.keys().next().value
    if (oldest) clientNamesByCredential.delete(oldest)
  }
}

async function oauthClientName(clientId: string): Promise<string | undefined> {
  if (oauthClientNames.has(clientId)) return oauthClientNames.get(clientId)
  const [app] = await db
    .select({ name: authSchema.oauthClient.name })
    .from(authSchema.oauthClient)
    .where(eq(authSchema.oauthClient.clientId, clientId))
  const name = app?.name ?? undefined
  if (oauthClientNames.size >= MAX_REMEMBERED_CLIENTS) oauthClientNames.clear()
  oauthClientNames.set(clientId, name)
  return name
}

export async function serveMcpRequest(
  req: Request,
  res: Response,
  buildMcpServer: (owner?: string, ownerId?: string, clientName?: string, diagnostics?: McpDiagnostics) => McpServer,
) {
  const diagnostics = observeMcpRequest(req, res)
  if (req.method !== 'POST') {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed. This MCP endpoint is stateless; use POST.' },
      id: null,
    })
    return
  }
  /* Two ways in, one identity. An agent key (`Authorization: Bearer dpk_…`,
     minted in Settings) is the headless path — Mastra, n8n, CI — where the
     OAuth browser dance has nobody to dance it. It resolves to its owner on
     every request, so revocation and bans bite immediately; a recognised but
     invalid key gets a 401 WITHOUT the WWW-Authenticate pointer, because
     sending a headless client into OAuth discovery helps nobody. Everything
     else falls through to the OAuth gate below. */
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]
  let session: { userId?: string | null; clientId?: string | null } | null
  if (bearer && isAgentKeySecret(bearer)) {
    session = await verifyAgentKey(bearer)
    if (!session) {
      res.status(401).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: unknown or revoked agent key' },
        id: null,
      })
      return
    }
  } else {
    /* OAuth gate: the 401 + WWW-Authenticate header is what triggers the
       browser approval flow in MCP clients (RFC 9728 discovery). */
    const grant = bearer ? await mcpGrant(bearer).catch(diagnostics.grantFailed) : null
    if (grant) touchMcpToken(grant.id)
    session = grant
  }
  /* ChatGPT re-fetches a rendered card's component template (resources/read)
     without a usable token — after a token rotation, or when an old chat is
     reopened — so gating discovery would strand every card ever rendered.
     The template is static and the resource list carries no user data, so
     those two (and ping) answer anonymously; tools stay behind the gate. */
  const anonymous = !session && isAnonymousDiscovery(req.body)
  if (!session && !anonymous) {
    const origin = `${req.protocol}://${req.get('host')}`
    /* RFC 6750 §3.1: no error attribute when no token was presented; with a
       token that did not validate, invalid_token tells ChatGPT to re-link
       rather than retry. Both the header and `_meta` carry the challenge —
       ChatGPT offers Connect only when it finds it in both. */
    const challenge = [
      'Bearer realm="doop"',
      `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      `scope="${MCP_SCOPES.join(' ')}"`,
      ...(bearer ? ['error="invalid_token"', 'error_description="The access token is expired or not valid"'] : []),
    ].join(', ')
    res
      .status(401)
      .set('WWW-Authenticate', challenge)
      .json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: this MCP server requires OAuth' },
        id: null,
        _meta: { 'mcp/www_authenticate': [challenge] },
      })
    return
  }
  if (session?.userId) diagnostics.identify(session.userId)
  /* banning revokes browser sessions, but an already-issued MCP token keeps
     validating until it expires — refuse it here so a ban is total */
  if (session?.userId && (await isBanned(session.userId))) {
    res.status(403).json({
      jsonrpc: '2.0',
      error: { code: -32003, message: 'This account has been disabled on this server.' },
      id: null,
    })
    return
  }
  /* A custom (bring-your-own) agent talking to us is the behavior we want to
     grow — instrument it. `initialize` marks a fresh client session (and is
     the only message carrying the client's name), counted once a day per
     person and client. Tool calls mark actual use,
     throttled because one design task is dozens of calls. */
  let firstTool: unknown
  if (session?.userId) {
    const msgs: unknown[] = Array.isArray(req.body) ? req.body : [req.body]
    for (const msg of msgs) {
      const { method, params } = recordOf(msg)
      if (method === 'initialize') {
        const { name: agentClient, version } = recordOf(recordOf(params).clientInfo)
        if (bearer) rememberClientName(bearer, agentClient)
        const event = agentConnectionEvent()
        captureDaily(
          session.userId,
          event ?? 'custom_agent_connected',
          {
            ...(event && { kind: 'mcp' }),
            agent_client: agentClient,
            agent_client_version: version,
          },
          typeof agentClient === 'string' ? agentClient : '',
        )
      } else if (method === 'tools/call') {
        firstTool ??= recordOf(params).name ?? 'unknown'
      }
    }
  }
  const owner = session?.userId ? await getUserName(session.userId) : undefined
  const oauthClientId = session?.clientId
  const clientName =
    (bearer ? clientNamesByCredential.get(credentialKey(bearer)) : undefined) ??
    (oauthClientId ? await oauthClientName(oauthClientId) : undefined)
  const server = buildMcpServer(owner, session?.userId ?? undefined, clientName, diagnostics)
  if (session?.userId && firstTool !== undefined) {
    captureThrottled(session.userId, 'custom_agent_used', { first_tool: diagnostics.toolName(firstTool) })
  }
  /* Stateless, and plain JSON rather than an SSE stream per response: no
     tool here sends notifications mid-call, so a stream carries nothing a
     JSON body does not, and JSON is what every client — including ChatGPT's
     narrower template-fetch path, whose Accept the SDK would otherwise
     refuse with 406 — can read. The header is normalised to match. */
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  const send = transport.send.bind(transport)
  transport.send = (message, options) => {
    diagnostics.reply(message)
    return send(message, options)
  }
  req.headers.accept = 'application/json, text/event-stream'
  res.on('close', () => {
    /* the client is gone; there is nobody left to report a close failure to */
    void transport.close()
    void server.close()
  })
  try {
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  } catch (e) {
    diagnostics.requestFailed(e)
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null })
    }
  }
}
