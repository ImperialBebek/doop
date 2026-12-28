# Data stores

Where Doop keeps each kind of data, and which copy is the truth. See the [overview](README.md) for how the system
fits together and [MCP](mcp.md) for how agents reach it.

## The layers

```mermaid
flowchart LR
  BR["Browser<br/>preferences, working copy"]
  DT["Desktop app<br/>settings files"]
  MEM["Server memory<br/>working copy"]
  PG[("Postgres")]
  ACT[("Canvas actor databases<br/>one per actor canvas")]
  OBJ[("Object storage")]
  TP["Third parties"]
  BR <-->|"WebSocket, REST"| MEM
  DT <-->|"WebSocket, REST"| MEM
  MEM -->|"with each commit"| PG
  MEM <-->|"actor canvases"| ACT
  BR <-->|"actor canvases: edits, reads"| ACT
  MEM -->|"uploads, thumbnails"| OBJ
  MEM -->|"billing, analytics, mail, models"| TP
```

| Layer                  | What lives there                                                                                              | Truth or copy                                          | Lifetime                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------- |
| Server memory          | Open canvases and their frames' metadata, the HTML of open pages, recent logs, presence, live streams, caches | Working copy: a change is stored before it is answered | The process; an idle canvas, and an idle page's HTML, is dropped |
| Postgres               | Almost all durable data: accounts, canvases, frames, history, comments, agents, workspaces, billing           | Source of truth                                        | Permanent (embedded Postgres in dev)                             |
| Canvas actor databases | Frames of actor canvases, their components and tokens                                                         | Source of truth for what they hold                     | Until the canvas is deleted                                      |
| Object storage         | Uploaded and generated images, font files, thumbnails, backgrounds, copies of icons and stock photos          | Truth for bytes; thumbnails are derived                | Permanent; uploads are never deleted                             |
| Browser                | Preferences, drafts, clipboards; an in-memory copy of the open canvas and undo history                        | Per browser, never the truth for design data           | The browser profile                                              |
| Desktop app            | Chosen server, Claude CLI choice, per-run agent config                                                        | Per machine                                            | Per machine; run files deleted after each run                    |
| Third parties          | Billing, analytics, email, model prompts                                                                      | Theirs                                                 | Theirs                                                           |

## Where does X live?

| I am looking for…                               | Where it lives                                                                                                                                    |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| A frame's HTML                                  | `frames` table, held in server memory while its page is open. On actor canvases, in the canvas actor's database; the Postgres row keeps the rest. |
| A frame's position, size, stacking, lock        | `frames` table; always in server memory                                                                                                           |
| Pages (names, backgrounds, prototype start)     | A JSON list on the canvas row (`canvases`). Pages are not a table.                                                                                |
| Ruler guides                                    | A JSON list on the canvas row                                                                                                                     |
| Prototype interactions                          | Attributes inside the frame HTML                                                                                                                  |
| A frame's status and sign-off                   | On the frame row                                                                                                                                  |
| Earlier versions of a frame                     | `frame_versions`, on actor canvases too                                                                                                           |
| Comments and replies                            | `comments`, pinned to an element (by its id in the frame HTML), a point on a frame or a point on the canvas                                       |
| Components                                      | `components`, earlier states in `component_revisions`; on actor canvases, only in the actor's database                                            |
| Which components a frame uses                   | `component_refs`, written with the frame's HTML; on actor canvases, right after it                                                                |
| Published library components                    | `library_components`: the snapshot other canvases of the workspace use                                                                            |
| Design tokens                                   | `design_tokens`, the theme list on the canvas row; on actor canvases, only in the actor's database                                                |
| Style guides                                    | `guidelines`, history in `guideline_versions`                                                                                                     |
| An uploaded image                               | Bytes in object storage; metadata and AI description in `assets`; which frames use it in `asset_refs`                                             |
| A custom font                                   | `fonts`, pointing at an uploaded font file; each frame using it carries its own font-face rule                                                    |
| Thumbnails                                      | Object storage; which frame previews a canvas is on the canvas row                                                                                |
| Accounts, passwords, sessions                   | `user`, `account`, `session` (managed by better-auth)                                                                                             |
| Model API keys and ChatGPT tokens               | `model_accounts`, encrypted at rest when `SECRETS_ENCRYPTION_KEYS` is set                                                                         |
| Integration tokens                              | `integrations`, `slack_installations`, `linear_installations`, `github_connections`, encrypted at rest when `SECRETS_ENCRYPTION_KEYS` is set      |
| MCP OAuth tokens and headless agent keys        | `oauth_access_token`; `agent_keys` (only a hash)                                                                                                  |
| Who is online, cursors, agent presence          | Server memory only                                                                                                                                |
| Agent tasks, prompt cards and the agent's reply | `tasks`; feedback on a card in `feedback`                                                                                                         |
| Skills and custom agents                        | `skills`, `custom_agents`, `agent_overrides`, per workspace or per person                                                                         |
| Who can open a canvas                           | Owner, folder and link level on the canvas row, plus `canvas_members`, `workspace_members`, `folders`, `folder_grants` and `user_group_members`   |
| A workspace's plan and seats                    | `workspace_subscriptions` and `workspaces.seats_bought`; `stripe_subscriptions` and `stripe_customers` copy Stripe, which is the truth            |
| Automations and their runs                      | `automations`, `automation_runs`, `automation_approvals`                                                                                          |
| UI preferences (theme, panels, export scale)    | Browser localStorage                                                                                                                              |

