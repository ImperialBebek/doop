# Doop architecture

Doop is a multiplayer design canvas for people and AI agents. A canvas holds pages, a page holds frames, and each
frame is a complete HTML document rendered live in the browser. This page answers how the system is put together;
[data stores](data-stores.md) answers where each kind of data lives, [MCP](mcp.md) how agents work with it, and
[components](components.md) how components, props, slots and their styling work.

## The system at a glance

Arrows point from the caller. One Node process serves HTTP and WebSocket traffic. The optional
actor runtime and rendering browsers run separately.

```mermaid
flowchart TB
  subgraph clients["Clients"]
    agent["Outside AI agents<br/>Claude Code, Cursor, Codex"]
    web["Web app<br/>frames in sandboxed iframes"]
    native["Desktop and mobile apps"]
  end

  subgraph server["Doop server, one process"]
    mcp["MCP endpoint"]
    resident["Doop Agent<br/>and automations"]
    api["HTTP API"]
    room["Realtime room<br/>one per canvas"]
    core["Canvases in memory<br/>one transaction per write"]
    render["Renderer"]
  end

  subgraph ext["External services"]
    chrome["Headless Chromium"]
    models["Model providers<br/>and other services"]
  end

  subgraph stores["Storage"]
    pg[("Postgres")]
    bucket[("Object storage")]
    actors[("Canvas actors")]
  end

  room ~~~ pg & bucket & actors
  render ~~~ chrome & models
  agent -->|"tool calls"| mcp
  web -->|"writes"| api
  web <-->|"WebSocket"| room
  native --> api
  native <--> room
  web <-.->|"actor canvases"| actors
  mcp --> core
  resident --> core
  api --> core
  mcp --> render
  api --> render
  core -->|"after commit"| room
  core -->|"with each commit"| pg
  core <-.-> actors
  api --> bucket
  render --> chrome
  resident --> models
```

| Part           | What it does                                                                                                                                     | How it talks to the rest                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Web app        | The React editor. Each frame runs in its own sandboxed iframe, with a small runtime that renders and edits its HTML.                             | Writes over HTTP; receives every change, presence and cursors over the room |
| Desktop apps   | Tauri windows around the hosted web app, adding native menus, local fonts and a local Claude Code runner.                                        | Same as the web app                                                         |
| Mobile apps    | Native iOS and Android apps; frames show in their own web views.                                                                                 | HTTP API and the room                                                       |
| HTTP API       | Canvas changes, sign-in, assets, exports and frame images.                                                                                       | Runs writes through the in-memory core                                      |
| Realtime room  | One WebSocket room per canvas: fans out committed changes, presence, cursors, agent status and the activity feed.                                | Fed by the core after each commit                                           |
| MCP endpoint   | Lets outside agents inspect and edit canvases.                                                                                                   | Same write path as the HTTP API                                             |
| Doop Agent     | The built-in agent, run when someone queues a card, @mentions an agent or an automation fires.                                                   | Calls model providers; writes through the core                              |
| Automations    | Scheduled or triggered workflows that hand work to the Doop Agent or to integrations.                                                            | Inside the server                                                           |
| Renderer       | Every server-side picture: frame images, agent screenshots, PDF and other exports, website imports.                                              | Drives headless Chromium, local or remote                                   |
| Postgres       | The durable store for everything except asset bytes and actor-held content. Embedded in development.                                             | Written by the server with each commit                                      |
| Object storage | Asset bytes: uploads, thumbnails, fonts, hosted copies of icons and photos. A local folder when no bucket is set.                                | Read and written by the server                                              |
| Canvas actors  | One durable store-and-writer per canvas, on Durable Actors, for canvases opted in: their frames, components and tokens, and every write to them. | The server and browsers both connect to a canvas's actor                    |
| Other services | Model providers (the server's own and people's connected accounts), content, integrations, billing, email.                                       | Called by the server; nearly all optional                                   |

## Where to change the server

[The entry point](../../server/index.ts) starts one HTTP server and attaches the WebSocket server to it.
[Bootstrap](../../server/bootstrap.ts) loads the state needed before the first request.
[Service wiring](../../server/wiring.ts) connects canvas writes, persistence and room broadcasts.

