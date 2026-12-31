# MCP tools

Outside AI agents (Claude Code, Codex, Cursor, ChatGPT, a script) design on Doop canvases through its MCP server,
which offers tools for canvases, sections, frames, components, tokens, comments and assets. An agent's edits take
the same write path as a person's, so everyone on the canvas watches them land live, with the agent's face beside
them. See the [overview](README.md) for where this sits in the system and [data stores](data-stores.md) for where
its writes end up.

## How it works

### Connecting

Each HTTP request to `/mcp` builds a fresh server and discards it with the response. Doop remembers the
client name by a hash of the credential and falls back to the registered OAuth application name.
Each call identifies its own canvas directly or through a frame.

The app's Connect AI dialog walks a person through each client:

| Client                   | How it connects                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------ |
| Claude Code              | `claude mcp add` with the URL, then sign-in                                          |
| Claude (web and desktop) | A remote connector, or the Claude Desktop extension that Doop's desktop app installs |
| ChatGPT                  | A connector pointed at `/mcp`; frame previews render as cards in the chat            |
| Codex                    | Doop's desktop app writes Codex's config, then Codex signs in                        |
| Cursor                   | Cursor's install link, or the Cursor marketplace plugin                              |
| Any other MCP client     | The URL plus sign-in, or an agent key                                                |
| Headless (CI, n8n, ...)  | An agent key                                                                         |
| A shell (the `doop` CLI) | An agent key; frame HTML over `/api/v1`, every other tool over plain HTTP            |

### Signing in

Both ways in lead to a Doop account, and the agent then acts as that account:

- **Agent keys**, made and revoked in Settings and sent as a bearer token. For scripts and CI, which cannot do a
  browser sign-in. A revoked key stops working on the next call.
- **OAuth sign-in**: the client opens Doop in the person's browser, they sign in (and approve, when the client
  asks for consent), and the client gets a token it refreshes for about a month.

What the agent may do then follows the person's role on each canvas, exactly as in the browser: view, comment or
edit, share-link roles included. Someone with a view link connects an agent that can read but not write.

### What happens on a call

```mermaid
sequenceDiagram
  participant A as Agent
  participant M as MCP endpoint
  participant C as Canvas in memory
  participant D as Database
  participant P as People on the canvas
  A->>M: tool call with credential
  M->>M: check account, build a fresh server
  M->>C: load and hold the canvas
  M->>C: check role, run the tool as one transaction
  C-->>M: committed, or undone on error
  C->>P: broadcast frames, tokens, status
  C->>D: save the change, a moment later
  M-->>A: result, notes
```

Most tool calls run in one transaction. If a call exceeds its work budget, the transaction rolls back.
A canvas actor commits each command as a whole. Inside `create_components`, a refused entry can be
skipped while the rest go ahead. Running out of work budget rejects the whole batch. On locally stored
canvases, `import_component` from a non-library canvas can keep completed components if a later one
fails. `update_library_everywhere` commits per canvas and multi-frame website imports commit per frame.
After a failure, check which items landed before retrying.

`create_component` creates a main from markup or an existing element. Other copies remain plain markup
until you replace them explicitly.

### Instructions and the guide

Agents arrive knowing nothing about Doop, and most of what makes a good Doop design (tokens first, a component
system, streaming a frame in sections, checking a screenshot) is convention the tool schemas cannot enforce. Two
layers of text carry it:

- **Server instructions**, a dozen short rules sent when the agent connects. The first one says to call
  `get_guide` before anything else. They are kept short because clients cut what they are sent.
- **The guide**, served by `get_guide`: a main guide (`doop-instructions`) plus topics loaded only when a task
  needs one: components, images, redesigns, comments and agents, prototypes, imported frames, and export.

### Identity and presence

An outside agent is its **account plus its `agent_name`**, a name it passes on nearly every call. So two people's
"Claude" are two agents with their own presence and tasks, while one person's agent stays the same agent across
reconnects. Any call on a canvas shows the agent there like a person, with its face in the presence stack and in
the Agents panel; it drops off after a short silence. `set_status` puts a one-line "what I am doing" beside its
face and starts a task in its history.

### What comes back

MCP is pull-only: the server cannot interrupt an agent, so results carry notes that steer the next call:

- **Waiting repo cards.** A read says when GitHub import cards are queued for the account's own agent.
- **Reuse and token hints** after a frame write: a block written out several times that should be a component,
  colours the canvas already has as tokens, a product screen built without the component system.
- **Nudges**: check a screenshot after a frame write, read the canvas's style guides, set a status.

People steer an agent with comments, which it reads with `get_comments`.

