# ChatGPT app

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

ChatGPT connects to Doop over OAuth at `/mcp`. An inline preview card shows the design
in the conversation. The MCP server itself is on [agents.md](agents.md).

## What ChatGPT needs from the server

From OpenAI's Apps SDK docs (developers.openai.com/apps-sdk: build/auth, build/mcp-server, app-submission-guidelines).

| Requirement                                                                                                                     | Where it is met                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Streamable HTTP endpoint on public HTTPS                                                                                        | `app.all('/mcp')` in `server/agents/routes/mcp.ts`                                                                  |
| 401 + `WWW-Authenticate: Bearer resource_metadata=…` for missing/stale tokens                                                   | `serveMcpRequest` in `server/agents/mcp/http.ts`                                                                    |
| Protected-resource metadata whose `authorization_servers` equals the issuer                                                     | `/.well-known/oauth-protected-resource[/mcp]`, `authorization_servers: [BETTER_AUTH_URL]`                           |
| AS metadata with `code_challenge_methods_supported: ["S256"]`, `registration_endpoint`, `token_endpoint_auth_methods_supported` | `@better-auth/oauth-provider` at `/.well-known/oauth-authorization-server` and `/.well-known/openid-configuration`  |
| Client registration: DCR (CIMD is not offered)                                                                                  | DCR at `/api/auth/oauth2/register`. `server/accounts/mcpOAuth.ts` keeps `/api/auth/mcp/register` as a legacy alias. |
| Explicit `readOnlyHint` / `destructiveHint` / `openWorldHint` on every tool                                                     | `server/agents/mcp/tools/` and extensions, enforced by `tests/mcpTools.test.ts`                                     |
| A human-readable `title` per tool                                                                                               | same                                                                                                                |
| Optional `openai/profile` tool for multi-account                                                                                | `get_profile`                                                                                                       |

The OAuth provider advertises `authorization_response_iss_parameter_supported` and includes
the issuer (`iss`) in authorization responses. Doop does not pin ChatGPT's egress certificate.

### How `serveMcpRequest` answers

- **The challenge goes in the body too.** ChatGPT offers "Connect" only when the
  `WWW-Authenticate` value is also in the 401 body as `_meta["mcp/www_authenticate"]`. The header
  carries `scope=` and, when a bearer was presented but did not validate, `error="invalid_token"`
  (RFC 6750 §3.1: no `error` when no token was sent).
- **Old cards re-fetch their template without a token.** Reopening a chat, or a token rotation,
  makes ChatGPT call `resources/read` for the component with no usable bearer; a 401 there
  strands every card ever rendered ("Failed to fetch template"). `ping`, `resources/list` and
  `resources/read` (single messages only, never a batch) therefore answer anonymously. The
  template is static and the resource list carries no user data. Authentication is required
  for `initialize` and `tools/list`. Other clients start OAuth on the first 401.
- **JSON responses, Accept normalised.** The SDK transport answers 406 to any `Accept` narrower
  than `application/json, text/event-stream`, and ChatGPT's template-fetch path sends a narrower
  one. `/mcp` normalises the header and answers with a JSON body instead of an SSE stream
  (`enableJsonResponse: true`): no Doop tool sends notifications mid-call, so a stream carried
  nothing a JSON body does not, and JSON is what every client can read.
- **The component URI is a cache key.** `ui://doop/frame-preview-<n>.html`: any change to the
  markup bumps `PREVIEW_VERSION` and appends the old URI to `RETIRED_PREVIEW_URIS`, which stay
  served forever, because a chat holding a retired URI cannot render its card.
- **Stateless on purpose.** ChatGPT relays component-initiated calls as independent requests, so
  a session-keyed server would answer "Server not initialized". Every `/mcp` request gets a fresh server.
- Every tool uses the same OAuth connection. The server requests authorization for the entire
  connection and omits per-tool `securitySchemes`.

### Annotation policy

- `readOnlyHint: true` only for tools that change nothing anywhere: reads, searches,
  screenshots, export URLs (`export_frame` returns a link). A read-only tool never claims human
  feedback: `withFeedbackNotice` only says requests are waiting and points to `get_feedback`,
  which claims them (a stored write, so not read-only), as do the tools that change the canvas.