Saved credentials are sealed with the first key in `SECRETS_ENCRYPTION_KEYS`. Development and tests use a built-in
key; in production the setting has no default, and without it credentials are stored as plain text (the server
warns at boot). A self-hosted instance must set it for the encryption to apply.

## Postgres at a glance

| Domain                      | Tables                                                                                                                                                                                                     | Note                                                    |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Accounts and sign-in        | user, session, account, verification, jwks                                                                                                                                                                 | Managed by better-auth                                  |
| OAuth                       | oauth_client, oauth_resource, oauth_client_resource, oauth_refresh_token, oauth_opaque_access_token, oauth_client_consent, oauth_client_assertion                                                          | Current OAuth tables                                    |
| Legacy OAuth                | oauth_application, oauth_access_token, oauth_consent                                                                                                                                                       | Earlier OAuth schema                                    |
| Per-person settings         | onboarding_profiles, notification_prefs, image_description_prefs, image_prefs, local_agent_preferences, cli_agent_preferences, agent_defaults, resident_usage, feature_flags                               | Keyed by person                                         |
| Community safety            | safety_terms, user_blocks, safety_reports                                                                                                                                                                  | Deleting the reporter removes their submissions         |
| Instance                    | instance_settings                                                                                                                                                                                          | One row for the whole instance                          |
| Canvases and frames         | canvases, canvas_members, frames, asset_refs, component_refs, guidelines, guideline_versions, frame_versions, activity                                                                                     | Pages, guides and themes are JSON on the canvas         |
| Comments                    | comments                                                                                                                                                                                                   | Replies point at their root                             |
| Components and tokens       | components, component_revisions, design_tokens, library_components, property_edits                                                                                                                         | Actor canvases also use SQLite                          |
| Assets and fonts            | assets, fonts, backgrounds                                                                                                                                                                                 | Bytes live in object storage                            |
| Agents                      | tasks, feedback, decisions, memory_proposals, memory_references (legacy only), custom_agents, agent_overrides, skills, agent_keys, agent_feedback, model_accounts, live_activities, live_activity_starters | Model keys encrypted when a key is set                  |
| Workspaces and billing      | workspaces, workspace_subscriptions, stripe_customers, stripe_subscriptions, workspace_members, workspace_invites, folders, folder_grants, user_groups, user_group_members                                 | The `stripe_` tables copy Stripe                        |
| Integrations                | integrations, linear_installations, slack_installations, linear_oauth_states, slack_oauth_states, linear_sessions, slack_sessions, github_connections, webhooks                                            | Secrets encrypted when a key is set                     |
| Live-app and Storybook sync | sync_keys, sync_links, sync_edges, storybook_sources                                                                                                                                                       | Not held in memory                                      |
| Automations                 | automations, automation_runs, automation_approvals                                                                                                                                                         | Approvals are kept so nothing dispatches twice          |
| Canvas actors               | actor_cleanups, actor_ticket_holders, actor_content_outbox                                                                                                                                                 | Pending deletion, ticket revocation and content updates |

The core of the model, with relationships only:

```mermaid
erDiagram
  user }o--o{ workspaces : "member of"
  user ||--o{ canvases : "owns"
  workspaces ||--o{ canvases : "holds"
  workspaces ||--o{ folders : "sorts into"
  folders ||--o{ canvases : "files"
  canvases ||--o{ frames : "contains"
  frames ||--o{ frame_versions : "history"
  canvases ||--o{ comments : "has"
  frames |o--o{ comments : "pinned to"
  canvases ||--o{ components : "defines"
  canvases ||--o{ design_tokens : "defines"
  frames }o--o{ assets : "uses"
  frames }o--o{ components : "uses"
```

The diagram shows logical relationships. Check the [schema](../../server/db/schema.ts) for database constraints.

## Only in memory

- Who is online: connections, cursors and agent presence. Browsers reconnect after a restart; agents reappear on
  their next call.
