# Accounts and billing

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

Who may open a canvas, share links, workspace membership, folders and approvers are in [access.md](access.md).

## Sign-in

- Sign-in policy (`shared/instanceSettings.ts`, `server/accounts/instanceSettings.ts`): instance admins set,
  in Admin → Sign-in, whether visitors may sign up with email and password (off hides the form and
  the `/api/auth/*` mount refuses `sign-up/email` with `SIGNUP_DISABLED`; existing accounts still
  sign in, provider sign-ups are untouched), whether signed-out visitors go straight to the OIDC
  provider (`AuthPage` starts the round trip on mount; never after a provider error, under
  `?manual=1`, or in the desktop shell), and a default workspace every new account joins as a member
  (`joinDefaultWorkspace`, in the user-create hook, or on verification when SMTP is on, like
  invites). One row in `instance_settings`, read each time it is asked for;
  `GET /api/oidc-config` adds the public half as `emailPasswordSignup` / `ssoAutoRedirect`;
  `GET`/`PATCH /api/admin/instance-settings` edit it (409 with a `refusal`). Auto-redirect is
  refused until an admin has signed in through SSO, so a provider nobody has proven cannot lock the
  instance out. Env keeps secrets and provider wiring only. Tests: `instanceSettings.server.test.ts`, the
  policy cases in `authForm.test.tsx`.
- Sessions (`server/accounts/sessions.ts`) last seven days and are renewed at most once a day, the stored session and its
  cookie together. The gate on `/api` renews and sends the new cookie with its answer (`readAndRenewSession`), which is
  what keeps the web, desktop, iOS and Android apps signed in. Anything that cannot send one, the room above all, only
  reads (`readSession`). Tests: `sessionRenewal.server.test.ts`.
- SSO on better-auth 1.7 (`server/accounts/auth.ts`): SSO is a generic OAuth
  provider with id `oidc`, which 1.7 signs in like a social one (`signIn.social({ provider: 'oidc' })`,
  callback `/api/auth/callback/oidc`). Identity providers were given the 1.6 callback,
  `/api/auth/oauth2/callback/oidc`, so that is still the redirect URI Doop sends
  (`ssoRedirectUri`) and the path it answers on (`currentAuthPath` in `server/accounts/mcpOAuth.ts`), and
  an account is still found by the subject 1.6 stored (`accountSubject`). 1.7 verifies the ID
  token against the provider's JWKS (issuer, audience, expiry and the request's nonce). An error
  a hook throws in the provider callback reaches the sign-in page only if it carries a `code`
  (`SIGNUP_RESTRICTED`); one without is a bare 400. Tests: `oidcAccountLinking.server.test.ts`.
- GitHub sign-in (`loadGithubConfig`, `fetchGithubIdentity` in `server/accounts/auth.ts`): on when
  `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` are both set (an OAuth app, not the `GITHUB_APP_*`
  importer), reported as `github` by `GET /api/oidc-config`. The iOS app offers GitHub for sign-in
  and registration when this flag is true and uses the desktop browser handoff
  (`ios/Doop/Core/ProviderSignIn.swift`). The profile read is ours rather than
  better-auth's: the address is the primary one from `/user/emails` with its `verified` flag, which
  is what lets a sign-in link to an existing unverified account like the other providers do. The
  public profile address is never used, and a failed read of either endpoint fails the sign-in. It
  always reads github.com's API, not `GITHUB_API_URL`. Tests: `oidcConfig.test.ts`.
