# PostHog integration

Close the loop between how a live page performs and how it is redesigned: agents read real
visitor behaviour before they design, and people see where visitors click and stop reading
right on the imported page.

## Connection

- Per user, like every integration (`integrations` row, `provider = 'posthog'`). A personal API
  key (`phx_…`, scopes `project:read` + `query:read`) is sealed in `access_token`; the one picked
  project is `accounts[0]`; the instance origin is `api_base` (migration 0044).
- Instance: US cloud, EU cloud, or a self-hosted address. Ingestion hosts (`us.i.posthog.com`)
  and `app.posthog.com` map to their app origin. A self-hosted address must be https and public,
  and every request connects to the address its name resolved to (`fetchPinnedPublicUrl`), so a
  rebinding name cannot reach the server's network. `POSTHOG_ALLOW_PRIVATE_HOSTS=true` lifts
  both rules for a self-host whose PostHog shares its private network.
- Routes (`/api/integrations/posthog`): `POST /projects { host, key }` lists the key's projects
  and saves nothing; `POST /connect { host, key, projectId }` checks the key reaches the project
  and can run a query (`SELECT 1`), then saves; `DELETE /` forgets it. Upstream error text is
  never forwarded (it can echo the key).

## What is read

All reads are HogQL through `POST /api/projects/:id/query/`. Page addresses, widths and windows
go in the query's `values` and are referenced as `{name}`; nothing from outside is spliced into
query text. A page matches with or without its trailing slash, ignoring query and fragment.

- `get_page_insights { url, days }`: pageviews/visitors/sessions; as a landing page, entries,
  bounce rate and median session length (`sessions`); exit rate; scroll depth from `$pageleave`'s
  `$prev_pageview_max_content_percentage` (median, and the share reaching 25/50/75/95%); the top
  15 clicked, rage-clicked and dead-clicked elements by text (`LIMIT 15 BY event`); next pages
  (`$prev_pageview_pathname`); and up to 8 recordings over 5s active, rage-clicked first, then
  erroring, then longest, as links into PostHog's replay.
- `list_posthog_pages { days, limit }`: the most viewed URLs, so an agent can find the address
  PostHog records.
- Heatmap (`GET /api/canvases/:id/posthog/heatmap?frameId&type&days`): `heatmaps` rows for the
  page an imported frame came from (its `doop-import-source` meta), from visitors whose viewport
  was within 15% of the frame's width, `x` rescaled to the frame's width, `y` in page px (PostHog
  stores both divided by `scale_factor`); fixed-position targets are skipped. `reach` buckets
  `$prev_pageview_max_content` (px) at the same widths.

## Who reads with whose key

Always the person asking: an MCP session uses its connected user's PostHog; the resident agent
uses the requester (the person whose task it is, also on a free-tier run the server pays for), and
leaves the two tools out of the run when that person has no connection; the heatmap route uses the viewer's own connection after the
canvas `view` check, never the canvas owner's. Someone who can see a canvas cannot read its
owner's analytics through it.

## On the canvas

- The frame's right-click menu (on its name, or on any element inside it) offers "Show PostHog
  click heatmap" / "Show PostHog rage clicks" / "Hide", only for people with PostHog connected and
  only on frames imported from a website.
- `HeatmapOverlay` (a client integration `StageOverlay`) paints density onto a `<canvas>` in the
  world layer over the frame (capped at 16M backing pixels, a taller page paints at lower
  density), with dashed lines where fewer than 75/50/25% of visits still read and a caption, both
  counter-scaled by `--zoom`. It is a per-tab lens, never saved or shared.

## Automations

Both the watch trigger and the pull step use the workflow owner's PostHog connection.
`server/integrations/posthog/automation.ts` reads the page and prepares a summary and a brief.
`server/integrations/automations.ts` stores the brief in the run and includes it in every subsequent agent
task. Choose the destination canvases and agents with that sharing in mind.

### Pull a page

A `pull` step with `provider: 'posthog'`, a URL and a canvas ID reads 30 days of insights. It reuses
a frame imported from the same page on that canvas, ignoring the query, fragment and trailing slash.
If no frame matches, it tries to import the page. A successful lookup or import adds a link to the
source frame. If capture fails, the summary says so and the reading still reaches later steps.
A refused write or missing canvas fails the pull. A missing PostHog connection calls for reconnection.

### Watch a metric

In the automation editor, select a page, metric, threshold and window of 1, 7, 14 or 30 days.
The choices in `shared/posthogAutomation.ts` are bounce rate, exit rate, visits leaving before
halfway, rage clicks and dead clicks. The first three are percentages. Without the matching
visit measurements, the watch has no percentage to compare. Click counts use all matching events,
including those outside the most frequent labels.

- For an enabled, complete watch, `nextRunAt` schedules a check every 15 minutes. A suspended owner's
  scheduled check skips the read. Failed reads retry at the next interval. A missing or rejected
  connection shows one Reconnect warning in the run history until the next successful reading.
  The warning does not start a workflow or count toward its waiting window.
- The scheduler starts a run only when the reading exceeds the threshold. Equality does not count.
  A high reading can trigger again after the window passes, even if it never fell below the threshold.
- Any run started in the preceding window, including a manual run, suppresses the next automatic
  reading. The server checks again under the workflow lock before starting. It discards readings
  made stale by edits and prevents overlapping runs.
- **Run now** reads the page immediately and bypasses the threshold and waiting window. It still
  needs a complete, enabled workflow and a connection. With no measured visits the brief says so.
  A watch supplies the reading. Add a pull step to have the workflow find or import a source frame.

`posthogAutomation.test.ts` covers the scheduler, stale readings, the waiting window and the handoff
to agents. `posthogIntegration.server.test.ts` covers manual runs and missing connections.

## Limits

- Doop links to recordings in PostHog. It does not play or store recordings.
- The integration uses personal API keys and reads data. It cannot change experiments or feature flags.
- The API client rejects redirects and limits each decoded response to 4 MiB.

Tests cover routes, account isolation and heatmap access in `posthogIntegration.server.test.ts`,
tool output, addresses and reading depth in `posthogMcp.test.ts`, and tool parity in
`agentToolParity.test.ts`.