- Live agent streams into a frame and their playback. A frame cut off by a restart keeps what it had.
- Write queues: frame saves are debounced briefly, and frame versions and components are written in the background,
  a failed component write retried and counted on `/healthz/store`. Shutdown tries to flush pending writes within
  `SHUTDOWN_LIMIT_MS`. A crash, a failed final save or a timeout can lose frame and component edits that have yet to
  reach storage. The other rows of a canvas (comments, tasks, tokens, guidelines, activity) are never queued: Postgres
  has them before the change is answered. When it refuses the rows that go with something already stored elsewhere (a
  write the canvas's actor has kept, a page copy), that is answered all the same and they are stored later.
- Caches and limits: frame renders, thumbnail freshness, icon and photo copies (backed by object storage),
  inspiration results, upload tickets, rate limits. All rebuild or reset on restart.

Boot loads no canvas: each loads its metadata when something opens it, and an idle one leaves memory again. An
actor canvas's components and tokens are read from its actor the first time something needs them. The rest of a canvas stays in Postgres until something needs it. Activity lines are never held: they are read from Postgres when the Activity tab or Home's feed shows them.
Frame HTML loads per page and is dropped after the page sits unused, a canvas's component revisions load when a write
or a history read first needs them and go with its last page, its newest 100 comments load when it opens (or a comment
route, tool or agent run reaches them) and go once it is idle, and its agent tasks and their feedback load the same way;
Home and Live Activities read those of canvases not open from Postgres. Its Memory decisions and suggested rules are
never held: they are read from Postgres each time.

## Frame HTML

A frame is stored as its own source: the HTML it was written with, where each component instance is kept as a short
reference to its component. What every frame of a canvas shares (component styles and the design token values) is
not stored in the frame. It is added when the frame is shown in the editor or rendered for a screenshot or export.
So changing a token's value or a component rewrites no stored frame.

## Canvas actors

A canvas actor is a small SQLite database per canvas, hosted on Durable Actors. New canvases made, or copied, by people with the
canvas-actors feature flag are actor canvases. The actor holds that canvas's frames, its open agent streams, its
components and tokens, and from the canvas's birth it commits every write to them itself. Browsers edit and read frames on it
directly. Postgres keeps everything else: the canvas row, a frame row per frame with its metadata, versions,
comments, tasks and the rest.

## Files, browser and mobile

- **Object storage:** an S3-compatible bucket in production, a local `data/` folder in dev (beside the embedded
  Postgres). It holds uploads, generated and imported images, font files, profile photos, thumbnails, the
  background library and copies of icons and stock photos.
- **Browser** localStorage holds theme, language, panel layout, drafts, agent and export picks, clipboards (which
  hold design HTML) and half-finished sign-in or checkout flows. For signed-in users it also holds the last page
  and per-page camera for each canvas, keyed by account. The only cookies are the session cookie and PostHog's.
- **Mobile apps:** the server address and agent pick in app settings, and the session cookie on the device.
  iOS also stores the last page and per-page camera for each canvas in UserDefaults by server and account.

## Third parties

| Service                          | What Doop sends                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------- |
| Stripe                           | One customer per workspace, its subscription and seats                          |
| PostHog                          | Product events, person properties (email, name), web session replay             |
| Resend (email)                   | Verification, invites, comment digests with comment text, feedback notes        |
| Model providers                  | Agent prompts, frame HTML, screenshots, uploaded images to describe             |
| Glassray                         | Signals about how people reacted to agent work, agent reports and tool failures |
| Durable Actors                   | The canvas actor databases                                                      |
| Bucket provider                  | Everything in object storage                                                    |
| Remote browser (when configured) | Frame documents to render and pages to import                                   |
| Iconify, Pexels, One Page Love   | Search queries and the files fetched                                            |
| Linear, Slack, GitHub, Meta      | Agent progress and results, created issues, exported frames                     |
| Apple push                       | Live Activity updates: canvas name, agent name and status                       |
| User webhooks                    | Comment and frame events                                                        |

## Retention

| What                                | Rule                                                                                                 |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Frame versions                      | Newest 50 per frame                                                                                  |
| Style guide versions                | Newest 50 per guide                                                                                  |
| Component revisions                 | Newest 20 per component                                                                              |
| Automation runs                     | Newest 100 finished runs per automation                                                              |
| MCP OAuth tokens                    | Expired ones deleted daily, the newest per user and client kept                                      |
| OAuth states, Live Activity tokens  | Deleted when expired                                                                                 |
| Tasks, comments, activity, feedback | Never pruned in Postgres; memory keeps the newest 100 comments, tasks and feedback of an open canvas |
| Uploads                             | Never deleted                                                                                        |

Deleting a canvas removes its rows, thumbnails and actor; its uploads stay. Deleting an account deletes the canvases
only it could reach and takes it off shared ones; its uploads and some per-person rows stay.

Tables are defined in the drizzle schema under `server/db/`.
