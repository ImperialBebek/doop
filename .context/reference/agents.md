# Agents: roster, identity, skills and feedback

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## Roster and identity

- Agent teams (`shared/customAgents.ts`, `server/workspaces/customAgents.ts`, `server/workspaces/routes/customAgents.ts`,
  `src/components/CustomAgents.tsx`): the Doop Agent roster each workspace (Workspace → Agents) and
  each person (Settings → Doop Agent, for their personal canvases) has, the way font libraries split.
  The six built-in roles of `shared/agents.ts` can be switched off (Doop excepted: unaddressed work
  goes to it) or edited (color, one-liner, instructions, reviewer flag; Reset undoes the edits and
  leaves on/off alone), stored per scope in `agent_overrides` with null for "as shipped". Custom
  agents are `AgentRole`s with `custom: true`: a fixed handle (its role id and its only @mention
  spelling) and name (its presence identity), editable color, one-liner, instructions (up to 2,000
  characters) and reviewer flag, at most 20 per scope, in `custom_agents`. `scope` is `ws:<id>` or
  `user:<id>` in both tables (migration 0057), mirrored in memory. A table keyed this way (agents, overrides, skills) is dropped in both `deleteWorkspace` and `purgeUserData`; `accountDeletion.test.ts` counts the drops. Instructions a team wrote (a
  custom agent's, a rewritten built-in's: `briefByTeam`) sit in the resident's system prompt inside
  `<role_instructions>`, under the shared rules. Every role lookup takes a `Roster`
  (`actions.canvasRoster` / `rosterFor` on the server, `useRoster` / `useCanvasRoster` in the
  browser): the canvas GET and room `init` carry `team` (every `brief` emptied, so view links never
  read instructions) and a `team` room message updates open canvases, also when a canvas moves
  between a workspace and its owner's personal space (`actions.announceTeam`). Comments, the composer (an
  @mention there picks the card's pipeline), automation steps (the shared parser keeps the
  candidate ids, `narrowStepRoles` picks the canvas's first real one on save, and the step's canvas
  is checked again when it runs) and `get_canvas` (`customAgents`) read it. Work left for an agent
  that is deleted or off goes to Doop. Routes: `/api/agents` and `/api/agents/builtin`
  (`?workspace=`, members only). Tests: `customAgents.test.ts`, `customAgents.server.test.ts`.
- Agent identity (`shared/agentIdentity.ts`): an outside agent is its account and its `agent_name`,
  not the name alone, so two people's "Claude" on a shared canvas are two agents with their own
  presence and tasks. `mcpAgentKey` hashes the two into the opaque `agentKey` on the `Actor`, the
  presence (keyed and `clientId`'d by it) and the task (`tasks.agent_key`, migration 0068);
  `set_status`, auto tasks, `endAgentTasks` on presence expiry and the guidelines nudge match on it
  (`isAgentsTask`), as do the editor's task and face fly-tos (`taskFrameId`, `locatePresence`).
  Not the MCP session: Codex and the `openai-mcp` clients start a session (an `initialize`) every
  few seconds and Claude Code in bursts, so a session key
  would split one agent into many; one person's two agents of one name stay one agent. Resident
  roles carry no key and are their name. Feedback on an outside agent's task waits
  `OWNER_FIRST_MS` (a minute, the presence lifetime) for that agent before any agent may take it,
  and `get_feedback` and delivered feedback say whose work it is about (`whoseWork`). Tests:
  `agentIdentity.test.ts`, `agentIdentity.server.test.ts`, the shared-name cases in `locate.fast.test.ts`.
- Skills (`.context/specs/skills.md`, `shared/skills.ts`, `server/workspaces/skills.ts`, `server/workspaces/routes/skills.ts`,
  `src/components/Skills.tsx`): named instructions a workspace (Workspace → Agents) or a person
  (Settings → Doop Agent, for their personal canvases) writes once, at most 50 per scope, in
  `skills` (migration 0067, `scope` as in `custom_agents`, mirrored in memory). A handle
  (`brand-check`) is fixed once created. `/handle` in a request asks for one: `skillHandlesIn`
  finds a `/handle` that starts the text or follows whitespace or `(` and ends at whitespace or
  punctuation, so paths and URLs are never skills. The resident run scans its cards, comments,
  feedback, each feedback's task and what came before each comment in its thread
  and the instructions a team wrote for the running agent
  (`requestedSkillsPrompt` in `server/agents/resident/prompts.ts`), and `skillsBlock` adds the bodies of the
  first five the canvas's scope has as a cached system block after the guidelines, on both the API
  and harness paths; a handle with no skill changes nothing. Skill text never reaches canvas
  viewers. Route: `/api/skills` (`?workspace=`, members only). Typing `/` in the composer, a
  comment, a reply, an automation's agent step, Home's prompt box or an agent's Instructions opens `useSkillMenu` (`src/components/SkillMenu.tsx`,
  `partialHandleAt`), fed by `GET /api/canvases/:id/skills` (edit role, handle and description
  only, plus `addIn`: where this viewer may add one); Home, before its canvas exists, reads
  `/api/skills` for the scope it will make the canvas in. The composer also has a Skills button that
  writes the `/`, and its menu ends with "New skill", the skills card's form via `?skill=new`. Tests: `skills.fast.test.ts`, `skills.server.test.ts`, `residentSkills.test.ts`,
  `skillMenu.test.tsx`, `skillsCard.test.tsx`, `agentInstructionsSkills.test.tsx`.