Screenshots come back only when asked for (`get_frame_screenshot`, `get_component_preview`). Tools return readable
errors so the model can correct itself. A tool failure can arrive as `isError: true` inside HTTP 200.

### Diagnosing failures

Look up the response's `X-Request-Id` in the server logs. Doop uses the Railway request ID when available
and generates a UUID otherwise. [Request diagnostics](../../server/agents/mcp/diagnostics.ts) record elapsed
time, the tool and the canvas when known. An interrupted connection leaves a disconnect warning even if
there was no response. That warning alone cannot tell which end closed the connection or whether an edit committed.

Unexpected failures also go to PostHog when enabled. A failure loading a frame or canvas is tagged
`mcp.load`, an exception in the tool is `mcp.tool`, and an HTTP 5xx returned by the adapter without an
exception is `mcp.http`. These diagnostics omit edit text, HTML, credentials, tool results and raw error messages.

### Limits

Uploads, searches, image generation and imports are rate-limited per account per minute, and writes that embed
files in frame HTML (base64 data) are refused. Every refusal says what to do instead: wait a minute, upload the
file with `upload_asset`, connect Linear first.

### The built-in Doop Agent

Doop also runs its own agent on a canvas, started by an @mention in a comment, a card in the composer
or an automation step. It shares most of its tools with the MCP server, including their names
and descriptions. It needs no `get_guide`, guideline reads, `get_comments` or
canvas listing, since a run is scoped to one canvas and its prompt already carries the guide and comments. It writes only to its own canvas, but its reads
(`get_canvas`, `list_sections`, `get_section_handoff`, `get_tokens`, the frame
screenshot, inspection and HTML reads) can look at any other canvas the person it works for can view. It lacks
`delete_frame`, `set_page_background`, `export_frame`, `upload_asset` and the
Linear and Storybook tools. It has a few of its own: frame rewrites as an
invisible draft shown on commit and a paged HTML read.

## The tool catalogue

