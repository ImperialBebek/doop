# Integrations, automations and analytics

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## PostHog

- Connection (`server/integrations/posthog/connection.ts` and `client.ts`, `src/integrations/posthog/`): each person
  connects their own PostHog. The `integrations` row (`provider = 'posthog'`) holds a personal API key (`phx_…`, scopes
  `project:read` and `query:read`) sealed in `access_token`, the one picked project in `accounts[0]` and the instance's
  origin in `api_base`. The instance is US or EU cloud or a self-hosted address; the ingestion hosts
  (`us.i.posthog.com`) and `app.posthog.com` map to their app origin. A self-hosted address must be https and public,
  and every request connects to the address its name resolved to (`fetchPinnedPublicUrl`), so a rebinding name cannot
  reach the server's network. `POSTHOG_ALLOW_PRIVATE_HOSTS=true` lifts both rules for a self-host whose PostHog shares
  its private network. The client refuses redirects, caps each decoded response at 4 MiB and never forwards upstream
  error text, which can echo the key.
- Routes: `POST /api/integrations/posthog/projects` lists the key's projects and saves nothing.
  `POST /api/integrations/posthog/connect` checks that the key reaches the picked project and can run a query
  (`SELECT 1`), then saves. `DELETE /api/integrations/posthog` forgets the connection.
- What is read (`server/integrations/posthog/insights.ts`): every read is HogQL through PostHog's
  `POST /api/projects/:id/query/`. Page addresses, widths and windows go in the query's `values` and are referenced as
  `{name}`; nothing from outside is spliced into the query text. A page matches with or without its trailing slash,
  ignoring query and fragment.
  - `get_page_insights` (`url`, `days`): pageviews, visitors and sessions; as a landing page, entries, bounce rate and
    median session length (from `sessions`); exit rate; scroll depth from `$pageleave`'s
    `$prev_pageview_max_content_percentage` (the median, and the share reaching 25, 50, 75 and 95%); the top 15 clicked,
    rage-clicked and dead-clicked elements by text (`LIMIT 15 BY event`), with the page's whole rage and dead click
    counts beside them; next pages (`$prev_pageview_pathname`); and up to 8 recordings over 5 s active, rage-clicked
    first, then erroring, then longest, as links into PostHog's replay. Doop neither plays nor stores recordings.
  - `list_posthog_pages` (`days`, `limit`): the most viewed URLs, so an agent can find the address PostHog records.
  - Heatmap (`GET /api/canvases/:id/posthog/heatmap`, `frameId`, `type`, `days`): `heatmaps` rows for the page an
    imported frame came from (its `doop-import-source` meta), from visitors whose viewport was within 15% of the frame's
    width, `x` rescaled to that width and `y` in page px (PostHog stores both divided by `scale_factor`). Fixed-position
    targets are skipped. `reach` buckets `$prev_pageview_max_content` (px) at the same widths.
- Reads always use the asker's own key. An MCP session uses its connected user's PostHog. A Doop Agent run uses the
  requester's, on free-tier runs too, and leaves the two tools out when that person has no connection. The heatmap route
  checks `view` access to the canvas and then reads through the viewer's own connection, never the canvas owner's, so
  someone who can see a canvas cannot read its owner's analytics through it.
- Heatmap on the canvas: a frame's right-click menu (on its name, or on any element inside it) offers the click and
  rage-click heatmaps, only to people with PostHog connected and only on frames imported from a website, through the
  client integration hook `FrameMenuItem`. `HeatmapOverlay` (the hook `StageOverlay`) paints density onto a `<canvas>`
  in the world layer over the frame, capped at 16M backing pixels (a taller page paints at lower density), with dashed
  lines where fewer than 75, 50 and 25% of visits still read, and a caption; both are counter-scaled by `--zoom`. It is
  a per-tab lens, never saved or shared.