- `destructiveHint: true` for anything that can remove or overwrite content: `delete_frame`,
  `set_canvas_pages` (can delete pages), `set_frame_html`, `set_guidelines` and
  `restore_frame_version` (replace), `append_frame_html` (`start: true` clears the frame) and
  `edit_frame_html` (find-and-replace can delete content). This also covers `upload_font`
  (replaces a face), `sync_storybook` (overwrites imported components and tokens),
  `update_instances` (can reset or detach instances), `publish_library` (can replace or
  unpublish shared components), the other component tools that change or remove a definition,
  `set_tokens` and `set_token_themes`, and deleting a folder, a canvas or a webhook.
- `openWorldHint: true` for anything reaching a third party: website viewing/importing, stock
  photos, icons, logos, inspiration, `upload_asset` and `upload_font` (fetch a URL),
  `generate_image` (external image provider), repository files, PostHog, Storybook, and creating
  or testing a webhook. `list_backgrounds` serves Doop's own library, so `false`.

## The preview card (`server/agents/chatgptApp.ts`)

ChatGPT renders an HTML component next to a tool result when the tool's `_meta` names a
resource. The server registers the current `FRAME_PREVIEW_URI` in `server/agents/chatgptApp.ts` and
keeps serving all entries in `RETIRED_PREVIEW_URIS` for existing chats. It serves the card as
`text/html;profile=mcp-app` (the MCP Apps standard, which ChatGPT now speaks) with ChatGPT's
original `openai/*` aliases set as well:

- Who is told about it (`embedsPreview`): only clients known to show the card inside the
  conversation, ChatGPT (`openai-mcp`, OAuth application `ChatGPT`) and Claude
  (`Anthropic/ClaudeAI`, `claude-ai`, OAuth applications `Claude` and `Doop for Claude Desktop`).
  Every other client gets the tools without the `_meta` link, and results without
  `structuredContent`: Pi supports MCP Apps with nowhere to embed a card and opened a browser tab
  per call, and a client that reads `structuredContent` in place of `content` (Claude Code,
  Codex) would see the card's data and nothing of the tool's answer. The resource
  itself is served to everyone, so cards already rendered keep loading. A new host that embeds
  cards is added to `EMBEDDING_CLIENTS` by both of its names.
- Tools that carry it: `get_canvas`, `set_frame_html`, `edit_frame_html`, `update_frame`,
  `get_frame_screenshot`, `import_webpage`. Each adds `structuredContent:
  CanvasPreview` (`{ canvas: {id,name,url}, frames: [{id,name,width,height,image_url,url,empty}]
  }`). The compact `get_canvas` response omits the card. `create_frame` starts with an empty frame
  and `append_frame_html` can stream many chunks. Both omit the card. A screenshot after the
  stream shows the result in one preview. A frame whose
  HTML is still empty (`empty: true`, e.g. listed by `get_canvas` mid-stream) shows a "Design in
  progress" placeholder instead of a render.
- The component shows a grid of previews and an "Open in Doop" button, which opens the frame when
  the card shows one and the canvas when it shows several, each then with its own Open link. `previewOf`
  builds `/i/<frame>.jpg?scale=1&quality=<quality>&v=<updatedAt>&card` URLs. The version changes
  with each edit and `card` keeps the image on the app's origin. The component speaks both host
  dialects: the MCP Apps handshake (`ui/initialize` with `protocolVersion: "2026-01-26"`, then
  `ui/notifications/initialized`, then `ui/notifications/tool-result`, `ui/open-link` for links,
  `ui/notifications/size-changed` after each render, `ping` answered; a JSON-RPC `error` reply
  rejects the request, so a refused handshake leaves the bridge unconnected and links fall back
  to `window.open`) and ChatGPT's original `window.openai` globals (`toolOutput`,
  `openai:set_globals`, `openExternal`). The handshake messages were taken from
  `@modelcontextprotocol/ext-apps` rather than bundling it, so there is no build step.
  Colors come from the host's `--color-*` tokens with Doop fallbacks.