Everything else is in a folder of its area:

| Folder          | What is in it                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------- |
| `canvas/`       | The in-memory store, every write to a canvas, and its `frames/`, `components/` and `actor/`       |
| `agents/`       | The MCP server, the Doop Agent, and the tools and guide both share                                |
| `models/`       | Model providers, connected model accounts, agents that run on a person's desktop                  |
| `integrations/` | GitHub, Slack, Linear, PostHog, Storybook, Meta, webhooks, automations, live activities           |
| `accounts/`     | Sign-in, OAuth for MCP clients, agent keys, onboarding, instance admin                            |
| `workspaces/`   | Members, folders, canvas access, custom agents, skills, plans, billing and allowance              |
| `render/`       | Headless Chromium: frame images, screenshots, thumbnails, PDF and print export                    |
| `imports/`      | Website import and design sync                                                                    |
| `assets/`       | Uploads and object storage, images, icons, fonts                                                  |
| `realtime/`     | The WebSocket room: joining, presence, broadcasts                                                 |
| `db/`           | Schema, migrations, and how writes reach Postgres (`writes/`, with the journal of each operation) |
| `http/`         | What every route shares: middleware, body validation, rate limits, static files                   |
| `ops/`          | Error reports, analytics, mail, secrets at rest, watchdogs, health checks                         |
| `lib/`          | Small helpers with no area of their own                                                           |