- Chat in the Agents tab (`src/components/AgentChat.tsx`, `src/lib/agentChat.ts`): under Recent
  tasks, each composer prompt (a board card without a `kind`) and any feedback left on it is a
  turn, oldest first, with the agent's answer under it: waiting, working, the run's closing words,
  or the failure reason. The answer renders as light markdown (`src/lib/markdown.ts`, `Markdown.tsx`: paragraphs,
  headings, lists, fenced code, bold, italic, inline code, http(s) and mailto: links; bare URLs stay text), built as React elements, never HTML. A finished resident run keeps those words on the cards and feedback it
  handled (`actions.recordWorkReply`, `reply` on `tasks` and `feedback`, migration 0056; a later
  pipeline stage replaces an earlier one's), so the answer survives a reload. The run's model label
  (`AgentModel.label`, what actually ran, not the composer's pick) is kept beside it (`ran_on`,
  migration 0078) and shows on hover or focus of the agent's name, which wears a dotted underline when
  it has one. The line between
  Recent tasks and the chat drags, ↑/↓ on focus, double-click resets (`src/lib/agentsSplit.ts`,
  per browser under `doop:agents-split`). Recent tasks scrolls itself, its Show all / Show less
  toggle pinned to its bottom edge in every state, and collapsing scrolls it back to the top.
  Sending the same prompt again on the same canvas retries the sender's failed or stopped card
  at its current stage, just like Retry. An identical queued or running card stays put, with the
  draft retained and no extra allowance spent. After completion a new send starts a fresh card.
  The ordered agent pipeline, reference frames, targets and runner must also match. Each web
  Send or Retry carries a request id. Overlapping copies of the same request share one allowance
  check and result. The server remembers the last 10,000 submissions in memory
  so a repeated HTTP request cannot restart work while its id is remembered. A submission is an operation of its
  own (`server/canvas/routes/cards.ts`): one that was not stored costs nothing (a charge goes back with the operation it was
  made in, `consumeResidentTask`) and is not remembered, so the same request can come again.
  Tests: `agentChat.test.ts`, `recentTasks.browser.test.ts`, `cardPrompt.test.ts`, `cardSubmission.server.test.ts`.

## Work and tools

- `server/agents/resident.ts` schedules resident runs and drives the model loop. Under `server/agents/resident/`,
  `prompts.ts` builds the instructions, `runState.ts` tracks work and `comments.ts` handles thread replies.
  Tool calls enter through `execTool.ts`, which uses `toolSchemas.ts` to validate inputs and `toolAccess.ts`
  to check access before dispatching to `toolHandlers.ts`. Screenshot results are built in `images.ts`.

- In Memory → Decisions, editors can turn off automatic saving for the whole canvas
  (`canvases.decision_capture_enabled`, on by default). This stops new entries from completed feedback,
  resolved agent comments and `save_decision` on both agent surfaces. Existing decisions and rules stay in
  place. Editors can delete individual decisions, which also dismisses pending suggestions that use them.
  The original comments, feedback and accepted rules stay intact.

- Tasks in memory (`server/canvas/actions/taskLog.ts`, `tasks` and `feedback` in `server/db/persist.ts`): a canvas's agent tasks
  (status rows and board cards) and the feedback on them are in memory only while it is open. Boot reads none.
  Callers of `server/canvas/actions.ts` reach them through async exports that read them first when they are not in
  memory: `actions.tasks(canvasId)`, `actions.feedback(canvasId)`, `actions.task(canvasId, id)`, and every change
  (`setAgentStatus`, `addQueuedCard`, `failCard`, `takeFeedbackFor`, …), so a caller can never see an empty board
  because nothing loaded it; each opens the canvas first when it is not in memory (`store.open`, so a job or timer
  that names a canvas left idle works too). The synchronous readers (`…Now`) stay inside `server/canvas/actions/`. A read takes a canvas's
  newest 100 tasks, every card still on its board however old, and its newest 100 feedback. A canvas's opening
  starts it too (`store.loadContent`, through `store.keepPerCanvas(actions.logsKeeper)` wired in `server/bootstrap.ts`; a
  frame render, `renderableFrame`, does not), so a room join, an MCP or agent API call and a canvas route find them in
  memory. A canvas's Memory decisions and proposals (`decisions`, `memory_proposals`) are kept the same way, by the
  same keeper in `server/canvas/actions/logs.ts` with its newest 100 of each read when it opens (`persist.readMemoryLogs`), none at boot, and let go with
  its tasks (`evictMemoryLogs`); `getDecisions` / `getProposals` read memory, on a
  canvas that is open (the distiller holds its canvas through its model calls). From
  then on a `set_status`, a card or a reply changes memory, and its row is stored as its operation commits. One made
  by a job or a timer is an operation of its own that nobody waits for (`onTasks`, through `unattended`).
  What memory gained before a read came back is kept, the same objects. `evictTasks` drops them once the canvas has
  no page in memory, nothing holds or uses it, nobody asked for `CANVAS_IDLE_MS`, and no commit on the canvas is on
  its way (`/healthz/store` counts the canvases with tasks in memory, `tasks`). What reads across canvases asks the
  table instead: a task or feedback's canvas by id
  (`persist.taskCanvasId`, `feedbackCanvasId`), Home's agents and open tasks for canvases not open (`agentWorkOf`,
  through `tasks_canvas_idx (canvas_id, started_at)` and `tasks_open_idx`, unfinished tasks only), Live Activities
  (`canvasesWithOpenTasks`, and `tasksOf`, which reads a closed canvas's without keeping them), the cards a boot
  restarts and the canvases `wake` sweeps (`canvasesWithWaitingCards`, `canvasesWithWaitingFeedback`). Before any of
  that, boot settles what the last process left half done in the table (`persist.settleInterruptedWork`): an open
  status row closes, a job it ran fails, a claimed card pauses as failed, and feedback an agent had taken fails, all
  retryable. Tests seed a canvas's tasks, decisions and proposals with `hydrateLogs`. Tests:
  `tasksOnDemand.server.test.ts`, `canvasOnDemandAgents.server.test.ts` (decisions read again as a dropped canvas opens),
  `workReplyPersist.test.ts`, `liveActivityDelivery.test.ts`, `approvalAutomations.test.ts` (a read after the tasks
  were let go).
- Outside agents lose their live status after a minute of silence. A frame edit by the same account and
  agent name on that canvas within ten minutes of last activity reopens the same task and restores its
  status. Only a timeout qualifies, while the task stays in memory. Reads leave it closed and an explicit
  clear cancels the return. Posting an inferred task's wording makes that task explicit.
  Frame actions call `recordFrameWork` in `server/canvas/actions/tasks.ts` once per write. It handles presence
  and task resumption before inferring a task for design work. Tests: `sharedToolHandlers.test.ts`,
  `taskFrames.test.ts`.
- GitHub import runners (`server/integrations/routes/github.ts` import route, `server/integrations/githubRecon.ts`, `shared/agentLaunch.ts`,
  `src/components/RepoAgentGuide.tsx`): the route answers who builds the cards (`runner`): the Doop Agent on a
  model account; the Claude Plan, whose desktop session gets the cards with `read_repo_files` / `finish_repo_card`
  harness tools (`runRepoCardsOnHarness`; it waits while the desktop is offline); or, with no Doop Agent but an MCP
  agent of their own, cards marked `payload.outside` that no resident claims and only that person's agent takes with MCP
  `take_repo_cards`, `read_repo_files`, `finish_repo_card` (a REPO IMPORT notice tells it; a delivery runs the
  inline-data rule of every agent write, and a card lands once however often it is delivered; the repo tree is kept
  five minutes per connection, `fetchTreePaths`). With neither, the import
  window asks who should build it and re-imports once an agent connects. The window opens the person's agent with
  the prompt filled in (`agentLaunch`: Claude Code `claude-cli://`, Claude Desktop `claude://`, claude.ai and
  ChatGPT `?q=`, Cursor `cursor.com/link/prompt`; Codex a terminal command) and shows the cards' progress. Connecting
  a plan and importing again hands waiting cards to the Doop Agent. Repo runs narrate presence only
  (`narrateAgent`), so a failed card never leaves a finished-looking task; a card the person queued that fails while
  the canvas is open is a toast (`CardFailureNotices`), and repo cards nobody took yet show as waiting in Recent tasks. In a browser, Settings shows a Plan that is
  on as connected, with the desktop's online state from `/api/agent-runners`. A repo is connected by its GitHub link
  (`parseRepoRef` in `shared/githubRepo.ts`: browser links, clone URLs or `owner/repo`; a `/tree/` or `/blob/` link's
  branch is the longest prefix of its path the repo has), connecting a repo the canvas already has on that branch
  gives that connection the new credential, and connecting goes straight on to the screen picker. Tests:
  `repoCards.test.ts`, `agentLaunch.fast.test.ts`, `githubRepo.fast.test.ts`, the connect-by-link cases in `github.server.test.ts`.
- Checked work (`server/agents/changeChecks.ts`, its header has the rules): a resident run on a card must have
  looked at what it changed before it finishes. For a single standalone prompt asking only for an answer,
  review or pause, a non-reviewer can call `finish_without_changes` with its reply after reads, status updates or
  reports to Doop. An attempted edit rules this out, even if it failed. Typing “stop” queues a
  prompt like any other. The Stop button stops the actual card. Tests: `residentChecks.test.ts`, `stopCard.test.ts`.
- Shared tool shapes (`server/agents/agentToolShapes.ts`): every tool both MCP agents and the resident call takes its
  parameters from one zod shape, there or beside its handler (`COMPONENT_TOOLS`). `server/agents/mcp/tools/` registers it with
  its call context (`canvas_id`, `agent_name`); the resident keeps each one in `SHARED_PARAMETERS` (`server/agents/resident/toolSchemas.ts`, typed so a
  shared tool cannot be left out) and sends it as JSON Schema (`jsonSchemaOf`: zod's `z.toJSONSchema`, draft 7, input side, which is how the MCP SDK converts a zod 4 shape), with
  its own wording for a parameter its run reads differently (a page from its page
  list, the comment named in its request), `required` for what a run must pass, `omit` for a file on the agent's
  own machine and `extend` for run state (`awaiting_answer`, `as_reference`). Tool descriptions stay with each
  surface. A resident call is checked against that same zod before its handler runs, as an MCP call is
  (`checkedInput`): a wrong type, a missing parameter or a value past its bound is refused with what is wrong, and
  the handler gets the checked input (text trimmed, defaults filled in). A refused call is not a Glassray tool failure, as over MCP, where the SDK refuses it before the wrapped handler runs. Unlike MCP, null for an optional parameter
  counts as not given, a tool's old parameter names are read as the new ones (`OLD_SPELLINGS`: `find`/`replace`,
  `page_id`), and parameters it does not list are kept. The resident-only tools with a hand-written schema are not
  checked. The simple shared tools also share their handler (`server/agents/sharedToolHandlers.ts`): the canvas and its pages
  (`get_canvas`, whose answer `server/agents/canvasOverview.ts` builds for both and whose notes name each surface's own tools;
  `update_canvas`, `create_canvas_page`, `set_canvas_pages`), the prototype (`get_prototype`, `set_prototype_start`),
  `set_canvas_thumbnail`, tokens (`get_tokens`, `create_tokens`, `set_tokens`, `set_token_themes`), `set_guidelines`,
  `save_decision`, `resolve_comment` and `set_status`. The handler does the work and gives the answer, the same on both
  surfaces. Around it MCP checks the account's access to the canvas (the handler's `access`: view, comment or edit),
  marks the agent present and adds the feedback waiting for it; the Doop Agent counts what the call delivered
  (`arranged`, `tokenWrites`). Every other shared tool keeps a handler on each surface. For some the work differs: `reply_to_comment`
  (MCP meters an @mention of the Doop Agent; a run hands the thread back), `set_frame_approval` (the connected
  account over MCP; the person who asked in a run, never an automation),
  `report_issue`/`share_feedback` (no canvas needed over MCP), the frame versions (`list_frame_versions`,
  `restore_frame_version`: MCP names a frame and checks its canvas; a run reaches its own canvas's frames, and a
  restore is a frame change it must look at; both list through `listedFrameVersions`) and the PostHog tools (an
  extension over MCP). The
  frame-writing, image, search, font and website tools carry streaming, rendering or run state of their own, and have
  not been moved. Tests: `agentToolParity.test.ts` (names, then each parameter's type, bounds and
  requiredness, with the exceptions listed), `residentPageTools.chrome.test.ts` (the check), `sharedToolHandlers.test.ts`
  (both surfaces answer alike), `residentFrameVersions.test.ts` and `actorHost.test.ts` (a run's restore, on an actor
  canvas too), `zodWording.fast.test.ts`. zod is 4.x, one copy shared with the MCP SDK (`zod ^3.25 || ^4`),
  so `registerTool` takes these shapes as they are. What a refused resident call and a REST 400
  (`server/http/validated.ts`) say is still zod 3's wording (`plainWording` in `server/http/zodWording.ts`, passed to that one
  parse, never `z.config`: the SDK and better-auth may share the copy), and a wrong type is said once, without the
  bounds zod 4 also checks. An MCP call is checked by the SDK and answers in zod 4's own words. A free-keyed object
  is `keyed` (`shared/schemaFields.ts`), whose JSON Schema leaves out zod 4's `propertyNames`; objects no longer
  carry `additionalProperties: false` (unknown parameters were always dropped, never refused).