- Image loads are metered: the card runs in a sandbox iframe that sends no Doop cookies, so each
  uncached render counts against the anonymous per-IP budget (`PREVIEW_RENDERS_PER_MIN`, 12).
  Three things keep it inside that budget: `get_frame_screenshot` and the card's default URL share
  one cached render (`frameScreenshot` in `server/render/previews.ts`, keyed per frame version;
  [fonts-and-assets.md](fonts-and-assets.md) says how the cache works), so
  the usual edit → screenshot → card sequence loads from cache; the card shows at most six frames
  and a "+N more" tile that opens the canvas; a failed load keeps its slot with a Retry button
  instead of vanishing.
- CSP: `resource_domains` / `resourceDomains` and `redirect_domains` are the server origin
  (`BETTER_AUTH_URL`), so self-hosted instances work unchanged. No `connect_domains`: the card
  makes no fetches. The sandbox domain is set for ChatGPT only (`openai/widgetDomain`): Claude
  rejects a `ui.domain` that isn't its own.
- Tests: `mcpTools.test.ts` (which tools carry the card, for which clients),
  `framePreviewCard.browser.test.ts` (the component in a browser), `access.server.test.ts` (the 401
  challenge and the anonymous reads).

The model's `content` never depends on the card.

## Connecting an account

- The in-app Connect modal's ChatGPT entry (`src/components/ConnectModal.tsx`) opens
  `https://chatgpt.com/plugins` with **Open ChatGPT setup**, supplies a copyable instance `/mcp`
  URL, and guides **+ → Add custom MCP server → OAuth → Create as a plugin**, sign-in,
  installation and `@Doop` in a new chat. No file download is needed. This follows OpenAI's
  [connection guide](https://developers.openai.com/plugins/deploy/connect-chatgpt).
  Account/workspace policy controls custom-server access.
- The setup link does not prefill the server URL: no arbitrary-server prefill link is documented.
  This repo has no verified published Doop plugin ID. Replace the setup link with the actual
  directory listing only once one is published; do not derive an ID from the package name.
- The public-URL flow filters HTTP and common local/private addresses. Those instances show
  guidance to open a public HTTPS instance or configure Secure MCP Tunnel instead. Claude and
  ChatGPT share `src/lib/mcpConnection.ts`: private-IP checks apply only to literal addresses,
  so numeric-leading public DNS names and public IPv6 remain available. Dialog tests cover
  these forms, including public/private IPv4-mapped IPv6. A hostname passing the filter is not
  proof of public reachability; ChatGPT checks the real connection. Tests:
  `chatgptConnection.test.tsx`, `claudeConnection.test.ts`.

## The plugin package (`chatgpt-plugin/`)

ChatGPT directory submissions are a ZIP ("plugin package"): `plugin.json` (Agent Plugins manifest
with the listing, review test cases and release notes under `extensions.com.openai`), `mcp.json`
(the one remote server, `https://doop.design/mcp`, OAuth with dynamic client registration) and
`assets/logo.png`. `node scripts/build-chatgpt-plugin.mjs` checks the dashboard's field limits
(30-char name and subtitle, 4000-char description, 3 prompts of 128, five positive and three
negative test cases) and writes `chatgpt-plugin/dist/doop.zip`. Reviewer credentials never go in
the package; the dashboard rejects them.

## Updating published MCP tools

1. Run `bun run test tests/mcpTools.test.ts tests/glassraySignals.test.ts` to check the local
   tool definitions, including the configuration with Glassray enabled.
2. After deploying changes to `/mcp`, check the published plugin's **MCP** tab. If the scan
   reports an OAuth error, reconnect the review account. Use **Rescan** to check the deployed tools.
3. Verify that each changed definition is published. A scan can discover a tool and leave it
   unpublished, or keep an earlier definition live. Check any findings. For component changes,
   verify `create_component`, `create_components` and `insert_instance`, then try creating
   and inserting a component in a fresh ChatGPT conversation on a test canvas.

## Test the app

Connect your instance through the ChatGPT plugin settings. Run a brief and check that the preview card
renders and “Open in Doop” opens the right canvas. Revoke the token and check that the next call asks
you to sign in again.