The server registers the tools below. Integration tools check the person's connection when called.
Nearly every tool also takes `agent_name`. **R** reads, **W** changes a canvas or other Doop
state, **X** reaches outside Doop (a third-party service, the person's connected account, or the Doop team).

### Session and the Doop team (4)

| Tool             | What it does                                                   | Kind |
| ---------------- | -------------------------------------------------------------- | ---- |
| `get_guide`      | Returns a guide topic; `doop-instructions` comes first         | R    |
| `set_status`     | Shows what the agent is doing and starts a task in its history | W    |
| `report_issue`   | Tells the Doop team where Doop got in the way                  | X    |
| `share_feedback` | Ideas, improvements and praise for the Doop team               | X    |

### Canvases, pages and sections (22)

| Tool                   | What it does                                                                   | Kind |
| ---------------------- | ------------------------------------------------------------------------------ | ---- |
| `list_canvases`        | Canvases this account can open                                                 | R    |
| `get_profile`          | The connected account's id and name                                            | R    |
| `list_folders`         | Workspace folders this account can open, with its role in each                 | R    |
| `create_canvas`        | Makes a canvas, personal, in a workspace, or in one of its folders             | W    |
| `update_canvas`        | Renames the canvas                                                             | W    |
| `duplicate_canvas`     | Copies a design using the dashboard’s access and placement rules               | W    |
| `move_canvas`          | Files a canvas in a folder or transfers it to a workspace or personal space    | W    |
| `delete_canvas`        | Deletes a canvas for good; takes its exact name as well as its id              | W    |
| `create_folder`        | Adds a workspace folder, or a subfolder under `parent_id`                      | W    |
| `update_folder`        | Renames a folder                                                               | W    |
| `delete_folder`        | Deletes a folder that holds no canvases or subfolders                          | W    |
| `get_canvas`           | Pages, frame summaries, components, tokens, fonts, guidelines, notes (no HTML) | R    |
| `set_canvas_pages`     | Saves the ordered page list: rename, reorder, delete                           | W    |
| `create_canvas_page`   | Adds an empty page                                                             | W    |
| `list_sections`        | Lists section bounds, styles, nested sections and member frame IDs             | R    |
| `get_section_handoff`  | Reviews a nested flow, its current readiness, frame statuses and version       | R    |
| `set_section_handoff`  | Sets or clears the requesting approver's section sign-off                      | W    |
| `create_section`       | Wraps frames on one page or marks out an area with explicit bounds             | W    |
| `update_section`       | Renames, styles, moves, resizes, fits or aligns a section’s contents           | W    |
| `delete_section`       | Removes only the section, keeping its contents in place                        | W    |
| `set_page_background`  | Sets or clears a page's paper colour                                           | W    |
| `set_canvas_thumbnail` | Picks the frame that previews the canvas                                       | W    |

Only change a section handoff at an approver's explicit request. Read `get_section_handoff` first.
Pass its `expectedVersion` and the same `pageId` and `section_id` to `set_section_handoff`, with
`status` set to `ready_for_dev`, `completed` or null to clear it. Include an optional `note`.
Changed means the reviewed membership or design no longer matches. The frame statuses stay independent.

A section belongs to one page. Use `create_section` with `frame_ids` and an optional `padding` to group a flow.
Membership follows geometry, so moving a frame into or out of the area updates the group automatically.
In `list_sections`, `parent_section_id` is null at the root and `child_section_ids` lists immediate children.
The `section_ids` and `frame_ids` arrays cover all levels below the section. Locked frames stay put on a move.
Wrapping frames with the same direct parent creates a child. Wrapping or fitting grows enclosing sections when
needed. If a fit would change the section hierarchy, try smaller padding.
Pass `fit_to_content: true` to `update_section` to wrap its current contents, or `align` to position them as a group.
Alignment is rejected if it would change a frame’s owner or a nested section’s parent.
Changing the section's width or height leaves its contents at their original size.

### Frames (12)

Frames are HTML documents. A new design is created empty and streamed in a section per call; small changes are
find-and-replace edits. Agents see a component instance as a short `<doop-use>` tag.

| Tool                    | What it does                                                           | Kind |
| ----------------------- | ---------------------------------------------------------------------- | ---- |
| `create_frame`          | Makes a frame, usually empty to stream into                            | W    |
| `append_frame_html`     | Streams a frame a section at a time while viewers watch it build       | W    |
| `get_frame`             | Full frame or HTML snippets by query or offset, with the version       | R    |
| `set_frame_html`        | Replaces the whole document, at the version the agent has read         | W    |
| `edit_frame_html`       | Exact find-and-replace that must match once                            | W    |
| `update_frame`          | Renames, moves, resizes, rotates, locks, or moves it to another page   | W    |
| `set_frame_approval`    | Moves a frame to one of the canvas's statuses, when a person asks      | W    |
| `inspect_frame`         | The rendered page's palette, fonts, element boxes and problems         | R    |
| `get_frame_screenshot`  | JPEG of the current design, from the image cache while it is unchanged | R    |
| `list_frame_versions`   | The frame's design history                                             | R    |
| `restore_frame_version` | Puts an earlier version back                                           | W    |
| `delete_frame`          | Deletes a frame                                                        | W    |

### Design tokens (4)

| Tool               | What it does                                                   | Kind |
| ------------------ | -------------------------------------------------------------- | ---- |
| `get_tokens`       | The canvas's tokens as JSON, CSS, Tailwind or markdown         | R    |
| `create_tokens`    | Adds typed tokens (colours, spacing, type, ...)                | W    |
| `set_tokens`       | Changes, renames or deletes tokens; renames follow into frames | W    |
| `set_token_themes` | Sets the theme list (light, dark, ...)                         | W    |

### Components and libraries (15)

The component system is being re-architected; these are its current tools. A workspace canvas can publish its
components as a library that other canvases of the workspace use.

| Tool                        | What it does                                                     | Kind |
| --------------------------- | ---------------------------------------------------------------- | ---- |
| `list_components`           | The canvas's components with usage and library links             | R    |
| `get_component`             | One component in full: template, CSS, props, revisions           | R    |
| `get_component_preview`     | PNG of a component, or a grid of its prop combinations           | R    |
| `create_component`          | Makes a component from new markup or from an existing element    | W    |
| `create_components`         | Makes several components in one call, later ones nesting earlier | W    |
| `update_component`          | Changes the main; instances follow                               | W    |
| `insert_instance`           | Places an instance in a frame                                    | W    |
| `update_instances`          | Sets props or overrides, resets or detaches instances            | W    |
| `delete_component`          | Deletes a component; instances keep their markup                 | W    |
| `restore_component`         | Brings a deleted component back                                  | W    |
| `restore_component_version` | Rolls the main back to an earlier revision                       | W    |
| `import_component`          | Uses a library component, or copies one from another canvas      | W    |
| `sync_component`            | Pulls waiting library updates                                    | W    |
| `publish_library`           | Publishes or withdraws this canvas's components in the library   | W    |
| `update_library_everywhere` | Pushes library updates to every canvas that uses it              | W    |

### Guidelines and decisions (4)

| Tool              | What it does                                  | Kind |
| ----------------- | --------------------------------------------- | ---- |
| `list_guidelines` | The canvas's style guides                     | R    |
| `get_guidelines`  | One style guide's text                        | R    |
| `set_guidelines`  | Writes or deletes a style guide               | W    |
| `save_decision`   | Records a design decision and why it was made | W    |

### Comments (4)

| Tool               | What it does                          | Kind |
| ------------------ | ------------------------------------- | ---- |
| `get_comments`     | Comment threads with their anchors    | R    |
| `reply_to_comment` | Replies in a thread as the agent      | W    |
| `resolve_comment`  | Resolves a thread                     | W    |
| `get_feedback`     | Retired: always answers an empty list | R    |

### GitHub imports (3)

| Tool               | What it does                                                  | Kind |
| ------------------ | ------------------------------------------------------------- | ---- |
| `take_repo_cards`  | Claims queued import cards and returns their repository trees | W, X |
| `read_repo_files`  | Reads files for a card the agent holds                        | R, X |
| `finish_repo_card` | Delivers a frame or guideline, or reports a failed import     | W    |

### Webhooks (4)

| Tool             | What it does                            | Kind |
| ---------------- | --------------------------------------- | ---- |
| `create_webhook` | Subscribes an endpoint to canvas events | W, X |
| `list_webhooks`  | Lists webhooks on a canvas              | R    |
| `test_webhook`   | Sends a test event to the endpoint      | X    |
| `delete_webhook` | Removes a webhook from the canvas       | W    |

### Images, assets and fonts (7)

Frames carry markup, never files: pictures and fonts come in as URLs Doop serves.

| Tool               | What it does                                            | Kind |
| ------------------ | ------------------------------------------------------- | ---- |
| `search_images`    | Stock photo search                                      | R, X |
| `list_backgrounds` | Curated backgrounds with ready CSS                      | R    |
| `search_icons`     | Icon search                                             | R, X |
| `search_logos`     | A brand's real logo                                     | R, X |
| `generate_image`   | Generates an image and saves it as a canvas asset       | W, X |
| `upload_asset`     | Returns upload links or stores a remote or inline image | W, X |
| `upload_font`      | Adds a font to the library the canvas designs with      | W, X |

### Websites and inspiration (3)

| Tool                 | What it does                                   | Kind |
| -------------------- | ---------------------------------------------- | ---- |
| `import_webpage`     | Captures a live page into an editable frame    | W, X |
| `view_website`       | Screenshot and text of a URL, changing nothing | R, X |
| `search_inspiration` | Exemplar sites with credits                    | R, X |

### Prototypes and export (4)

| Tool                  | What it does                                           | Kind |
| --------------------- | ------------------------------------------------------ | ---- |
| `get_prototype`       | Screen and section links, play URLs and broken targets | R    |
| `set_prototype_start` | Sets a page's first screen and returns the play link   | W    |
| `export_frame`        | PNG, JPG or PDF of frames                              | R    |
| `export_layer`        | One element as a PNG or JPG                            | R    |

### Integrations (7)

Each reads or writes through the person's own connection; a missing connection is an error telling them where
to connect.

| Tool                        | What it does                                      | Kind |
| --------------------------- | ------------------------------------------------- | ---- |
| `list_storybook_components` | What a Storybook offers to import                 | R, X |
| `import_storybook`          | Imports stories as components                     | W, X |
| `sync_storybook`            | Re-syncs imported components from their Storybook | W, X |
| `list_linear_issues`        | Open Linear tickets                               | R, X |
| `get_linear_issue`          | One Linear ticket                                 | R, X |
| `list_posthog_pages`        | Top pages from the person's PostHog               | R, X |
| `get_page_insights`         | Traffic, clicks and scroll depth for one page     | R, X |

## Where to change a tool

[`server/agents/mcp.ts`](../../server/agents/mcp.ts) assembles the MCP server. It installs canvas loading
before registering tools. Each [tool module](../../server/agents/mcp/tools) keeps its descriptions,
schemas and handlers together. Integrations register their own tools through [extensions](../../server/extensions.ts).

The [HTTP handler](../../server/agents/mcp/http.ts) authenticates each request. Each new server gets its own
[context](../../server/agents/mcp/context.ts) for the agent's identity, canvas permissions and preview settings.
The account's rate limits persist across requests.

Tools shared with the built-in Doop Agent use a common Zod schema in [agentToolShapes.ts](../../server/agents/agentToolShapes.ts)
or [componentTools.ts](../../server/agents/componentTools.ts). Some also [share a handler](../../server/agents/sharedToolHandlers.ts).
The [parity tests](../../tests/agentToolParity.test.ts) check the two tool sets and compare parameter types,
bounds and requiredness.