The areas stand in an order, and lint lets one import only those below it
([Layer boundaries](../../.context/CODESTYLE.md#layer-boundaries)).

- Define an `/api` route once in [shared/api](../../shared/api/route.ts): its path, query, body and answer. The
  server checks requests against the definition, and the web app calls the route and types its answer by it. Add
  the handler in the `routes/` folder of its area, with the [gate](../../server/http/middleware/gates.ts) that loads a
  canvas and checks the caller's role, and mount the file in [app.ts](../../server/app.ts). Registration order
  matters. Webhooks that need raw bytes run before the JSON parser. Signed-in API routes follow the
  [session check](../../server/http/middleware/session.ts).
- Code that works on a canvas does not check where it is kept. Writes go through
  [canvasWrites.ts](../../server/canvas/canvasWrites.ts); loading and saving go through the canvas's
  [backend](../../server/canvas/canvasBackend.ts), which is [Postgres](../../server/canvas/postgresBackend.ts) or
  [its actor](../../server/canvas/actor/actorBackend.ts).
- For WebSocket changes, start with [message handling](../../server/realtime/server.ts),
  [joining a room](../../server/realtime/join.ts) or [broadcasts](../../server/realtime/broadcast.ts).
  [Access checks](../../server/realtime/access.ts) pause delivery while a member’s permissions are being checked.
- Start periodic work explicitly. [Background jobs](../../server/background.ts) start once the server listens.
  [Shutdown](../../server/shutdown.ts) stops new connections, waits for requests and flushes writes.

## How a change moves through the system

A person's edit and an agent's edit take the same path and land in the same room.

```mermaid
sequenceDiagram
  participant P as Person's browser
  participant A as AI agent
  participant S as Server memory
  participant R as Canvas room
  participant DB as Postgres
  P->>S: save frame over HTTP
  Note over S: apply as one transaction
  S->>DB: commit: the rows it changed
  S->>R: frame changed
  S-->>P: reply
  R-->>P: everyone on the canvas sees it
  S->>DB: the frame itself, a moment later
  A->>S: tool call over MCP
  Note over S: same path, same rules
  S->>DB: commit
  S->>R: frame changed
  S-->>A: tool result
```

Each request or tool call is one transaction over the server's in-memory canvases. Nothing leaves the process
until it commits: then Postgres stores the rows it changed, the room hears, and the caller gets its answer. Frames,
their versions and components are the exception: they are written shortly after. A failure, or a commit Postgres does
not take, undoes the change in memory and nothing is sent or stored. The other exception is work over many items (a
library update across canvases, linking matches frame by frame, a multi-frame import), which commits each item as it
finishes, so a failure part way keeps the items already done. An agent can also stream a frame section by
section, so viewers watch it appear as each section commits. On a canvas kept in an actor, the actor commits the
write instead and the server applies each commit to memory and the room the same way.

## Key design choices

- **One stateful server process.** Canvases live in memory; Postgres is written from memory with each commit.
  Rooms, presence and streams exist only in memory, so the code assumes one server process per database.
- **One transaction per request or tool call.** A write changes memory at once and queues everything that
  leaves the process until it commits: its database rows, stored first and all together, then broadcasts and the
  answer. So a failure leaves no trace, and what was answered survives a crash, except the last moments of frames
  and components. Work over many items commits item by item.
- **Writes go over HTTP and MCP; the room fans out.** The WebSocket carries joins, page requests, cursors and
  presence from clients, and every committed change back to all of them, the author included.
- **Frames are real HTML.** There is no separate shape model: a frame is its document, rendered in a sandboxed
  iframe in the editor and in headless Chromium on the server. Shared styles (design tokens, component styles)
  are kept once per canvas and added when a frame is rendered, so changing their values rewrites no frames.
- **Pages load on demand.** Browsers and the server fetch a page's frame HTML only when it is opened, and the
  server drops pages left idle, so large canvases open quickly and memory stays bounded.
- **Humans and agents are both first-class.** Outside agents connect over MCP; the built-in Doop Agent has
  mostly the same tools. Both write through the same path and show up in presence and the activity feed.
- **Canvas actors hold storage and writes, per canvas.** An opted-in canvas keeps its frames, components and tokens
  in its own actor, which commits every write to it from the canvas's birth. Every other canvas uses the Postgres
  path. The server still keeps a copy of an actor canvas's open pages for agents and renders.

## The repo

| Folder                                                   | What it holds                                                               |
| -------------------------------------------------------- | --------------------------------------------------------------------------- |
| `src/`                                                   | The React web app                                                           |
| `server/`                                                | The server process: HTTP, room, MCP, agents, renderer, persistence          |
| `shared/`                                                | Code used by the browser, the server and the actor alike                    |
| `desktop/`                                               | The Tauri desktop apps                                                      |
| `ios/`, `android/`                                       | The native mobile apps                                                      |
| `actors/`, `generated/`                                  | The canvas actor (code and SQLite schema), its generated client             |
| `tests/`                                                 | The test suite: unit, integration and browser tests                         |
| `scripts/`, `cli/`, `workers/`                           | Maintenance scripts, the doop and Storybook CLIs, a Gemini worker           |
| `claude-extension/`, `cursor-plugin/`, `chatgpt-plugin/` | Packages that connect agent clients to Doop                                 |
| `chrome-extension/`                                      | Chrome extension                                                            |
| `public/`                                                | Static files and built bundles                                              |
| `docs/`, `.context/`                                     | Feature notes, these pages, and the agent-facing reference, specs and plans |

## How it runs

| Shape       | How                                                                                                               |
| ----------- | ----------------------------------------------------------------------------------------------------------------- |
| Development | `bun install`, then `bun run dev`: the server and the web app together, with embedded Postgres and assets on disk |
| Self-hosted | `docker compose up`: the app image (Chromium included) on port 4400 plus a Postgres container                     |
| Desktop     | The app loads doop.design or a chosen self-hosted server, so web changes reach it at once                         |

## Terms

| Term                 | Meaning                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------- |
| Canvas               | The shareable document at `/c/<id>`: pages, frames, components, tokens, comments          |
| Page                 | A named page of a canvas, holding frames; its HTML loads on demand                        |
| Frame                | An artboard on a page: a position and size plus one complete HTML document                |
| Component / instance | A reusable element defined once (the main) and used in frames as instances that follow it |
| Token                | A named design value (colour, spacing, font) frames use as a CSS variable                 |
| Room                 | Every live connection to one canvas; it fans out changes and presence                     |
| Operation            | One unit of server work (a request, a tool call, a queue turn), run as one transaction    |
| Canvas actor         | A per-canvas durable store that commits every write to its canvas                         |
| Doop Agent           | The built-in (resident) agent that runs inside the server                                 |

The detailed subsystem reference is [`.context/reference/`](../../.context/reference/INDEX.md), one page per area. See also [data stores](data-stores.md),
[MCP](mcp.md) and [components](components.md).