- PostHog automations (`server/integrations/posthog/automation.ts`, `shared/posthogAutomation.ts`) use the workflow
  owner's connection. A pull step and a watch both put the reading into the brief of every later agent step
  (`server/integrations/automations.ts` keeps the brief in the run), so choose the canvases and agents of a workflow
  with that sharing in mind.
  - A pull step reads the last 30 days, looks for an existing import of the page on the selected canvas and tries to
    import it if missing. The import uses the page address without credentials, query parameters or fragments. Either
    way the run links to the source frame. If the page cannot be captured, the summary says so and the reading still
    reaches later steps. A refused write or a missing canvas fails the pull, and a missing or rejected connection asks
    for reconnection.
  - A watch reads one page metric every 15 minutes, over a window of 1, 7, 14 or 30 days: bounce rate, exit rate, visits
    leaving before halfway, rage clicks or dead clicks. The first three are percentages, and without visits to measure
    them on there is nothing to compare. The click counts use all matching events, including those outside the most
    frequent labels.
  - An automatic run requires a reading strictly above the threshold and no run started during the selected window,
    including manual runs. A page that stays bad can trigger again once the window has passed, even if the reading never
    fell below the line. The window is checked before PostHog is asked and again under the workflow's lock, which also
    discards a reading made stale by an edit and prevents overlapping runs.
  - A suspended owner's check skips the read, and a failed read waits for the next interval. A missing or rejected
    connection shows one Reconnect warning in the run history until the next successful reading (or until the watch is
    changed or switched off); it starts no workflow and does not count toward the window.
  - **Run now** reads the page at once and bypasses the threshold and the window. It still needs a complete, enabled
    workflow and a connection. With no measured visits the brief says so. A watch supplies only the reading: a pull step
    is what finds or imports a source frame.
