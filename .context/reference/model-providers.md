# Model providers and runners

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## Connections

- Connections and the default (`server/models/agentDefaults.ts`, `server/models/modelAccounts.ts` and its folder): a person can
  connect every provider at once, one `model_accounts` row per user and kind (composite key and an
  `enabled` flag, migration 0046), plus the Claude Plan on their desktop (`local_agent_preferences`,
  whose `enabled` is the Plan's on/off). Settings → Doop Agent (`ConnectionTable.tsx`) is grouped
  lists: "Connected" (provider tile, name with a Default or Off badge, a short line, then the model
  dropdown with the effort as a `StepSlider`, the on/off switch and a "…" menu: Make default,
  Replace key (a modal) or Claude Code settings (a modal: which CLI, a pinned model), Disconnect),
  "Add an agent" (every provider not connected, each with Connect; the one being connected shows
  its key field or sign-in under it) and "Image model" (`ImageModelCard.tsx`, a pickable list);
  `agent_defaults`
  stores the marked provider (`PUT /api/agent-runners/default`, connected and on only).
  `resolveDefault` passes over a mark on a connection that is gone or off, then falls back to the
  Plan while on, then the account
  connected first that is on. Account routes (`server/models/routes/modelAccounts.ts`) are per kind (`/api/model-account/:kind` takes
  `PATCH` and `DELETE`; `GET /api/model-account/models?kind=`) and every one answers with
  the whole view (`accountsView`: every account on or off, the default, the menus). The meter
  counts any connection that is on and names the default; image generation uses the enabled
  account matching the image provider (ChatGPT before an OpenAI key; the "GPT Image API" models (2.6, 2.5, chatgpt-image-latest, 1.5, 1 Mini) run on an OpenAI key only, through the Image API `/v1/images/generations`, since the ChatGPT backend ignores the image model id), then a
  custom provider that lists the model among its image models (the row then reads "Draws through <name>"), server keys only for
  someone who connected none that runs the agent (an image-only custom provider leaves them on for the models it does not list; switching every account off does not count; Seedream's ARK key pays for anyone, after their own gateway). Tests: `anthropicAccount.server.test.ts` (end to end), `defaultRouting.test.ts`,
  `agentRunners.test.ts`, `chatgptProviderSwitch.test.tsx`, `localClaudeConnection.test.tsx`.
- ChatGPT sign-ins (`withFreshToken` in `server/models/modelAccounts/freshTokens.ts`): the access token is refreshed
  before a model turn that finds it within two minutes of expiry, one refresh per user at a time,
  from the stored row rather than the run's own copy of the account (refresh tokens are single-use;
  a spent one is refused a few minutes on). When OpenAI refuses the refresh (400/401, except errors
  about our client such as `invalid_client`), the dead tokens are dropped from the row, the log
  records OpenAI's code and how long the sign-in sat, and the card fails with "Reconnect ChatGPT in
  Settings → Doop Agent". A ChatGPT row without a refresh token is signed out (`isSignedOut`): runs
  on it fail at once, the account and runner lists carry `signedOut`, the composer says the sign-in
  expired with a Reconnect link, and the Settings row reads "Signed out" with a Reconnect button
  that signs in again onto the same row. A card of yours failing makes the composer re-read its
  connections (`CardFailureNotices`). Tests: `chatgptTokenRefresh.test.ts`,
  `chatgptProviderSwitch.test.tsx`, `promptComposer.test.tsx`.
- Which connection runs a task (`shared/agentRunner.ts`, `server/models/agentRunners.ts`):
  `GET /api/agent-runners` lists every connection that is on, with its menus, plus `default`.
  The composer's `ModelPicker` offers each one and its models; the pick is this browser's
  (`src/lib/runnerPick.ts`, `doop:agent-runner`), rides on the card as `runner` (a `RunnerPick`:
  provider, model, effort; `tasks.runner` JSON, migration 0045) and the send button's meter names
  it. `pickModel(payerId, pick)` honours it for that run when the named connection is on, a
  model the provider does not know runs on the connection's configured one, and anything else
  runs on the default. One resident run claims work that agrees on the pick (`actions.nextWork`,
  the `runner` filter on the take functions): comments and automations carry none and run on
  the default, feedback runs on what its task ran on (kept on the feedback, `feedback.runner`,
  migration 0047, so a trimmed task history cannot move it). Tests: `agentRunner.fast.test.ts`,
  `runnerQueue.test.ts`, `modelPickerRunners.test.tsx`, the pick cases in
  `localAgentRouting.test.ts`.
- Model menus (`server/models/modelCatalog.ts`, `GET /api/model-account/models`): the connected
  account's picker asks the provider's catalog with the user's own key when it opens (the
  composer's `ModelPicker`) or mounts (Settings, `useAgentModels`), merging the curated entries of
  `shared/modelMenu.ts` / `shared/localAgent.ts` on top as `recommended`; a provider without a
  loader, or one that cannot be reached, gets the curated menu with `live: false`. Anthropic and
  OpenAI (`/v1/models`), Gemini (`/v1beta/models`) and ChatGPT subscriptions (the Codex backend's
  catalog, `CHATGPT_MODELS_URL`, asked with the account's token as Codex CLI
  `CHATGPT_CODEX_CLIENT_VERSION`; the route refreshes the token first) have loaders, each with a
  family filter for reasoning chat models with tools, images and a 16k output window; a picked id
  only has to be shaped like the provider's, and the run is the final check. OpenRouter, DeepSeek,
  Kimi, Kimi Code and Mistral API keys stay on their curated rosters (the run-time vision check knows only the roster's flags).
  On the OpenAI kinds (`mergeCatalog` with `openaiGeneration`) the newest generation leads, curated
  first within one, so a release the curated tiers have not caught up with never sits under an older
  one, and every id is spelled as the curated ones are (`openaiModelName`, `openaiDisplayName`:
  `gpt-6.1-sol` is "GPT-6.1 Sol"). Tests: `openaiModelNames.fast.test.ts`, `modelCatalog.server.test.ts`,
  `chatgptModelCatalog.test.ts`.
- Reasoning effort on a user's OpenAI account (ChatGPT subscription or OpenAI key): the pick lives
  in `model_accounts.reasoning_effort` (`REASONING_EFFORTS` in `shared/modelMenu.ts`: low / medium /
  high / xhigh), set through `PATCH /api/model-account/:kind { effort }`, read by `effortFor` in
  `server/models/openaiAgent.ts` for every turn, with `DOOP_AGENT_OPENAI_EFFORT` as the default until a
  user picks. The status reports the resolved `effort` for the OpenAI kinds only, which is what
  shows the `Segmented` switch in Settings and the radio group in the composer's `ModelPicker`.

## Providers

- Le Chat subscriptions (`mistral-sub`) load their own model catalog before selecting a run.
  Catalogs are scoped to the sign-in and tenant, cached for 30 minutes, and refreshed before
  resolving model capabilities. Saved model ids survive expiry; unavailable selections fail
  explicitly. Image support and reasoning efforts come from the selected model, with the same
  choices in Settings and the composer. Mistral's native thinking chunks and signatures are
  preserved across tool turns. OAuth attempts are provider-scoped; refreshes have a 10-second
  timeout and compare the source credential's exact stored ciphertext before writing (sealed
  columns encrypt with a fresh IV), so reconnecting cannot be undone by an old refresh. A refused
  refresh (`invalid_grant`, 400/401) clears only that sign-in's tokens and marks the account signed
  out; Settings offers Reconnect in place, and the composer reports the same state. The reconnect
  poll waits for live credentials. Transient issuer failures remain retryable. Tests:
  `mistralModels.test.ts`, `mistralSubAuth.test.ts`, `mistralSubReconnect.test.tsx`,
  `mistralSub.server.test.ts`, `modelPickerRunners.test.tsx`.
- DeepSeek and Kimi keys (`deepseek-key`, `kimi-key`) and the Kimi Code plan (`kimi-code`, a
  Kimi membership's key, sent with a `Doop/<version>` User-Agent as Kimi Code's terms require),
  plus a Mistral key (`mistral-key`, La Plateforme), run on the Chat Completions transport
  (`server/models/chatCompletionsAgent.ts`) against fixed URLs
  (`DEEPSEEK_CHAT_URL`, `KIMI_CHAT_URL`, `KIMI_CODE_CHAT_URL`, `MISTRAL_CHAT_URL`, an operator's override only). Both refuse a tool-calling conversation that drops an earlier turn's
  `reasoning_content`, so the transport keeps it as a `thinking` block in the run's history and
  sends it back where the config sets `echoReasoning`. Tests: the `reasoning_content` cases in
  `chatCompletionsAgent.test.ts`, `rosterRouting.test.ts`, `providerKeyAccounts.server.test.ts`.
- Gemini keys (`gemini-key`) run on the same transport against Google's OpenAI-compatibility
  endpoint (`GEMINI_OPENAI_CHAT_URL`). Gemini 3 and later sign tool calls
  (`tool_calls[].extra_content.google.thought_signature`, on the first call of a parallel set) and
  refuse (400) the next request if a call comes back unsigned, so a call's `extra_content` stays
  on its `tool_use` block and goes back out on the same call, for every provider that sends one.
  Tests: the `Gemini thought signatures` case in `chatCompletionsAgent.test.ts`.
- Custom providers (`shared/customProvider.ts`, `server/models/customProviders.ts`,
  `server/models/customProviderFetch.ts`, routes in `server/models/routes/modelAccounts.ts`, `src/components/CustomProviderForm.tsx`): any OpenAI Chat
  Completions or Anthropic Messages endpoint, added in Settings → Doop Agent by name, API type, base
  URL, an optional key and the models it offers (each with "Sees images" and an optional max output
  tokens, which caps the turn's budget). One is a `model_accounts` row of kind `custom:<id>` (id
  minted by the server, at most 10 per person) with its description in `custom` (jsonb) and extra
  headers in `custom_headers` (sealed; migration 0051), so on/off, the default, the composer pick and
  disconnect are the ordinary account routes. `POST /api/custom-providers` adds, `PUT
  /api/custom-providers/:kind` edits (a key or headers left out are kept, empty clears them);
  `/models` lists the endpoint's ids and `/test` runs one turn that must call a tool, both rationed per
  person and able to use an edited provider's stored secrets. Every request goes through
  `customProviderFetch`: https to public addresses only, DNS pinned per request, no redirects, 32 MB
  response cap; `DOOP_CUSTOM_PROVIDER_PRIVATE_HOSTS` admits private hosts and http for a self-hosted
  instance, `DOOP_CUSTOM_PROVIDERS=false` turns the feature off (existing ones read as disconnected).
  A Messages endpoint gets the key as `X-Api-Key` under `anthropic-version: 2023-06-01`
  (`CUSTOM_ANTHROPIC_VERSION`), not the SDK's own `Authorization: Bearer` and newer version, which are for
  Anthropic's API.
  Advanced: extra headers (routing and framing headers refused), `max_tokens` vs
  `max_completion_tokens`, and echoing `reasoning_content`. A Chat Completions provider can also serve
  catalogue image models (`imageModels`: an `IMAGE_MODELS` id plus the id the endpoint knows it by, ticked in the
  form's Image models section; an id the catalogue has dropped is ignored). `generate_image` then posts to
  `{base}/images/generations` through `customProviderFetch` with the key and headers, `n: 1`, the model's size and,
  for GPT Image models only, `quality`; a `b64_json`, a data URL or a hosted `url` (fetched under the same guard)
  is read back. Only the catalogue can be routed: an arbitrary image model id cannot be picked. A provider with
  image models may list no chat model: an image provider (`drawsOnly`, `runsAgent` false), added from the "Your
  own image provider" row under Image model, whose form (`focus="images"`, also used to edit one) leads with the
  image models, hides the API type and the Test, and folds chat models away as optional. It sits under Connected
  with an Images badge and a "Draws …" line, switches on and off and disconnects like any connection, but is never
  the default, a composer pick or an image describer. Saving one from Image model picks its first model when the
  current pick cannot run. One whose image models all leave the catalogue still reads back (its host as its line),
  so it can be edited or disconnected. Tests: `customProvider.test.ts`, `customProviders.server.test.ts`,
  `customProviderForm.test.tsx`, the gateway cases in `imageGen.test.ts`, the image-only cases in
  `defaultRouting.test.ts`.

## Runners

- Claude Code on the desktop (`shared/localAgent.ts`, `server/models/routes/localAgent.ts`,
  `desktop/src-tauri/src/claude.rs`): the model menu is the CLI's aliases (`CLAUDE_MODEL_ALIASES`),
  which `claude --model` resolves to the newest model the installed CLI knows, plus a pinned
  `claude-*` id accepted by shape (`isClaudeModel`, mirrored by `valid_model` in the shell before the
  value becomes an argument); `effort` (`CLAUDE_EFFORTS`, `local_agent_preferences.effort`) rides the
  job and becomes `--effort`. A pre-alias shell's "Invalid model" is reworded by
  `localAgentRuns` into an update prompt. Which `claude` runs: the one picked in Settings
  (`claude_choose_cli`, a native file panel, never a page-supplied path; `cli.json` in the app's
  data dir), else what the login shell's `command -v claude` names (aliases included) when it is
  2.1+, else the newest known install. The shell is asked once per launch (`$SHELL -l -i -c`, 5s
  bound; Refresh asks again) and its `PATH` is given to every CLI process, since a GUI app's
  `/usr/bin:/bin` PATH lacks the `node` an npm install needs. Shells advertise this with
  `__DOOP_CLAUDE_CHOOSE__`.
  Which login a run uses (`Login` in `claude.rs`): whatever that Claude Code is set up with, as `claude -p` in a
  terminal would pick it: a Claude subscription, an API key or `apiKeyHelper`, a gateway (`ANTHROPIC_BASE_URL`),
  Bedrock, Vertex, Foundry or another cloud provider, each billing its own account. Runs load no settings files (`--setting-sources ""`, so the
  person's hooks, plugins, permissions and CLAUDE.md stay out) and get a `--settings` file only the user can read,
  holding `disableAllHooks` plus the login entries of their `~/.claude/settings.json` (`apiKeyHelper`, the AWS and GCP
  credential helpers, and the whole `env`, since a gateway's headers, a proxy or a provider's model ids may be needed
  too; `run_settings`). It is deleted with the run's job folder; a folder a crash leaves behind goes at the next status
  check that finds no run going (`remove_abandoned_jobs`). The connection check (`check_login`: `claude auth status`) runs with the same environment
  and settings, so the row never shows connected for a login a run cannot use. "Claude subscription only" (Claude
  Code settings modal, `claude_subscription_only`, saved as `login.json` in the app's data dir; shells advertise
  `__DOOP_CLAUDE_LOGIN__`) strips the key, gateway, token and every `CLAUDE_CODE_USE_*` variable, copies no settings,
  and counts as connected only a claude.ai sign-in (`is_subscription`), checked again before each run; an unreadable
  `login.json` reads as on. A computer connected before the switch existed has no `login.json`: its next status check
  saves it on while a subscription still signs Claude Code in, and off otherwise, so no working Plan starts billing
  an API key unasked; a first connection saves it off. Neither writes over a choice saved since it looked
  (`settle_login`). The connected row names what pays after "This computer"
  (`loginLabel` in `LocalClaude.tsx`); for a shell without the switch, whose runs always used the subscription, only
  the plan.
  A run's outcome is read from Claude Code's closing `result` event (`run_result` in `claude.rs`):
  `is_error` decides success (an API error still says `subtype: "success"`), the text is `result`,
  else `errors`, and `error_max_turns` is sent as `limitReached`. The resident (`server/agents/resident.ts`)
  sets no turn limit on the person's own connection (the shell passes Claude Code no `--max-turns`;
  older shells clamp the job's `HARNESS_MAX_TURNS` to 80), only `RUN_TIME_LIMIT_MS`, the 30 minutes
  the relay also gives a run (`expiry` in `server/models/localAgentRuns.ts` reports it as `limitReached`);
  runs on Doop's key keep 60 / 80 turns. A run stopped at a limit is judged by its work as a capped
  API run is, and the resident puts any other failure's own
  words on the card (`crashReason` in `server/agents/runFailure.ts`): the CLI's text, or an error the model
  call itself threw on the person's own connection, never one of ours or a server-tier one. A
  failure the relay words itself (`fromDoop`: the desktop went away, a worker is down) is shown as it
  is. A shell from before `limitReached` is read by its fallback text (`shellResult`).
  The shell's page polls the relay every 3s under an id it draws per page load
  (`src/lib/localAgent.ts`), and one id per account answers: another is kept out only while the
  current one is online and running a job, so a reloaded page takes over an idle one at once and a
  reload mid-run still ends that run as disconnected (`poll` in `server/models/localAgentRuns.ts`).
  Tests: `runFailure.test.ts`, `localAgentRuns.fast.test.ts`, `result_event_reads_is_error_and_errors` in `claude.rs`.
- CLI agents on the desktop (`desktop/src-tauri/src/acp.rs`, `desktop/src-tauri/src/cli_agents.rs`,
  `shared/localAgent.ts`, `server/models/cliAgentPreferences.ts`, `src/lib/cliAgents.ts`,
  `src/components/CliAgentRow.tsx`): the desktop app also runs tasks on OpenCode (`opencode-local`), with whatever
  providers and logins that CLI is set up with; no credential of it reaches Doop. Unlike Claude Code it is driven
  over the Agent Client Protocol: `acp.rs` is a blocking client for newline-delimited JSON-RPC on the CLI's
  stdin/stdout (`initialize`, `session/new` with Doop's run-scoped MCP server and its token, which is sent on
  stdin and never written to disk, `session/prompt`, `session/update` text as progress), generic over the agent;
  `cli_agents.rs` holds one `Agent` per CLI and a `Release` per supported major. Doop reads both `1.19.6` and
  `opencode v2.5.1` from `--version` and prefers the newest supported install. Settings distinguishes an unreadable
  version from one below the minimum. OpenCode 1.x starts at 1.19.6 with `--pure` and a per-run `OPENCODE_CONFIG`.
  OpenCode 2.x starts at 2.5.0, the earliest tested version that hides the skill tool. Its standalone server
  reads Doop's policies first from a private `OPENCODE_CONFIG_DIR`, the user's provider file via `OPENCODE_CONFIG`
  (`opencode.jsonc` preferred over `opencode.json`), then Doop's agent and permissions via `OPENCODE_CONFIG_CONTENT`.
  The system prompt stays in a private file. Model listing uses the same policies. V2 must confirm the
  `doop-canvas` mode before the prompt. Both versions run in their own directory with project config off and
  only `doop_*` tools allowed. The client refuses every permission request and fails a run if any other tool
  completes. Five consecutive provider failures (v1 stderr, v2 ACP retry updates), five idle minutes or thirty
  minutes in all end the run. The person agrees per account and computer in a native dialog
  (`cli_agent_connect`); shells advertise the agents they run with `__DOOP_CLI_AGENTS__`. The account's side is
  `cli_agent_preferences` (migration `0075_cli_agent_preferences`: on/off, model, and the models `opencode models` listed on the desktop,
  so a browser's menus match), `GET /api/local-agent/cli` and `PUT /api/local-agent/cli/:agent`, which changes
  only the settings sent (the desktop's model-list refresh sends the list alone, so it never undoes a switch made
  meanwhile). The relay is the
  Plan's (`server/models/localAgentRuns.ts`): a job carries `agent` (absent is Claude Code, which older shells read), a
  desktop's poll names the agents it can run now and is handed only work for those, `online(userId, agent)` is per
  agent, and switching an agent off, the Plan included, stops its runs alone. The desktop names every agent
  connected on that computer (`readyCliAgents`) and the server keeps those the account has on, so one switched on
  from a browser is picked up at the next poll. `acp.rs` writes to the CLI from a thread of its own, so a CLI that
  stops reading cannot hold up Stop or the time limits. `resolveDefault` takes a CLI agent as a marked default,
  and as the fallback only after the Plan and every account, since it runs only while the desktop is open; like
  the Plan it never hands work on while the desktop is away. Not there yet: a file panel for a CLI Doop did not
  find, an installer, an effort dial, and Antigravity's `agy`, which has no ACP mode. Tests: the unit tests in
  `acp.rs` and `cli_agents.rs` (an ignored one drives a real OpenCode), `localAgentRuns.fast.test.ts`,
  `localAgentRouting.test.ts`, `localAgentPreferences.test.ts`, `agentRunners.test.ts`,
  `cliAgentPreferences.fast.test.ts`, `cliAgents.test.ts`, `cliAgentRow.test.tsx`.
- Experimental Gemini cloud pilot: `server/models/geminiCloudRuns.ts` dispatches resident harness tasks
  to per-user workers; `server/models/routes/geminiCloudMcp.ts` exposes run-scoped canvas tools. The standalone
  worker runs official Gemini CLI headlessly, with Google credentials retained in its own volume.
  `workers/gemini/Dockerfile` builds the worker. Setup and limitations: `docs/gemini-cloud-pilot.md`.
  `DOOP_GEMINI_CLOUD_WORKERS` enables operator-managed routing and BYO metering; unset by default.