- The Doop Agent's `create_frame` and `set_frame_html` take a complete document of 80 to 12,000 characters after
  trimming (`server/agents/resident/frameHtml.ts`). For a larger new design it first creates a small, visible version.
  With the returned ID or an existing frame's ID, `begin_frame_rewrite` starts a draft, `append_frame_rewrite`
  adds up to 12,000 characters per call (100,000 total), and only `commit_frame_rewrite` replaces the live design.
  External MCP agents can stream with `append_frame_html`. Tests: `agentToolParity.test.ts`, `residentPageTools.chrome.test.ts`.
- A rewrite lands only on the design the agent has read (`server/canvas/frames/frameRewrite.ts`). A call that replaces a frame's whole
  design (`set_frame_html`, the first chunk of `append_frame_html`, the resident's `set_frame_html` and
  `commit_frame_rewrite`) takes the `version` that came with that design (from `get_frame` or `get_frame_html`,
  `inspect_frame`, or the answer to `create_frame`, to an earlier rewrite or to the last chunk of a stream). Where the
  frame's HTML has changed since, nothing is written: the refusal names who changed it, quotes the change if it is short
  (`server/canvas/frames/changedMarkup.ts`) and gives the version to send the HTML again with. That goes for the agent's own
  `edit_frame_html` too, since two sessions under one name look the same from here; only a stream the agent has open may
  be started over at the version it began with. Nothing is merged, and no element of the new document is matched with one
  of the old: an element keeps its `data-doop-id`, and with it its comments and links, where the agent sends that id back.
  Without a version an agent may only write over its own work: a frame it made or has replaced whole and nobody else has
  changed since, or an empty one.
  `server/canvas/frames/contentVersion.ts` keeps beside each frame in memory which version brought its HTML, and who alone has
  changed it since when. A move, a rename or a sign-off advances `updatedAt` too and refuses nothing. A change that is
  undone ([canvas-writes.md](canvas-writes.md), Commits) takes that note back with it: what was read before it is still
  read, a design that is gone again is not what the frame holds, and no version is given twice.
  The host checks again as it writes (`ifUpdatedAt`), a stream with its first chunk, before the frame is cleared.
  While somebody types in a text of the frame, a rewrite is refused until they are done; `edit_frame_html` is not. The
  editor says so with the room's `typing` message, which counts for 60 s (`typistIn` in `server/realtime/rooms.ts`). The
  write boundary asks as the write starts and, since opening a text changes nothing in the frame, once more as it lands
  (`server/canvas/frames/frameInUse.ts`); for a canvas actor it asks as the write is sent.
  The agent API refuses a `PUT` then as well (503) and otherwise goes by `If-Match` alone. Tests:
  `frameRewrite.test.ts`, `actorStreamCommands.test.ts`, the redesign case in `overlappingEdits.browser.test.ts`.