- The integration only reads. It cannot change experiments or feature flags.
- Tests: `posthogIntegration.server.test.ts` (routes, account isolation, heatmap access, manual runs),
  `posthogMcp.test.ts` (tool output, addresses, the client's limits), `posthogResident.test.ts`,
  `posthogAutomation.test.ts` (the scheduler, stale readings, the window, the handoff to agents),
  `posthogHeatmapStore.test.ts`, `posthogOverlay.test.tsx`, `posthogReach.fast.test.ts`, `posthogSettings.test.tsx`.

## Automations

- Automations (`shared/automations.ts`, `server/integrations/automations.ts`) support schedules, PostHog watches
  and approval triggers scoped to one canvas. The five-second worker groups up to ten signed-off
  frames per run. `automation_approvals` retains dispatch receipts independently of the
  pruned run log. Run state stores the approved source identities, frozen steps, current
  step, task ID, summaries and result links; database leases serialize execution. Agent tasks
  and their wait points commit together. The next step waits for completion, checks source
  approvals and access again, and stops on failure or after one hour. Interrupted external
  calls require a destination check rather than automatic replay. Integration-owned action
  hooks create Linear issues or send Slack messages using the workflow owner's connection.
  Approval presets create draft sizes, translations and companion assets on the watched canvas.
  The worker queues independent workflows with concurrency four and keeps discovering work
  while integrations await I/O. Receipt lookup is batched. Later agent briefs include earlier
  draft-result links and completion summaries, so localization can build on generated sizes.

## Slack

Setup, ownership, what people see in Slack and how delivery recovers are in [docs/slack.md](../../docs/slack.md). The
code follows the Linear agent (`server/integrations/linear/`): a durable inbox of requests, a worker, and one
installation whose Doop owner pays for every run started from it, whoever typed the mention.

- Where it plugs in: `slackExtension` (`server/integrations/slack/extension.ts`, listed in `server/extensions.ts`)
  supplies the webhook router, the worker, the connection status, the OAuth round trip, the disconnect route and the
  automation step that posts a message; `src/integrations/slack` supplies the card, which says who pays before the
  redirect.
- Install (`oauth.ts`): `startInstall` writes a hashed, user-bound, ten-minute one-time state (`slack_oauth_states`).
  `finishInstall` consumes it for that user only, exchanges the code at `oauth.v2.access` and upserts
  `slack_installations`, keyed by `team_id`, with `setWhere` on the installer's `user_id`: a second installer of the
  same Slack workspace gets a 409 and never inherits the billing, and so does a person who already installed another
  one. Bot tokens are sealed at rest (`sealedText`) and never leave the server. The history and files scopes are
  reserved: nothing reads or uploads yet. Without `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and `SLACK_SIGNING_SECRET`
  the status carries `agentConfigured: false`. `SLACK_API_URL` points the calls elsewhere for tests.
- Inbound (`webhook.ts`): `POST /webhooks/slack` takes the raw body, ahead of the JSON parser and the session gate, and
  answers 401 to a bad signature or a stale timestamp before anything is stored. Every payload is Zod-validated.
  - `url_verification` answers the bare challenge as `text/plain`.
  - `app_mention` becomes a request (`receiveRequest`), unless the message has a `bot_id` or `subtype` or no `user`.
    `thread_ts ?? ts` is the thread Doop answers in. `app_uninstalled` and `tokens_revoked` disconnect the workspace.
  - A slash command arrives as a form, is keyed `cmd:<trigger_id>` and is answered in-band; an empty brief gets an
    ephemeral hint and no row. Interactivity payloads are acknowledged and ignored, since Doop defines no components.
  - Answers carry `X-Slack-No-Retry: 1`. An unexpected failure drops the header, so Slack redelivers. A retry that
    arrives anyway hits the row's primary key.
- Requests (`jobs.ts`, table `slack_sessions`): one row per event is both inbox and outbox. Its `status` goes
  `pending → preparing → running → complete | failed | canceled`, and `acknowledged`, `linked` and `reported` say which
  messages are out. `prompt.ts` turns Slack's mrkdwn tokens into text, drops the bot's own mention, caps the brief at
  3,400 characters and frames it as a design brief whose other instructions are to be ignored, within `MAX_CARD_CHARS`.
  The requester is known only by Slack user id (there is no `users:read` scope), so the prompt says "Slack member U…".
- Worker (`tickSlack`, every five seconds and on each webhook): it takes the rows in flight and the unreported ones,
  plus at most three pending per installer, so one workspace's backlog cannot crowd out another's.
  1. Acknowledge once in the thread (`ack_ts`). A slash command has no thread, so Doop posts its own message in the
     channel and threads under it, or uses the command's `response_url` when it is not in that channel.
  2. Dispatch under the installation's row lock, at most three sessions preparing or running per installer: a suspended
     installer is refused, then `pickModel` and `consumeResidentTask`, then canvas, task and session commit in one
     transaction before the Doop Agent is woken. A start that fails refunds the allowance.
  3. Update the acknowledgment with the canvas link (`chat.update`), so a retry never piles up messages. A deleted
     acknowledgment gets a fresh reply instead of blocking.
  4. When the card ends, an hour has passed since it started or the canvas is gone, post the result: the link and the
     public `/i/<frameId>.png` of the last surviving frame the card itself edited, never another frame of the canvas,
     because the channel is not a canvas member. `invalid_blocks` retries without the image. The result carries the link
     itself, so a finished card is reported even if the link update failed.
  5. A provider failure sets `next_attempt_at` a minute out; a design is never run again on its own. A session still
     preparing after two minutes is failed visibly.
- Follow-ups: a mention in a thread with an earlier request is a `follow_up` row on that request's canvas. While the
  earlier request has no canvas yet the follow-up waits for it, and when it never gets one the follow-up becomes a
  design of its own. Dispatch checks that the canvas still exists and belongs to the installer.
- Disconnecting (in Doop or from Slack) takes the same installation lock as dispatch, cancels the active rows and their
  cards, marks everything reported so nothing is sent with a dead token, and deletes the installation.
- Known gap: the result message is at-least-once. `chat.postMessage` has no idempotency key, so when Slack accepts the
  message but the answer is lost before `reported` is saved, the next attempt posts it again.
- Tests: `slackAgent.test.ts` (PGlite and a stubbed `fetch`), `slackIntegration.server.test.ts` (OAuth against a stub).
  No test talks to a real Slack workspace.

## Outbound webhooks

Events, payloads, signature check and private addresses are in [docs/webhooks.md](../../docs/webhooks.md).

- Outbound webhooks (`shared/webhooks.ts`, `server/integrations/webhooks.ts`, `server/integrations/routes/webhooks.ts`,
  `src/components/Webhooks.tsx`): a person registers URLs in Settings → Webhooks and Doop POSTs signed canvas events
  there, for every canvas they durably reach (`hasDurableCanvasAccess`: owner, invited member or workspace member, never
  a share-link visit), at most `MAX_WEBHOOKS` (10) per account.
- Agents make them over MCP too (`server/agents/mcp/tools/webhooks.ts`: `create_webhook`, `list_webhooks`,
  `test_webhook`, `delete_webhook`), with less reach, since an agent reads text other people wrote and a hook it was
  talked into keeps sending: scoped to one canvas (`webhooks.canvas_id`, migration 0071) it edits with durable access,
  `MAX_AGENT_WEBHOOKS_PER_CANVAS` (3) there inside the account's cap, labelled with the agent's name
  (`created_by_agent`) in Settings, and the owner is emailed when one is made. An agent sees, tests and deletes only the
  hooks on the canvas it names; account-wide hooks, pausing and secret rotation stay in Settings. The resident Doop
  Agent does not get the tools (comments start its runs).
- Where events come from: `server/canvas/events.ts` is an in-process bus for what happens after a change is stored. The
  canvas actions emit once per change when their operation commits, so REST and MCP both fire it, and the listeners
  (webhooks, [comment email](comments.md#comment-email), [image descriptions](fonts-and-assets.md#image-descriptions))
  are connected in `server/wiring.ts`; one that throws is logged and skipped. Only cards count as agent tasks here
  (`advanceCard`, `failCard`): status tasks opening and closing are narration, not outcomes.
- Hooks are rows of the table `webhooks`, read when a list, an event or a retry asks for them. A change Postgres refuses
  answers 503 `not_saved`. Creates for one account wait for each other (an advisory lock), so the cap holds under
  concurrent requests. The signing secret is sealed at rest (`sealedText`) and leaves the server only on create and
  rotate.
- Delivery: each enabled hook subscribed to the event, on its canvas or account-wide, whose owner has durable access
  gets one POST with a 10 s timeout; the answer's body is never read. Access and the hook's state are read again right
  before every attempt, so a revoked member's endpoint never gets a payload queued before the revoke. Retries
  (`RETRY_DELAYS_MS`: 10 s, 1 min, 5 min) live in memory and are then dropped. There is no durable queue by design:
  hooks are for real time, and a receiver that is down for hours is the receiver's to fix.
- Health (`last_status`, `last_at`, `last_error`, `failures`) is kept on the row. `last_at` is when the attempt started,
  and an older attempt changes nothing, so a late failure cannot overwrite a newer success. `DISABLE_AFTER_FAILURES`
  (100) failures in a row pause the hook with the reason in `last_error`, and switching it back on resets the count.
- Addresses are screened by syntax and by DNS lookup, when saved and before every attempt (`server/lib/publicUrl.ts`).
  An attempt looks the name up once, connects to the addresses it checked and follows no redirect, so a public URL
  cannot bounce the request inward. `WEBHOOK_ALLOW_PRIVATE_URLS` lifts the check.
- Routes: `/api/webhooks` (list, create), `/api/webhooks/:id` (`PATCH` with `url`, `events` or `enabled`, `DELETE`),
  `/api/webhooks/:id/rotate` and `/api/webhooks/:id/test`, which sends a `ping` and answers with its result. Bad input
  is an `InputError`, answered as a 400 with its message.
- Tests: `webhooks.test.ts`, `webhookRoutes.test.ts`, `mcpWebhooks.test.ts`, `canvasEvents.test.ts`.

## Analytics

- Feature usage events: a feature an agent can reach reports from the server through
  `captureFeature` (`server/ops/featureEvents.ts`) at the REST route, MCP tool and resident tool, on the
  signed-in user, the agent's connecting user or the resident run's requester, with `via` (`ui`,
  `mcp`, `resident`, `automation`): `tokens_changed`, `token_themes_set`, `page_background_changed`,
  `prototype_start_set`, `frame_version_restored`. Browser events use posthog-js. Picking an
  export destination sends `frames_export_picked` with the available frame count. Starting an
  export sends `frames_exported` with the chosen count, source and target. `src/lib/exportEvents.ts`
  also reports `png_copied`. Other browser events include `prototype_played`,
  `prototype_interactions_saved`, `text_formatted`, `svg_imported` and `pdf_imported`.
- In Session Replay, filter by `component_interacted` for component controls, then optionally by
  `action` (for example `go_to_main`, `edit_property`, `reset_overrides` or `detach`). The browser
  sends an action when someone invokes it, even if the request fails. A batch counts once, and
  automatic retries, undo and redo don't repeat it. Placing a library card counts as
  `insert_instance`; the import dialog sends `import`. The full list is in `src/lib/componentEvents.ts`.
- Rage clicks: posthog-js sends `$rageclick` for three clicks within 1 s and 30 px of each other. Controls clicked
  in quick runs by design carry the `ph-no-rageclick` class so they stay out of it: the zoom − and + in
  `ZoomControls.tsx` and the seat stepper (`SeatStepper.tsx`). Their clicks still reach autocapture. The SDK's own
  stepper ignore list matches visible `+` / `-` text, so it misses icon-only buttons like these. One click on a
  `<label>` that wraps a control fires two click events at the same point (the label's and the control's), so two
  quick clicks on a checklist row or a labelled switch also count as a rage click. The PostHog dashboard "Rage
  clicks" therefore counts only rage clicks backed by three or more distinct autocaptured clicks, per week and per
  control (aria-label, else text, else icon).
- Error reports (`server/ops/errorReports.ts`, `src/lib/apiFailures.ts`, `shared/routePattern.ts`): unexpected
  failures go to PostHog as well as to stdout. With no PostHog key both sides only log.
  - Server: `reportError(error, { where, req?, userId?, canvasId?, status?, handled?, mcp? })` writes one log line
    (`[error] <where> <METHOD> <route> user=<id> canvas=<id>` and the error) and sends PostHog error tracking an
    `$exception` event. `distinct_id` is the signed-in person's id, else `doop-server` (with
    `$process_person_profile: false`). Properties: `source` (`server`), `where` (a stable tag such as
    `pages.duplicate`), `method` and `route` when there is a request (the whole route as Express matched it,
    `/api/canvases/:id/pages/:pageId/duplicate`, never the query: the route laid over the end of the path
    asked for, since Express takes a mounted router's prefix and parameters back before the last error handler
    runs, with the mounts in front read by `routePattern`, as is a path no route matched), `canvas_id` when the path or the caller names
    one, `status` (defaults to 500 outside MCP), `handled` (false for `process.unhandled_rejection`),
    `occurrences_suppressed` (how many of the same error were held back since the last one sent), `$lib`
    (`doop-server`), `$exception_level` (`error`) and `$exception_list` (the error and up to three causes: `type`,
    `value` cut at 500 characters with a failed query's `params:` dropped, `mechanism`, and a `raw` stack of
    `node:javascript` frames). Nothing else of the request is sent: no body, header, cookie or frame HTML.
  - A refusal is not reported (`isExpectedRefusal`): a status under 500, and `WorkBudgetError`, `RendererBusyError`,
    `WriteRefusedError`, `FrameInUseError`, `FrameVersionConflict`, `CanvasBusyError`, `CanvasMismatchError`,
    `ClaimOutcomeUnknownError`, `AbortError`; `NotSaved` and `AccessNotSaved` neither, whose cause was reported where
    the write failed. The `status` an SDK's error carries (Stripe's, a model provider's) does not make it one: only an
    error of the HTTP layer itself (a body that cannot be read, a malformed `%` in a path) is answered with its own
    4xx (`httpRefusal` in `server/http/http.ts`), any other as a 500. One error (same `where`, name and message) is sent
    once per five minutes, and at most 60 reports a minute leave the process; the log line is written every time.
  - `where` values: `route.unhandled` (the last error handler, `routeErrorAnswer` in `server/http/http.ts`: every
    `/api` route defined in `shared/api`, told apart by `route`), `process.unhandled_rejection`, `render` (frame
    images, screenshots, PDF export), `assets.read`, `backgrounds.read`, `billing.webhook`,
    `billing.webhook_crashed`, `ingest`, `db.pool`, and for rows that were not stored
    `db.commit` (an operation's), `db.write`, `db.components.write_lost`, `access.write`, `billing.write` and, for a
    folder's or group's name, `folders.write` (`mustSave`), and `billing.seats_put_back`. An `/api` route with words
    of its own for people when it fails has them in its definition (`failure`) and no catch; other `console.error`
    lines (a retry that will run again, a read that falls back, an agent run's failure shown on its card)
    stay logs.
  - MCP (`server/agents/mcp/diagnostics.ts`, `tests/mcpDiagnostics.test.ts`) adds `request_id`, `duration_ms`
    and the tool name when known. The response's `X-Request-Id` comes from `X-Railway-Request-Id` or a UUID.
    `mcp.request` covers an exception during setup or transport and `mcp.http` catches an otherwise unreported
    5xx at response finish. `mcp.auth` covers a failed grant lookup. `mcp.load` and `mcp.tool` cover exceptions
    loading the tool's targets and running its handler, even when the SDK answers HTTP 200. A handler that
    catches a provider exception calls `reportCaughtToolError` before returning the agent's reply. Per-call
    async context keeps concurrent failures separate and the reply carries no diagnostic data. Only HTTP failures
    carry `status`. Error messages and causes can contain the edit, so the reports keep a fixed description
    and source locations. Refusals, validation errors and premature disconnects stay in server logs.
  - Browser: the request helper (`reportedFetch` behind `req` in `src/lib/api.ts`) sends `api_request_failed`
    with `method`, `route` (the route's path in its definition, every value as `:id`:
    `/api/canvases/:id/pages/:id/duplicate`, `/api/agents/:id`; no query),
    `status` and `kind` (`http`, or `network` with `status` 0 when no answer came), on the person's session, so
    it links to the replay. Sent for a 5xx, not a 4xx, nor a 503 with `Retry-After` (busy, and the one answer
    the helper sends again itself), an aborted request or one made offline; the same method, route and status
    once a minute. The caller still gets the same `ApiError`. Render errors and uncaught errors are posthog-js's
    own `$exception` events (`captureCaughtError`, the exception autocapture).
  - Edits that did not go through: `edit_failed`, every one, however often (`src/lib/editFailures.ts`; `posthog.ts` is
    its sink). It covers what `api_request_failed` leaves out: a 4xx (`frame not found`, a conflict, a locked frame), an
    edit the app refused before any request, and one nobody was told about. `what` could not be done, `reason` (the
    server's words or the error's), `status` and `request` (`PATCH /api/frames/:id`) when the server refused it,
    `canvas_id`, `frame_id`, `frame_here` (false for a save to a frame already deleted here) and `shown` (whether the
    person was told). Names are quoted in `what` and `reason`, and everything from the first quote to the last is sent
    as `“…”`; no frame HTML is sent. `what` is in the person's language, so group by `status`, `request` or `reason`.
    An edit's failure is told with `tellEditFailed` (`src/lib/tellEditFailed.ts`: the notice and the report), never
    `pushNotice`. An `error` comes with the `canvasId` the edit was made on, since another canvas can be open by then,
    and for a person who has left pass `shown: false` rather than return before the report. `noteEditFailed` reports
    what has no notice (a double-click on text in a frame with a script, a dropped undo step). `editFailures.test.ts`
    fails for a `pushNotice` that shows a failed edit.
  - Canvases that wait long for their live connection (`src/lib/connectionWait.ts`, followed by `src/lib/ws.ts`;
    `posthog.ts` is its sink): `canvas_connection_stuck` once when the room has not answered 10 s after the canvas was
    opened or its room was lost, and `canvas_connection_recovered` if it answers after that. A stuck one without a
    recovered one was refused in the end, or the person left. Both carry `waited_ms`, `tries`, `tries_opened` (0:
    nothing got through to the server, whose logs then show nothing either), `stage` (`connecting`, `joining`,
    `between_tries`), `last_close_code`, `last_try_ms`, `guest`, `reconnect`, `visible` (a background tab runs its
    timers late) and `canvas_id`. Nothing is sent while the browser knows it is offline.
  - `routePattern` (`shared/routePattern.ts`) reads a path against the routes `shared/api` defines and the list of
    the others in `shared/pathPattern.ts`, by position: a segment that is a fixed word at that place is kept,
    any other is `:id`, whatever it looks like (an agent or skill handle, a token or guideline name are ordinary
    words). A path that is on neither fails safe: only words the routes use are kept, so it reports its name as
    `:id`. A path without a definition, and a router mount, go in the list; `routePattern.fast.test.ts` reads the
    `/api/…` literals out of `src/` and the `.use('/…')` mounts out of `server/` and fails for one that is missing.
  - Tests: `errorReports.test.ts`, `routePattern.fast.test.ts`, `apiFailures.test.ts`, `editFailures.test.ts`,
    `connectionWait.test.ts`, the log and route cases in `routeRejections.test.ts`.
- Which client: web events carry posthog-js's `$os`; the desktop shell registers `desktop_app`,
  `desktop_app_platform` (`macos` / `windows` / `linux`) and `desktop_app_version` on every event
  (`src/lib/posthog.ts`); the iOS app sends its own through posthog-ios (`ios/Doop/Analytics.swift`,
  `$lib = posthog-ios`, `ios_app: true`, named `$screen`s), with the token from the public
  `GET /api/analytics-config` (`analyticsConfig` in `server/ops/analytics.ts`: `VITE_POSTHOG_KEY`, else
  `POSTHOG_KEY`, else null and the app sends nothing) and through that server's `/relay`.
  `$os = iOS` without `$lib = posthog-ios` is mobile Safari. Tests: `analyticsConfig.fast.test.ts`.