- MCP OAuth (`server/accounts/mcpOAuth.ts`: `@better-auth/oauth-provider` with the `jwt` plugin, which signs
  ID tokens; 1.7 dropped the `mcp()` plugin Doop used): endpoints under `/api/auth/oauth2/*`
  (authorize, token, register, userinfo, introspect, revoke, consent, continue; the provider's
  other routes and `/api/auth/token` are refused, `UNUSED_AUTH_PATHS` in `server/accounts/routes/auth.ts`), which
  the root `/.well-known` documents name (less the provider's `end_session_endpoint`, which is refused). 1h access tokens, 30-day refresh tokens
  (`MCP_REFRESH_TOKEN_TTL_S` in `server/accounts/mcpTokens.ts`). A refresh rotates: the refresh token it
  used is retired, and one used again after 30 s (`refreshTokenReuseInterval`, for a client that
  retries a refresh whose answer it lost) ends every token of that grant. Access tokens are
  opaque rows (`oauth_opaque_access_token`), never JWTs: `legacyOAuthRequest` drops the
  `resource` an MCP client sends, which is what would make the provider issue a JWT, so
  Disconnect ends a token at once; `/mcp` reads the row itself (`mcpGrant`: not expired or
  revoked, client not disabled, session not ended). Tokens and client secrets are stored as the
  base64url SHA-256 of the value (`storedToken`). Tables: `oauth_client`, `oauth_refresh_token`,
  `oauth_opaque_access_token` (with Doop's `last_used_at`), `oauth_client_consent`, `jwks`, and
  the provider's unused `oauth_resource`, `oauth_client_resource`, `oauth_client_assertion`.
  Migration `0074_oauth_provider` creates them and copies 1.6's `oauth_application`,
  `oauth_access_token` and `oauth_consent` rows over, hashing in SQL, so agents connected before
  the upgrade keep their tokens, secrets and approvals; the three old tables are left as they
  were (`legacyOauth*` in `server/db/authSchema.ts`) and are no longer read.
  What agents and identity providers stored from 1.6 still answers, by a rewrite of the request
  ahead of better-auth (`legacyOAuthRequest`, called by the `/api/auth/*` mount):
  `/api/auth/mcp/{authorize,token,register,userinfo,jwks}`, `/api/auth/oauth2/callback/:id` and
  the old SSO start `/api/auth/sign-in/oauth2`; a token request sent as JSON, and a client secret
  in the Basic header or the body whichever the client registered (`presentClientCredentials`);
  a registration naming scopes Doop does not offer or response types besides `code`
  (`registrationBody`). `allowInsecureRedirectUri` admits plain-http redirects only on an
  instance itself served over http.
  Consent is the provider's own: a client gets a code without the page only once this person
  approved it for every scope asked (`oauth_client_consent`). The authorize endpoint sends the
  browser to `/auth` (signed out) or `/oauth/consent` with the request as the page's query,
  signed by the server (`sig`, `exp`, `ba_*`). The sign-in page's auth client
  (`oauthProviderClient` in `src/lib/auth.ts`) sends that query with the sign-in and follows the
  answer; a provider sign-in comes back through `authorizeResumePath` (`shared/signInPath.ts`).
  The signature lasts ten minutes and the server refuses any sign-in sent with a spent one, so
  a page left open that long has the request signed again before its next request
  (`refreshStaleAuthorizeQuery`, `signedQueryStale`; `staleAuthorizeQuery.test.ts`).
  The consent page posts it to `POST /api/mcp-consent` (`GET` names the client), which checks
  the signature (`consentClient`) and records the answer for the session's account
  (`auth.api.oauth2Consent`). Signing out of the browser ends the access tokens issued under
  that session; a grant with `offline_access` (what `/mcp` asks clients for) keeps refreshing.
  Settings → Agent keys lists the clients a person approved that still hold a live token
  (`server/accounts/mcpConnections.ts`, `GET /api/mcp-connections`: name from the client, first
  connected, last used, `last_used_at` touched at most once a minute by `/mcp`), and
  Disconnect (`DELETE /api/mcp-connections/:clientId`) deletes that person's token rows and consent
  for the client, so its next call is refused and reconnecting shows the consent page. A daily
  prune deletes expired refresh tokens and expired access tokens but keeps the newest access
  token per user and client, since `allowance.ts` reads any row as proof an agent once connected.
  Tests: `mcpConsent.server.test.ts`, `mcpConnections.server.test.ts`, `mcpTokens.test.ts`,
  `mcpOAuthAliases.server.test.ts`, `mcpOAuthPaths.fast.test.ts`, `mcpLoginPage.server.test.ts`.
- Reading a failed auth call (`src/lib/authError.ts`): only our own API sends a string
  `error.code`, so `authErrorCode` is what `AuthPage.tsx` matches on and `authErrorMessage`
  is what it shows. A reverse proxy may return its own error body when it cannot reach the
  container, with `status`, a numeric `code`, `message` and `request_id`, and
  better-fetch spreads that body into `error`, numeric code and all, so a code match that called
  a string method on it threw inside the submit handler and left the form silent. A code that is
  not a string matches nothing, and such a message (`Application failed to respond`) becomes a
  plain try-again rather than being shown. Tests: `authError.fast.test.ts`,
  `authForm.test.tsx` (the real form and auth client, against that exact edge body).
- Credentials kept for users are encrypted at rest (`server/ops/secretBox.ts`): `sealedText` columns
  in `server/db/schema.ts` (model-account keys and tokens, integration and GitHub tokens,
  Linear/Slack installs, webhook secrets) are AES-256-GCM sealed on write and opened on read, so
  call sites see plaintext. Keys come from `SECRETS_ENCRYPTION_KEYS` (`id:base64`, first one
  active; dev and tests use a built-in key, unset in production stores plaintext and warns). After
  boot `resealSecrets` (`server/db/secretBackfill.ts`) seals legacy plaintext and re-seals rows under
  a rotated-out key. Never filter on a sealed column; each write uses a fresh IV. better-auth seals
  social sign-in tokens itself (`account.encryptOAuthTokens`). Sync-key secrets and APNs tokens
  stay plaintext (looked up by value); MCP OAuth tokens and client secrets are stored as hashes
  (MCP OAuth, above). Tests: `secretBox.test.ts`.

## Account

- Email change (`server/accounts/emailChange.ts`, `shared/emailChange.ts`): Settings → Your account → Email offers
  Change email… to an account with a password and a verified address (`src/components/ChangeEmail.tsx`).
  An SSO- or social-only account's address stays its provider's; an unverified one is verified first, as
  it could be a typo or a stranger's and so can neither approve a change nor hear of one. It is
  better-auth's `user.changeEmail` with a guard of before hooks. `POST /api/auth/change-email` also takes
  the account's `password` and refuses, by `code`: `EMAIL_CHANGE_UNAVAILABLE` (production without SMTP,
  where the links reach nobody; `/api/me` says so as `emailChange`, and the pane shows why),
  `PASSWORD_REQUIRED`, `EMAIL_NOT_VERIFIED`, `INVALID_PASSWORD`, `EMAIL_IS_SAME`,
  `EMAIL_DOMAIN_RESTRICTED` (outside `SIGNUP_EMAIL_DOMAINS`, listed in `domains`) and `EMAIL_IN_USE`
  (which `/api/account-exists` already tells anyone). The current address gets a confirmation link, and
  opening it sends the new address a verification link that makes the change. Both links
  (`GET /verify-email`) act only for a session of that account: a mail scanner opening links on arrival
  has none, and better-auth would otherwise sign in whoever opens the second one, which would hand a
  stranger's address and invites to a requester who moved their account onto it. Signed out, a link
  sends the browser to the sign-in page with `redirect_to` back to it (the page keeps its card for it
  even under SSO auto-redirect); an admin's view-as session is refused (`VIEWING_AS`), and so is
  better-auth's legacy one-link token, which skips verification. The links land on
  `/settings?pane=account&email-change=confirmed|done` (`&error=` when one failed), which Settings and
  the sign-in form read through `src/lib/emailChange.ts`. Once the address is changed, the old one gets a
  notice and `account_email_changed` sets the PostHog person's email, before the usual
  `afterEmailVerification` work for the new address (`ADMIN_EMAILS`, workspace invites). Tests:
  `emailChange.server.test.ts` (mail read back through `GET /test/mail`, a `DOOP_TEST_HOOKS` route that
  production never serves), `changeEmailDialog.test.tsx`, the provider case in
  `oidcAccountLinking.server.test.ts`, the domain case in `signupRestrictions.server.test.ts`.
- Account deletion: Settings → Your account ends with a Delete account card
  (`src/components/DeleteAccount.tsx`) and the iOS app has the same action; both call better-auth's
  `POST /api/auth/delete-user`, with the password when the account has one (`list-accounts` shows a
  `credential` provider), else on a fresh session. The `beforeDelete` hook
  (`server/accounts/accountDeletion.ts`) deletes canvases only that user could reach and leaves the rest. Both sets are
  Postgres's: the canvases they own that are in no workspace and have no one else invited
  (`persist.readCanvasesOnlyFor`), each deleted there first and only while it is still theirs alone
  (`persist.deleteCanvasRowOnlyFor`: one moved into a workspace or shared meanwhile stays; a row on an actor
  notes its actor's cleanup in the same transaction, the server holding the canvas or not), then every invite
  of theirs in one delete (`persist.deleteMemberships`); the server's copies follow (a canvas not in memory has none), and a deleted canvas's
  viewers are told (`actions.dropCanvas`). What is the account's alone goes with its row in Postgres, by foreign keys
  (`ownedBy` in `schema.ts`): agent keys, model accounts, integrations, webhooks, preferences. Automations are deleted
  before it, which ends the cards they have on canvases that stay. A report an agent sent stays without the name. A
  new column with an account's id gets such a key, or its reason in `accountRows.test.ts`. Tests: that one,
  `accountDeletion.test.ts`, `accessFromDatabase.server.test.ts` (real deletions), `deleteAccount.test.tsx`.
- Community safety (`shared/contentSafety.ts`, `server/accounts/routes/contentSafety.ts`, `server/workspaces/userBlocks.ts`): `/api/safety`,
  which the Android app calls. `GET /` answers the rules' version, whether the account accepted it and whom it
  blocked; `POST /terms` accepts a version (an older one is 409). A request with `X-Doop-Client: android` that writes
  (`POST`, `PUT`, `PATCH`) under `/api/canvases`, `/api/frames` or `/api/comments` is refused (403) until the
  account has accepted (`requireAndroidTerms`); other clients are not asked. `POST /blocks` blocks someone met on a
  canvas the person can open (in its room, a member, or a comment's author) and `DELETE /blocks/:id` undoes it. A
  block holds on every canvas: the blocked person cannot mention, reply to or invite the one who blocked them (to a
  canvas or a workspace), and no comment email of theirs reaches them; the canvas itself looks the same to both.
  `POST /reports` reports a person, comment, frame or agent task on a canvas the person can open, 30 an hour. The
  server names the reported account itself: a comment's human author, never the account an agent ran for, and
  nobody for a frame, a task or a reply older than `authorKind`. Deleting an account removes reports it filed and clears
  its subject and reviewer IDs from other reports. Admins read pending reports oldest first, 50 at a time
  (`/admin?pane=safety`, `SafetyReportQueue`, `/api/admin/safety-reports?after=<createdAt>.<id>`). Tests:
  `contentSafety.server.test.ts`, `adminSafetyReports.test.tsx`, `shareLinkRoles.server.test.ts`,
  the blocked mail in `commentNotifications.test.ts`.

  **Handling reports**
  - Check the whole queue, including later pages. If someone lost access or a visitor left before they
    could report or block them, take the canvas link, approximate time and any invitation through private
    support (Settings → Contact support for Doop Cloud, the instance operator for self-hosted servers).
    Do not ask them to reopen sharing. Escalate repeated invitations or floods to the operator. The queue
    omits reporter identities. Only authorized operators should investigate abuse using report IDs.
  - Inspect related reports before banning an owner. Reports point to live content, which might have
    changed. View as the owner is read-only. For an admin, banned or missing owner, the link uses your
    own access. If the canvas is private, ask an authorized member to review or escalate to the operator.
    Never grant yourself access or unban someone to inspect a report.
  - The web canvas shows only recent history. If a comment or task is missing, an authorized instance
    operator can check the stored row in `comments` or `tasks`. Match both `canvas_id` and `id` against
    the report's canvas and target. For a reply, check the parent on the same canvas. Do not copy
    private content into tickets. If the item is gone, do not infer a violation from the report alone.
  - For a violation, ask the owner to unpublish the canvas and restrict link sharing, or an authorized
    editor to remove the offending frame. If that is unsafe or insufficient (including comments or tasks
    that cannot be removed in the editor), escalate to the instance operator to restrict access to the
    affected content. Share only the IDs needed to act. Verify that access has actually been restricted
    before closing the report. A ban affects the account alone. Do not infer authorship from canvas
    ownership or from who ran an agent. Resolve closes the report without changing the content.

- Profile photos (`shared/avatar.ts`, `server/accounts/avatars.ts`): Settings → Your account → Photo uploads a
  PNG/JPG/WebP/GIF under 2 MB as raw bytes to `POST /api/me/avatar`, which stores it as an ordinary
  immutable `/a/` asset and points better-auth's `user.image` at it; `DELETE /api/me/avatar` puts the
  initials back. `avatarUrl` is the one rule for what a face may load: only such `/a/` uploads, never
  a social provider's picture or a URL set through the raw update-user call, so no account can make
  every viewer fetch an address it chose. The `Avatar` primitive takes `image` (a photo that fails to
  load falls back to the initials); it rides `Presence` (set at `join`, re-announced to the person's
  rooms on a change), `/api/me`, the session, canvas `people`, the share list and workspace members.
  Tests: `avatar.server.test.ts`, `avatarFace.test.tsx`.
- Onboarding questionnaire (`shared/onboarding.ts`, `server/accounts/routes/onboarding.ts`,
  `src/components/OnboardingSurvey.tsx`, `src/hooks/use-onboarding.ts`): two skippable questions
  an account is asked once, in a modal over whichever page it lands on first (sign-up opens the
  first canvas, so `CanvasPanels` mounts the hook as well as `Home`): who they are (`ONBOARDING_ROLES`: designer, engineer, vibe coder,
  founder or PM, marketer, exploring) and what they came to make first (`ONBOARDING_INTENTS`). Answers live in `onboarding_profiles` (one row per account, a skipped
  question null, migration `0045`) behind `GET` / `PUT /api/me/onboarding`; no row means Home
  asks, and closing the modal saves what is answered so nobody is asked twice. The server
  captures `onboarding_completed` (`role`, `intent`, `skipped_steps`, `updated`) with the same
  answers as `$set` person properties (`onboarding_role`, `onboarding_intent`), so cohorts are
  one PostHog filter. The answers change nothing else on Home: `src/lib/onboardingOptions.ts`
  holds the option lists and the labels Settings reads back. Settings → Your account → About you shows
  the answers as a line and reopens the same modal. Tests: `onboarding.test.ts` (parser, routing,
  the route), `onboardingSurvey.test.tsx` (the modal in happy-dom).
- Feedback from people (`shared/productFeedback.ts`, `server/accounts/routes/productFeedback.ts`, `src/lib/feedback.ts`,
  `src/components/FeedbackModal.tsx`): a signed-in person writes a short note (up to 2,000 characters)
  and `POST /api/product-feedback` emails it to `FEEDBACK_EMAIL` through `sendMail`, with the sender as
  Reply-To and the page they were on; nothing is stored, five notes an hour per account, PostHog gets
  `product_feedback_sent` (length and page, never the text). Unset `FEEDBACK_EMAIL`, `/api/me` carries
  `feedback: false` and no button shows. Entry points all call `openFeedback()`, shown by the one
  `FeedbackHost` in `App`: the rail's Feedback row, the account menu, the canvas Help menu and the
  `feedback` action (main menu, ⌘K). Agents have their own channel (Agent feedback, in [agents.md](agents.md)). Tests:
  `productFeedback.test.ts`.
- Outside a canvas room, `GET /api/me/events` (`server/http/userEvents.ts`, Server-Sent Events, one
  stream per tab) pings a user's open pages with `{ type: 'canvases' }` when a canvas or workspace
  membership adds or removes them (the workspace pings come from `addMember`, `removeMember`,
  `acceptInvite` and `deleteWorkspace` themselves). Home (`src/hooks/use-user-events.ts`) refetches
  on each ping and every time the stream opens, dropping a response older than one already shown.
  Inviting someone to a canvas also emails them once (`server/workspaces/canvasShares.ts`, SMTP only). Tests:
  `canvasShares.test.ts`, `userEvents.server.test.ts`.

## Plans

- Plans and the way to Pro (`shared/billing.ts`, `server/workspaces/entitlements.ts`, `src/lib/upgrade.ts`,
  `src/lib/planFeatures.ts`, `src/components/PlanCards.tsx`): the paid plan is sold as Pro (its id
  stays `team`: Stripe metadata, `workspace_subscriptions` and `/api/me` carry it); plan copy lives in the
  `plans` catalog, the import/export lines in `tools`. Pro still lives in a workspace,
  and its perks follow the person (a member of a live paid workspace, `planFor`) or the canvas (in
  one): uploads up to 100 MB on Pro and 25 MB on Free (`uploadCap` covers browser uploads, the `/u/`
  ticket and MCP `upload_asset`). Imports and generated images keep a separate 5 MB cap
  (`MAX_ASSET_BYTES`). Pro also lets font libraries grow past
  `FREE_FONT_FAMILIES` (2; a new family over it is a 402 `{ upgrade: 'fonts' }`, more faces of a family
  already there always pass). Billing off, nothing is limited. `/api/me` carries `billing`; with it on
  and the account on Free, the rail shows "Upgrade to Pro", the account menu an Upgrade item (Pro
  gets Priority support, `PRIORITY_SUPPORT`), Settings → Plan the current plan and the full
  comparison, the canvas Help menu and ⌘K an `upgrade` action, and `?upgrade` on any URL opens it.
  All of them call `openUpgrade({ source })` (`upgrade_opened` in PostHog), which the one
  `UpgradeHost` in `App` shows as `UpgradeModal` with no workspace: it pays for the person's unpaid
  workspace, or names a new one that checkout creates, or says which workspace they are on Pro
  through. Its name is a placeholder (`plans.defaultWorkspaceName`): when checkout comes back paid the
  Workspace page asks for the real one once (`NameWorkspaceModal`, a per-browser note from
  `noteNameAfterCheckout`). Seats are a minimum (`workspaces.seats_bought`, migration 0060): the owner
  picks them at checkout (`SeatStepper`) or on the billing pane (`PUT /api/workspaces/:id/billing/seats`),
  and Stripe bills `billedSeats` = the larger of seats bought and members, so invites fill bought seats
  first. Checkout (`createCheckout` in `server/workspaces/billing.ts`) requires a billing address and offers a tax id
  field to business buyers, and saves both onto the Stripe customer for later invoices and the portal. "Team API keys for CLI and CI" is listed as Soon: not built. Tests: `planLimits.server.test.ts`,
  `upgradeModal.test.tsx`.
- What needs a live plan: making a canvas in a workspace, moving or copying one in, adding or inviting people, and
  publishing or using its component library ([component-libraries.md](component-libraries.md)). A plan is live while it
  is `active`, `trialing` or `past_due`, since Stripe is still retrying the card then, and every workspace counts as
  live with billing off (`workspaceActive`). Without one the answer is
  402 `{ error: 'workspace_plan_required', workspaceId, message }`, which the client turns into `UpgradeModal` for that
  workspace (`paywalledWorkspace` in `src/lib/api.ts`). Canvases already there are read and edited as before. A new
  workspace starts without a plan, so Home opens the plan picker as soon as it is made.
- What a workspace pays for (`server/workspaces/workspaceBilling.ts`) is in three tables. `stripe_customers` and
  `stripe_subscriptions` copy what Stripe says. `workspace_subscriptions` has a row for each plan a workspace has had:
  one per Stripe subscription, or one given by hand, which has no `stripe_subscription_id` and lasts until the row is
  deleted (`insert into workspace_subscriptions (workspace_id, plan, granted_by, created_at) values (…, 'team', …)`,
  the time in ms). A live one counts before one that ended, and one on Stripe before one given by hand. The billing
  columns of `workspaces` other than `seats_bought` are neither read nor written; they go in a later release.
  Without `STRIPE_SECRET_KEY` billing is off and none of this is needed; when somebody pays through Stripe all the
  same, the server reports it at start (`billing.key_missing`).
  Everything that asks for a plan reads it from Postgres (`readBilling`, `workspaceActive`, `planFor`), so a plan
  changed there counts from the next request, and every change goes through `changeBilling`: one transaction with the
  workspace's row locked, awaited before anything answers. A
  write that fails changes nothing and answers 503 `not_saved`; the webhook answers 500, so Stripe sends the event
  again. The plan a canvas's libraries go by is held with its workspace's folders
  ([components-and-tokens.md](components-and-tokens.md)).
  - Pro is $20 a seat a month or $192 a seat a year, and Enterprise is by contact. Shown prices are in
    `shared/billing.ts`; the ones charged are the Stripe prices named by `STRIPE_PRICE_TEAM_MONTHLY` and
    `STRIPE_PRICE_TEAM_YEARLY`, which `scripts/stripe-setup.mjs` creates. Doop sets up no trial.
  - The owner alone pays: checkout, seats and the portal (`POST /api/workspaces/:id/billing/checkout` and `…/portal`).
    A checkout while a Stripe plan is live is a 409, since it would bill twice. Stripe's own portal has the cards,
    invoices, cancelling and the switch between monthly and yearly.
  - Stripe returns to `/w/:id?checkout=success&session_id=…`, and the page posts `billing/sync { sessionId }` (admins
    too) to store the plan at once, so local development needs no webhook tunnel.
  - `POST /stripe/webhook` is outside the session gate and reads the raw body, which `STRIPE_WEBHOOK_SECRET` signs: 501
    unconfigured, 400 for a bad signature. It takes `checkout.session.completed` and `customer.subscription.created`,
    `.updated` and `.deleted`, and finds the workspace by `metadata.workspaceId`.
  - Stripe's statuses fold into five (`workspaceStatusFrom`): `unpaid` reads as `past_due`, `incomplete_expired` as
    `canceled`, and `incomplete` and `paused` as `inactive`.
  - Someone joining or leaving changes the billed seats in the background (`reconcileSeats`), so a failure at Stripe
    never fails the invite. An added seat is invoiced at once, a removed one is a credit on the next invoice
    (`syncSeats`).
  - Checkout stores the Stripe customer and the seats before it opens. `createCustomer` sends an idempotency key made
    from the workspace id, email and name, so asking again (a write that failed, two checkouts at once) gives the same
    customer, and a rename asks for a new one. Two open checkouts can both be paid; the one bought first is then
    cancelled (below).
  - A seat change asks Stripe first and writes the row second (`chooseSeats`): a refusal (502) leaves the old number in
    the row, and a row that cannot be written gives Stripe its old quantity back. If the server stops between the two,
    or Stripe cannot be given its quantity back (`billing.seats_put_back` in the error reports), Stripe bills the new
    number until the owner tries again or the next member change sets it to what the row says.
  - Stripe is the truth. A webhook event only says which subscription to look at: what is stored is what Stripe answers
    for it then (`readSubscription`), so late or reordered events do no harm. The post-checkout sync does the same
    (`applySubscription`), one at a time per workspace, together with seat changes. When another server stored one
    between the question and the write (a row's `xmin` changed), nothing is stored and Stripe's next delivery asks again.
  - Of two live subscriptions of a workspace the one bought last stays. The other is cancelled before either is stored:
    if Stripe refuses that, the webhook answers 500 and the event's next delivery tries again.
  - Deleting a workspace first closes its open checkout pages and cancels every Stripe subscription it has
    (`endSubscriptions`). If Stripe refuses either, the workspace stays.
  - Tests: `workspaceBilling.test.ts` (the reads, and the copy of the old columns), `billing.server.test.ts`, with Stripe's API stood in for on the same machine (`tests/stripeStandIn.ts`, through
    `STRIPE_API_URL`), and `billingCheckout.test.ts`.