- Other canvases (`server/agents/resident/toolAccess.ts`, `READS_ELSEWHERE`): a Doop Agent run writes only to its own canvas, but
  its reads can look at another one. `get_canvas` and `get_tokens` take an optional `canvas_id`
  (MCP names its canvas on every call; a run names one only to read elsewhere), and `screenshot_frame`,
  `inspect_frame` and `get_frame_html` take a frame on another canvas. The run reads with the access of the person
  who asked, else of the account it is billed to (an automation), like library reads: a canvas that account
  cannot view (`canReadCanvas`, the canvas's sharing and workspace rules) is refused, and a frame on one answers as
  a missing frame does. The other canvas is loaded and held for the one call that reads it (`withCanvasHeld`, as
  MCP's `withArgsCanvases`); a write handed a `canvas_id` ignores it. Tests: `residentCanvasReads.test.ts`.
- Pages over MCP (`server/agents/mcp/tools/`): `get_canvas` lists `pages` (id, name, `startFrameId`) and
  every frame's `pageId`, and narrows to one page with `page_id`. On both agent surfaces, `query` filters
  frame names by case-insensitive substring. The default `full` view includes the design system. For large canvases,
  `view: "pages"` returns page IDs, names and matching frame counts (including zero), and `view: "layout"` returns
  pages and a flat list of matching frame IDs, names, page IDs, positions, sizes and any rotation. Both compact views
  skip the MCP preview card. `create_canvas_page` adds an
  empty page at the end (`actions.createCanvasPage`, a server-minted id, `MAX_PAGES` enforced)
  and returns it for `create_frame`'s `pageId`; `set_canvas_pages` stays the whole-list call for
  rename, reorder and delete; `update_frame` moves a frame between pages (it keeps its x/y; an
  unknown `pageId` is refused with the canvas's page list). `update_canvas` renames the canvas itself
  (`actions.renameCanvas`, the app's own rename; a name it already has changes nothing), its name
  capped at `MAX_CANVAS_NAME` as page names are at `MAX_PAGE_NAME`. The guide's "Frames and HTML"
  section says when a page beats a frame. The resident agent has the same three tools under the same names, and its `create_frame` takes
  `pageId` too (a run's comment pin places the frame only when it lands on the pin's page); both surfaces run
  `server/canvas/pageTools.ts`, the resident discovers frames by name or page through paginated `list_frames` and reads page details with `get_canvas`. A
  run whose only work was arranging counts as delivered (`arrangeWrites`). Tests: the page and
  `update_canvas` cases in `mcp-tools.test.ts`, `residentPageTools.chrome.test.ts`.
- Fitting a frame to its content (`server/agents/frameFit.ts`, `measureContent` in
  `server/render/screenshot.ts`): `fit_to_content` (`FIT_AXES`: `"height"`, `"width"`, `"both"`) on
  `update_frame`, `create_frame` and `set_frame_html`, for MCP agents and the resident alike
  (`updateFrameMetaWithFit`, `fitWrittenFrame`, `readFitAxes`, the shared wording in `FIT_ON`),
  sizes the frame to its content as the server's Chromium lays it out, so agents stop guessing
  sizes between screenshots `"width"` hugs, as a Figma frame does: the root at
  `width: fit-content` for one measure, never wider than the frame, checked against document scroll overflow with the authored CSS at each proposed width (up to six attempts), in case a media query lays it out wider
  (`hugWidth`), at the frame's height with nothing released (switched off before the viewport changes, so resize handlers see the canvas's layout), held at the left in a right-to-left page; it suits component mains and cards, not screens, where a centred max-width layout
  would lose its gutters. `"both"` hugs, then fits the height at that width, and hugs again at that height until the two agree (three passes, then refused). Only the measured
  sides are written; a height fit is made at the call's new `width` and a width fit at its new `height`, and the page loads at that size. Each measure waits two animation frames (the frame's own resize,
  ResizeObserver and matchMedia handlers run first), awaits fonts and finishes animations, lets the
  root and body go of their height when it follows the viewport (judged before the first height measure at each width, by reading both at two viewport heights, so a width media query that fixes the height is seen: a height fixed by any rule, in px, rem or calc, stays, as does a `min-height`: one in px is the design's floor, one in vh
  is found by the 1px probe), then reports `flow` (the root's own box), `painted` (the lowest thing
  painted, and `right` the rightmost: positioned descendants, absolute `::before` / `::after` and text running past its
  element too, each cut on the axis a box clips (`overflow-y:clip` alone cuts only the bottom), leaving out fixed elements and invisible ones at `visibility:hidden` or `opacity:0`), `spills` (boxes in flow running out of their parent's content box) and `shell` (judged as loaded: the page fills its viewport
  and no more while a part at least half its height scrolls inside, an app shell on a div, the body or `html,body{height:100%}`,
  which keeps its height). `settleHeight` iterates a design sized in vh, plain or inside `clamp()`,
  `max()` or `min-height`, each measure feeding the next and sped up along the line through the
  last two, at most 9 measures on one page, uncapped so growth past the cap shows. A height holds
  when the content fits it with a px to spare at most (where the content grows with it, a px lower is tried and taken when it fits exactly, for a measure that rounded up); the growth there is then measured over a
  wide span below (a few px would read rounding as slope), and a design that keeps outgrowing the
  frame (a 100vh hero with more below) or grows by more than 0.6 of it (`STEEPEST_FIT`) is
  refused. Content filling the frame exactly is measured at a 1px viewport: a `min-height:100vh`
  wrapper still flows to its content there and shrinks to it (searched from there when vh parts inside still grow), a `height:100vh` one collapses to
  its overflow and keeps its height, as does one whose padding or border outlasts the tiny viewport: at that floor its content spills out of its box, which a wrapper that grows never does. The intrinsic estimate is checked against native scroll overflow with authored dimensions
  restored. If percentage children or positioned content need more height, the search brackets
  a passing height and refines it within `MAX_EXPORT_SIDE`. A fresh render at the final size
  verifies every requested axis together, including layouts set by scripts at startup. Overflow
  beyond the allowed size or after the fresh load refuses the fit. The patch is
  checked (`checkFrameMeta`) before the browser is asked; a fit is refused with the side it measures
  (`height` for a height fit, `width` for a width fit), while an
  agent streams into the frame, and when the design changed during the measurement, and a refused
  fit applies none of the call. After `create_frame` / `set_frame_html` the write is committed
  through the canvas write entry before the browser wait, the fitted size is a `frame-meta` write
  of its own (`runCanvasWrite`), and a failed fit leaves it standing with a note. A
  broadcast that does not change a frame's design (rename, resize, restack, sign-off) sends viewers
  what they have (`frameForViewers`): the revealed part mid-playback, the healed stream mid-stream.
  Server renders (`loadFrameInto`) add `<!doctype html>` to a design without one, since the editor
  morphs every design into a standards-mode document (`FRAME_BOOTSTRAP`), and put the asset
  `<base>` in the document's `<head>`, never ahead of its doctype or inside a `<header>`; every
  render sizes its viewport through `frameViewport` / `designPx`. Tests: `frameFit.chrome.test.ts`, the
  fit cases in `residentPageTools.chrome.test.ts` (`tests/measureGate.ts` holds a measure so a test can
  change the frame mid-fit without a timer).
- Design inspiration (`server/agents/inspiration.ts`, `search_inspiration` in MCP and the resident agent):
  One Page Love's API (`ONEPAGELOVE_API_KEY`; unset, the tool tells agents to brief without an
  exemplar). `/v1/search` resolves the query to taxonomy filters, `/v1/inspirations?status=live`
  returns the sites with style, color, fonts and sections, dropping the broadest filter until
  something matches; six-hour in-memory cache for the free plan's 1,000 requests a day. Every
  result credits One Page Love and the authors with the entry's link (their terms). Tests:
  `inspiration.test.ts`.
- Editor extension (`vscode-extension/`, `server/accounts/routes/editorConnect.ts`, `shared/editorConnect.ts`,
  `src/pages/EditorConnect.tsx`): Doop in VS Code and its forks, online only. The activity bar lists the account's
  canvases (MCP `list_canvases` with the extension's agent key), a canvas opens as a webview tab holding the live app
  in an iframe, the editor's own agent mode gets `/mcp` through `registerMcpServerDefinitionProvider`, and "Connect
  Coding Agents…" writes the `doop` entry into Claude Code (its CLI, else `~/.claude.json`), Codex (only its own
  table, every header spelling found, `vscode-extension/src/toml.ts`), Cursor, Gemini CLI and Windsurf configs.
  Sign-in: `/editor/connect` (signed in, confirm) answers a two-minute code over the editor's deep link
  (`<scheme>://doop.doop/auth`, only known editor schemes and this extension's authority), and `POST
  /editor/exchange` trades it once for an agent key named after the editor, minted then, so an unfinished sign-in
  leaves no key. `/editor/whoami` checks a pasted key; `/editor/sign-out` deletes the key. The canvas view signs in
  with `POST /editor/embed-ticket` (Bearer key, one minute, single use) and `GET /editor/embed`, which only for an
  iframe (`Sec-Fetch-Dest`) sets the session cookie as `SameSite=None; Secure; Partitioned`, since a webview's iframe
  is third party and the usual Lax cookie is never sent. Every view of one key shares one session, marked by its
  `userAgent` (`agentKeys.embedSessionAgent`), which `deleteAgentKey` deletes with the key. The cookie is Secure, so a
  self-hosted server on plain http (not localhost) cannot sign the view in; the tab says so. Codes and tickets are in
  memory (one process). Built by `scripts/build-vscode-extension.mjs` (`--vsix` packs it), published on a `vscode-v*`
  tag by `.github/workflows/vscode-extension.yml`. Tests: `editorConnect.test.ts`, `editorConnect.server.test.ts`,
  `vscodeToml.fast.test.ts`.

- Agent API (`server/agents/routes/agentApi.ts`, mounted at `/api/v1` ahead of the session gate): frames as files over
  HTTP for a process holding an agent key, which is the only credential it takes (a browser session gets 401).
  `GET /frames/:id/html` answers the frame as agents edit it (`?form=rendered`: composed, as it renders),
  `PUT /frames/:id/html` replaces it from the raw body and `POST /canvases/:id/frames?name=&width=&height=&page=`
  creates one. Writes go through `runCanvasWrite` with the MCP surface's inline-data rule, one operation
  per request (`withArgsCanvases`), under the roles the MCP tools use, and a read waits for queued component changes as `get_frame` does. A frame's `updatedAt` is its version:
  the `ETag`, and `If-Match` becomes the write's `ifUpdatedAt`, checked in the same step as the write.
  An answer to a write is sent after its operation has committed. A write answers the frame, `html_changed` (the canvas stored the markup differently), `warnings` (what
  could not be done with components), `notes` (reuse advice) and the human `feedback` it claimed. Errors are
  `{ error: { code, message } }`: 401 `unauthorized`, 403 `forbidden`, 404 `not_found`, 409 `conflict` (with the
  frame as it is now), 422 `refused` (inline data), 400 `invalid` (a body that is not HTML, a bad `If-Match`),
  413 `too_large`, 503 `busy` with `Retry-After` (not saved, the canvas is busy, or somebody is typing in the frame;
  nothing was changed). The agent is its account plus the `Doop-Agent` header, the identity an MCP agent of that name
  has. Tested in `tests/agentApi.server.test.ts`.
- Doop CLI (`cli/doop.ts`, `cli/doop/`, built to `public/cli/doop.mjs` by `bun run build:cli` and served at
  `/cli/doop.mjs`; the same bundle is the npm package `@doop-design/cli`, packed into `cli/dist` by
  `bun run pack:cli` with its own version in `cli/package.json`, released as in
  [RELEASE.md](../RELEASE.md#doop-cli-npm)): Doop from a shell, for coding agents and scripts. Frame HTML goes over the agent API;
  everything else is plain `tools/call` requests to `/mcp` (no session, no SDK), so it has the MCP tools'
  permissions, transactions and human feedback. One dependency-free file, with an agent key for both.
  - Arguments: one id in 64 starts with `-` and one in 4096 with `--` (ids are nanoids), so an argument is an
    option only when it is spelled like one (`--` and a lowercase name, or a single letter such as `-o`), and an
    option's value is the next argument unless that is spelled like a long option: `doop link -Ab3…`,
    `doop expand --Ab3…` and `--canvas -Ab3…` work as written. The short options are `-h`, `-v` and `-o`, each
    on its own.
  - Browser sign-in (`shared/cliConnect.ts`, `server/accounts/routes/cliConnect.ts`, `src/pages/CliConnect.tsx`,
    `cli/doop/login.ts`): `doop login` with no key listens on a loopback port and opens `/cli/connect` with a
    random `state`, the port, the machine's name and the hash of a secret verifier. The page, signed in, asks
    the person to confirm; `POST /api/cli/connect` answers a two-minute, single-use code as the loopback
    address to go to (`http://127.0.0.1:<port>/callback`, nothing else) or, with `--no-browser`, as the code
    itself to paste. `POST /cli/exchange` trades the code and the verifier for an agent key named `doop CLI on
    <machine>`, minted then (`answerWithKey` in `server/accounts/routes/editorConnect.ts`, shared with the editor flow); a wrong
    verifier spends the code. The flow is the editor extension's with a
    verifier in place of a deep-link allow-list. The CLI trades the code before it
    answers the browser, so the tab says it worked only when it did. With `CI` set it refuses at once, and where
    it gets no loopback port it falls back to pasting. Signing in again replaces a minted key and deletes the
    old one; `doop logout` deletes a key a
    browser sign-in minted (`POST /cli/sign-out`, where a key can only delete itself) and only forgets one the
    person brought. `BROWSER=none` keeps the CLI from opening a browser.
    `doop login --device` is RFC 8628's device grant, for a machine the person is not at (SSH, a container):
    `POST /cli/device/code` answers a secret device code and an eight-letter user code (consonants, `ABCD-EFGH`,
    ten minutes), the CLI prints the code and `/cli/device` (`src/pages/CliDevice.tsx`) and polls
    `POST /cli/device/token` every five seconds (`authorization_pending`, `slow_down`, `access_denied`,
    `expired_token`); the page, signed in, takes the typed code (never one from its link), names the machine
    (`/api/cli/device/check`) and approves or cancels it (`/approve`, `/deny`), and the next poll is answered once
    with an agent key minted then, as above. Ten codes that match nothing in ten minutes refuse that person and
    that address (429), one address starts at most ten sign-ins in ten minutes, and past 1,000 waiting a new
    one is refused (503) rather than pushing a waiting one out. The address is the client's as Better Auth's
    own limits read it (`clientAddress` in `server/accounts/auth.ts`: `AUTH_IP_HEADERS`, `AUTH_TRUSTED_PROXIES`),
    never `req.ip`, which behind a proxy is the edge's, shared by everyone; with none resolved only the
    per-person and 1,000 caps apply. The CLI keeps polling through network errors, stalls (20s a poll, never
    past the code's expiry) and 5xx answers, and refuses `--device` with a key or `--no-browser`. `/cli/device` resumes after a
    sign-up like the other connect pages (`interruptedTarget`). Codes are in memory like the others. better-auth's device-authorization plugin is not used: its
    token endpoint answers a session token for the whole account, which the CLI must never hold. Tests:
    `cliConnect.fast.test.ts`, `cliConnect.server.test.ts`, and the whole flow in `doopCli.server.test.ts`.
  - Sign-in: `doop login --key`, kept per server in `~/.config/doop/credentials.json` (0600), or `DOOP_API_KEY`.
    A saved key goes to the server it was saved for. A key from the environment or `--key` goes only to a
    server its holder named (`--server`, `DOOP_SERVER`, else doop.design), never to one that only a
    `.doop/config.json` or a `doop link` URL names (exit 4): a cloned repository must not collect it.
    A linked directory uses its config's server, whichever one was signed in to last, and `doop login` signs in
    to a server its holder named (never the linked one unasked) and checks the key it was given. `agent_name` is
    `--agent`, `DOOP_AGENT_NAME`, else the harness it runs under (Claude, Cursor, Gemini, Codex), else "Doop CLI".
  - `doop link <id, name or URL>` writes `.doop/config.json` (canvas, server, the directory frames are
    pulled to; meant to be committed; a `dir` or a tracked path that leaves the project is refused) and `.doop/.gitignore` for `state.json`,
    `shots/` and `expanded/`.
  - Frames are files: `pull` writes a frame's HTML to `<dir>/<slug>.html`, `push` sends a changed file and
    creates a frame from an untracked one. `.doop/state.json` holds, per file, the frame id, the sha256 of
    the HTML both sides last agreed on and the frame's version. A push carries that version, so the server
    refuses a stale file as it writes (exit 3) unless `--force`; a frame that moved on without its HTML
    changing (renamed, approved) is retried at its new version, and an element id stamped for a comment
    counts as a change, so an older file cannot strip it. A pull over a file that changed locally too is the
    same conflict. A tracked frame deleted on the canvas is reported as gone and its file kept. After a push
    the file is rewritten when the canvas stored the markup differently, and `warnings` print first.
  - Components are files too, in `<dir>/components/`: `<slug>.html` (the template), `.css` (its rules) and
    `.json` (name, description, props), from `get_component`. A push sends only the parts that changed
    through `update_component` with the pulled revision as `expected_rev`, so the server refuses a stale one
    in the same write (exit 3). A name or description change does not move the revision, so a push that
    changes the `.json` also sends the name and description it pulled (`expected_name`, `expected_description`)
    and the server refuses the write in the same way when either has moved since. New files go through
    `create_component`. Components are pulled and pushed before frames. A pull over a component whose `.html`
    is missing keeps an edit to its `.css` or `.json`: it puts the template back when the canvas has not
    changed since, and is otherwise a conflict until `--force`, whose hint says to restore the `.html` before
    pushing. A component's main
    frame is not pulled as a frame, and a component that follows a
    workspace library is listed but not pulled. `screenshot` on a component file is `get_component_preview`.
  - `doop expand` (and `pull --expand`) writes a frame as it renders (`get_frame` with `expand_components`)
    to `.doop/expanded/`, marked as generated; `push` refuses any path under `.doop/`.
  - `screenshot`, `export` and `call` write images and PDFs to disk and print the path (`.doop/shots/` for
    screenshots, named `.jpg` or `.png` after what the server sent: a frame is a JPEG, a component preview a PNG); `inspect` prints `problems` only, the full report under `--json`.
  - `doop wait` polls `get_comments` and then `get_feedback` (which claims the requests, so nothing may fail
    after it) every 5s and exits when a person leaves something, or with exit 6 after `--timeout` (30m unless
    set, 0 for none). New comments are those after the mark in `.doop/comments-seen.json`, the newest one a
    wait has seen on that canvas, so one left between two waits is reported by the second, and a directory
    linked to another canvas starts again. The mark has its own file so that a wait, which runs for minutes
    beside `push`, never writes `state.json` and cannot undo what a push tracked; `.doop` files are written
    through a temporary file and renamed.
  - `tokens pull` writes `get_tokens` in any of its formats; `tokens push` sends only what differs from the
    canvas (`create_tokens`, then `set_tokens`), deleting only with `--prune`. `asset upload` fills the
    one-time upload ticket for a local file.
  - `pull` and `push` refuse `--canvas` for another canvas than the linked one, and what the server said
    beside an earlier step (warnings, claimed feedback) is printed even when a later step fails.
  - `doop call <tool> key=text… key:=json… key@=file…` runs any MCP tool with `canvas_id` and `agent_name` filled in, `doop tools`
    lists them, and `doop guide` prints the CLI's own primer (`cli/doop/primer.ts`) ahead of the agent guide.
    `doop init` writes a marked block into `AGENTS.md` and, in a repository set up for Claude or with
    `--skill`, `.claude/skills/doop/SKILL.md`.
  - `doop import jsx` converts static JSX without running it. `doop import paper` reads artboards and tokens
    through Paper MCP. Select artboards by name, `--id` or `--all`. An id skips the artboard list. Each
    `get_jsx` requests inline styles. Width and height each come from the markup, then the remembered
    artboard, then `--width` or `--height` for a missing dimension. Use `-o <dir>` for HTML files instead of
    canvas frames. See `cli/doop/importDesign.ts`, `shared/jsxToHtml.ts` and `tests/paperImport.server.test.ts`.
  - Output is text, or one JSON document (`ok`, `data`, `notes`, `feedback`) with `--json`. Exit codes: 1
    failed, 2 usage, 3 conflict, 4 not signed in, 5 not found, 6 wait timed out. Tested in
    `tests/doopCli.server.test.ts` against a real server.

## Feedback and signals

- Agent feedback (`server/agents/agentFeedback.ts`, `shared/agentFeedback.ts`): agents talk to the Doop
  team through two MCP tools, which the resident agent has under the same names. `report_issue`
  (kind `issue`: `bug`, `tool_error`, `confusing`, `missing_capability`, `other`) is for where Doop
  got in their way; `share_feedback` (kind `feedback`: `idea`, `improvement`, `praise`, `other`) is
  for what would help or what worked. Each takes a message and optionally the tool and canvas
  involved. Both land in `agent_feedback` with the account and the MCP client's name. `/mcp` is
  stateless (a fresh server per request), so `handleMcpRequest` remembers the `initialize`
  clientInfo name per credential (a hash of the bearer) and falls back to the OAuth application's
  name. Reports go to PostHog as `agent_feedback_reported` with `kind` and share a cap of 20 an hour
  per account. Instance admins read them at `GET /api/admin/agent-feedback` (Admin → Agent
  feedback), 50 at a time with `kind`, `q` (searched on the server, account email included) and a
  `before=<at>:<id>` cursor for older pages. They never reach the humans on a canvas. Tests:
  `agentFeedback.test.ts`, `agentFeedback.server.test.ts` (separate HTTP requests).
- Outbound webhooks (`shared/webhooks.ts`, `server/integrations/webhooks.ts`, `server/integrations/routes/webhooks.ts`,
  `src/components/Webhooks.tsx`): a person registers URLs in Settings → Webhooks and Doop POSTs
  signed canvas events there, for every canvas they durably reach. Agents make them over MCP too
  (`server/agents/mcp/tools/webhooks.ts`: `create_webhook`, `list_webhooks`, `test_webhook`, `delete_webhook`),
  with less reach, since an agent reads text other people wrote and a hook it was talked into keeps
  sending: scoped to one canvas (`webhooks.canvas_id`, migration 0071) it edits with durable access,
  `MAX_AGENT_WEBHOOKS_PER_CANVAS` there inside the account's cap, labelled with the agent's name
  (`created_by_agent`) in Settings, and the owner is emailed when one is made. An agent sees, tests
  and deletes only the hooks on the canvas it names; account-wide hooks, pausing and secret
  rotation stay in Settings. The resident Doop Agent does not get the tools (comments start its
  runs). Tests: `webhooks.test.ts`, `webhookRoutes.test.ts`, `mcpWebhooks.test.ts`.
- Glassray (`server/agents/glassray.ts`, `@glassray/signals`): where the agents' work goes wrong, and
  why. Each signal describes one event and links it to a person and canvas when known.
  Agents send a signal for every
  `recordAgentFeedback` report (`report_issue` / `share_feedback`, MCP and resident alike, its
  category sent as it is: `bug` / `tool_error` / `confusing` / `missing_capability` / `other` for
  an issue, all negative; `idea` / `improvement` / `other` neutral and `praise` positive for
  feedback), and a resident run's tool failures:
  `execTool` groups repeated failures locally in `ToolFailures`. When the run ends, including
  after a stop or crash, each distinct failure sends the registered tool name or `unknown`, the
  fixed message `Resident tool failed` and the repeat count when greater than one. The error
  text stays local. A `get_frame_html` search with no matches sends no failure signal.
  From people: deleting a frame an agent wrote in the last 30 minutes
  (`AGENT_WORK_FRESH_MS`; deletes by one person on one canvas within `DELETE_SWEEP_MS` go out as
  one signal with `value` the number of frames, a demo frame is never counted, and `flushSignals`
  sends a sweep still gathering when the server shuts down), restoring an
  earlier version over an agent's design (no window — throwing away exactly what the agent did is
  a reaction whenever it happens), and feedback left on an agent's card, with the person's own
  words. A card reply is sent only when it says the work was wrong, as a `correction`; asking for
  something more is no reaction to the work and is not sent. The resident agent that reads the
  reply calls `mark_correction` with its number in the current run's feedback list. It rejects
  numbers outside that list. When the run ends, even if it failed or stopped, each marked reply
  goes out with its own id so a retry uses the same id even if the list changed.
  `actions.agentWroteFrame` is the one agent-or-person test: the in-memory
  bursts, so a restart or an unwritten frame answers no and nothing is sent. A restore asks it
  inside `restoreFrameVersion` and hands the answer back as `replacedByAgent`, since reading the
  version awaits the database and a write landing in that gap would make an earlier answer
  describe a design the restore never replaced. `wrapMcpServer`
  (`server/agents/mcp.ts`, after `loadToolTargets` so a call's canvas is loaded, before any
  `registerTool`) records tool names, durations and outcomes. MCP traces and recent calls omit
  arguments, results and error text. Each server has its own session id and recent calls, even
  when two connections share an account and client name. The current call's canvas or frame
  supplies the work item. Doop keeps its own `report_issue` and `share_feedback` tools
  (`reportTools: false`). Setting `reactionTool: false` disables the SDK's tool and instructions
  for forwarding user reactions from MCP chats.
  Set `GLASSRAY_API_KEY` to enable signals and optionally `GLASSRAY_ENDPOINT` to choose the
  endpoint. Tests blank both (`tests/setup.ts`, `tests/harness.ts`). `glassraySignals.test.ts`
  covers connection isolation and captured MCP payloads. `glassrayNoise.test.ts` covers sweeps
  and grouped failures. `residentSignals.test.ts` and `residentSignalRuns.test.ts` cover correction
  numbers, retries and stopped runs. `agentFeedbackSignals.test.ts` checks report categories.
