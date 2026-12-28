#!/usr/bin/env node
/**
 * server/ went from one flat folder to one folder per area. The commit of that move is what this script makes of main,
 * so a branch started before it can run the same script on its own files and then meets main without a conflict in every
 * import it touched:
 *
 *   git fetch origin
 *   git show origin/main:scripts/move-server-files.mjs > /tmp/move.mjs
 *   node /tmp/move.mjs            one merge commit: main up to the move, with this branch's changes in the new folders
 *   git merge origin/main         whatever main has got since, as usual
 *
 * In a fork, fetch this repository under a name of its own and give it: `node /tmp/move.mjs upstream/main`.
 *
 * `--here` only moves and rewrites the files of this checkout, and commits nothing. It takes files that are not in the
 * tables below too, `node /tmp/move.mjs --here server/new.ts=canvas/frames`, and it can be run again: what is in its
 * place stays there. In addons/ it rewrites the paths of the core's files.
 *
 * It renames files, rewrites the paths that name them (imports, and paths written out in docs, comments and config) and
 * formats what it changed. Delete it once no open branch is older than the move.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'

/** area -> the files of server/ itself that moved into it (`.ts` where no ending is given) */
const AREAS = {
  accounts: `
    accountDeletion agentKeys auth avatars emailChange featureFlags instanceSettings mcpConnections mcpOAuth
    mcpTokens notificationPrefs onboardingProfiles`,
  agents: `
    agentDocuments agentFeedback agentPropertyEdits agentToolShapes canvasOverview changeChecks chatgptApp
    componentTools existingStyle frameFit frameReview glassray guardedBatch guide imageGen imagePrefs imageSearch
    inspiration mcp prototypeTools resident residentFrames runFailure sharedToolHandlers toolLoads website`,
  assets: `
    assets backgrounds backgrounds.json canvasFontUpload fontFile fontLibrary fonts hostedCopies icoImage iconProxy
    imageDescriptionPrefs imageDescriptions photoProxy storage`,
  canvas: `
    actions canvasBackend canvasContent canvasJson canvasJsonWorker canvasLifecycle canvasMoves canvasPeople
    canvasPlacement canvasRows canvasWrites commentNotifications communityOrigins demo distill events ownChange
    pageTools postgresBackend prototypeIndex prototypeWorker seed store workBudget`,
  'canvas/actor': `
    actorBackend actorBrowserEdits actorCanvases actorCanvasRegistry actorClient actorContent actorDryRun
    actorEditSettings actorFrames actorHost actorHostCommands actorLoad actorRefs actorRender actorRenderWorker
    actorWriters`,
  'canvas/components': `
    communityComponents componentActions componentCandidates componentCommandStore componentCss componentEngine
    componentLibrary componentPlacements componentRenderReports components componentUsage instanceInspection
    libraryAttachment libraryUpdates reuseNotes tokenImpact tokenRestyle tokenState`,
  'canvas/frames': `
    authoredCss browserSource browserSourceWorker canvasFaces compactFrameWorker compactResident frameAssets
    frameComponents frameCompose frameCopies frameEdit frameElement frameHtml frameInstances frameMaps frameOutlines
    framePatch frameRead frameRest frameRestore frameSchemas frameSnapshot frameStream frameThread frameViews
    inlineData legacyFrames legacyRestyleWorker pageFrameWorker propagation propagationRender propagationThread
    propagationWorker propertyCommit propertySourceWorker roomFrames serverPropertyEdit storedText styleVersion
    syncMarker viewDigest workerDocument workerOperation writeOut writeOutGuard writeOutWorker`,
  db: 'secretBackfill',
  'db/writes': 'commitQueue journal notSaved',
  http: 'http rateLimit userEvents validated zodWording',
  imports: 'contextDev cssPrune importer ingest webpageImport websiteAccess',
  integrations: `
    apns automationPullError automations github githubApp githubRecon liveActivities meta oauthStartError webhooks`,
  lib: 'chunks defaultHeaders limits links publicUrl renderLimits retryLater writeRefusal',
  models: `
    agentDefaults agentModel agentRunners chatCompletionsAgent cliAgentPreferences customProviderFetch
    customProviders geminiCloudRuns geminiCloudWorker geminiCloudWorkerMain localAgentPreferences localAgentRuns
    modelAccounts modelCatalog modelTurnRetry openaiAgent`,
  ops: `
    analytics errorReports featureEvents gcPauses heapJumps mailer memoryLog secretBox stallWatchdog
    stallWatcher.mjs`,
  render: `
    cmykProfile componentPreview componentThumbnails layerExport pdfExport previews printExport quickScreenshot
    renderBrowser renderFonts renderStore screenshot thumbs`,
  workspaces: `
    access accessReads allowance billing canvasShares chargedWork customAgents entitlements folders skills
    workspaces`,
}

/** area -> the files that moved into its routes/, `old:new` where the name changed too */
const ROUTES = {
  accounts: 'admin routes/auth cliConnect editorConnect routes/me notifications onboarding productFeedback',
  agents: 'agentApi routes/agentSettings routes/mcp',
  assets: 'routes/assets fontRoutes:fonts',
  canvas: `
    routes/canvases routes/cards routes/comments community routes/components routes/designTokens routes/frames
    routes/frameViews routes/pages`,
  http: 'routes/static',
  imports: 'routes/imports routes/sync',
  integrations: 'routes/github integrations webhookRoutes:webhooks routes/webhooks:incomingWebhooks',
  models: 'geminiCloudMcp localAgent routes/modelAccounts',
  ops: 'routes/health routes/relay',
  render: 'routes/exports',
  workspaces: 'routes/canvasMembers customAgentRoutes:customAgents folderRoutes:folders skillRoutes:skills',
}

/** folders of server/ that moved whole */
const FOLDERS = {
  actions: 'canvas/actions',
  frameChange: 'canvas/frames/frameChange',
  linear: 'integrations/linear',
  mcp: 'agents/mcp',
  middleware: 'http/middleware',
  posthog: 'integrations/posthog',
  resident: 'agents/resident',
  slack: 'integrations/slack',
  storybook: 'integrations/storybook',
}

/** what server/ itself still holds: how the server starts, its settings and its list of extensions */
const STAYS = /^server\/(app|background|bootstrap|env|envOrigin|extensions|index|optional\w+|shutdown|wiring)\.ts$/

/** The files whose text may name a path. A migration that ran is never edited, nor what a release wrote. */
const TEXT = /(\.(ts|tsx|mts|cts|mjs|cjs|js|jsx|json|jsonc|ya?ml|md|html|toml|sh|example)|Dockerfile)$/
const LEFT_ALONE = /(^|\/)CHANGELOG\.md$|^server\/db\/migrations\/|^bun\.lock$/

const MOVED = new Map()
const words = (list) => list.trim().split(/\s+/)
for (const [area, names] of Object.entries(AREAS)) {
  for (const name of words(names)) {
    const file = name.includes('.') ? name : `${name}.ts`
    MOVED.set(`server/${file}`, `server/${area}/${file}`)
  }
}
for (const [area, names] of Object.entries(ROUTES)) {
  for (const name of words(names)) {
    const [from, to = posix.basename(from)] = name.split(':')
    MOVED.set(`server/${from}.ts`, `server/${area}/routes/${to}.ts`)
  }
}

/** Where a file of the repository is after the move. */
function moved(file) {
  const [, folder, rest] = /^server\/(\w+)\/(.+)$/.exec(file) ?? []
  return MOVED.get(file) ?? (FOLDERS[folder] ? `server/${FOLDERS[folder]}/${rest}` : file)
}

/** The same for a path as docs and comments write it, which may be a folder. */
function movedMention(path) {
  if (moved(path) !== path) return moved(path)
  const slash = path.endsWith('/') ? '/' : ''
  const folder = FOLDERS[path.slice('server/'.length, slash ? -1 : undefined)]
  // with no slash, `server/mcp` may as well be the file of that name
  return folder && (slash || !MOVED.has(`${path}.ts`)) ? `server/${folder}${slash}` : path
}

/** The text of `file` (its path before the move) with the paths in it leading to where the files are now. `known` says
 *  which files there are, `own` which of the paths it writes out are the checkout's own rather than the core's. */
function rewrite(file, text, known, own) {
  const here = moved(file)
  return (
    text
      // an import: a quoted path from this file, with or without its ending
      .replace(/(['"`])(\.{1,2}\/[^'"`\s$?#]*)([?#][^'"`\s]*)?\1/g, (all, quote, path, tail = '') => {
        const target = posix.join(posix.dirname(file), path)
        const ending = moved(target) === target && !known(target) ? '.ts' : ''
        const now = moved(target + ending)
        if (now === target + ending && (here === file || !known(now))) return all
        const from = posix.relative(posix.dirname(here), now.slice(0, now.length - ending.length))
        return quote + (from.startsWith('.') ? from : `./${from}`) + tail + quote
      })
      // a path from the root of the repository
      .replace(/(?<![\w-])server\/[\w/-]+(\.\w+)?/g, (path) => (own(path) ? path : movedMention(path)))
      // path.join(root, 'server', 'x.ts')
      .replace(/'server', '(\w+\.\w+)'/g, (all, name) => {
        const now = moved(`server/${name}`)
        return now === `server/${name}` ? all : `'${now.replaceAll('/', "', '")}'`
      })
  )
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 2 ** 28 }).trim()

/** Remove a folder and those in it, but for one that still holds a file nobody has placed. */
function removeEmpty(folder) {
  if (!existsSync(folder)) return
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) removeEmpty(join(folder, entry.name))
  }
  if (!readdirSync(folder).length) rmdirSync(folder)
}

/** Move and rewrite the files of the checkout at `dir`. */
function move(dir) {
  const files = git(dir, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0')
  const paths = new Set(files.map((file) => home + file))
  const known = (path) => paths.has(path)
  const own = (path) => home !== '' && paths.has(home + path)
  const texts = files
    .filter((file) => TEXT.test(file) && !LEFT_ALONE.test(file) && existsSync(join(dir, file)))
    .map((file) => ({ file, to: moved(home + file).slice(home.length), text: readFileSync(join(dir, file), 'utf8') }))
  const changed = []
  for (const { file, to, text } of texts) {
    const next = rewrite(home + file, text, known, own)
    if (next === text && to === file) continue
    if (next !== text) writeFileSync(join(dir, file), next)
    if (to !== file) {
      mkdirSync(join(dir, posix.dirname(to)), { recursive: true })
      renameSync(join(dir, file), join(dir, to))
    }
    changed.push(to)
  }
  for (const folder of [...Object.keys(FOLDERS), 'routes']) removeEmpty(join(dir, 'server', folder))
  /* a few at a time: Windows takes no command line with all of them */
  for (let i = 0; i < changed.length; i += 200) {
    const some = ['--no-error-on-unmatched-pattern', ...changed.slice(i, i + 200)]
    execFileSync(process.execPath, [oxfmt, ...some], { cwd: dir, stdio: 'ignore' })
  }
  return changed
}

/** Say which files are still in server/ itself, or in the routes/ it had, because this script does not know them. */
function report() {
  const loose = git(root, 'ls-files', '--cached', '--others', '--exclude-standard', 'server')
    .split('\n')
    .filter((file) => /^server\/([^/]+|routes\/.+)$/.test(file) && !STAYS.test(file) && existsSync(join(root, file)))
  for (const file of loose) console.log(`${file} is in no area yet. Give it one: --here ${file}=<area, or area/routes>`)
}

function stop(message) {
  console.error(message)
  process.exit(1)
}

/** Merge main's move into the branch checked out here. */
function cross(main) {
  const contains = (commit) =>
    spawnSync('git', ['merge-base', '--is-ancestor', commit, 'HEAD'], { cwd: root }).status === 0
  if (git(root, 'status', '--porcelain', '--untracked-files=no')) stop('Commit your changes first.')
  /* the commit that put a file where it is now, however the pull request of the move was merged */
  const theMove = git(root, 'log', '-1', '--diff-filter=A', '--format=%H', main, '--', 'server/canvas/store.ts')
  if (!theMove) stop(`${main} does not have the move. Fetch it first.`)
  if (contains(theMove)) stop('This branch has the move already.')
  const before = git(root, 'rev-parse', `${theMove}^`)
  if (!contains(before)) {
    console.log('Merging main as it was just before the move.')
    const merge = spawnSync('git', ['merge', '--no-edit', before], { cwd: root, stdio: 'inherit' })
    if (merge.status !== 0) stop('Resolve this merge and commit it, then run this script again.')
  }

  /* Both sides moved by this script, so what is left between them is what each of them changed. */
  const message = 'Merge main: server/ has one folder per area'
  const commit = (tree, ...parents) =>
    git(root, 'commit-tree', tree, '-m', message, ...parents.flatMap((parent) => ['-p', parent]))
  const place = mkdtempSync(join(tmpdir(), 'doop-move-'))
  const movedTree = (ref) => {
    git(place, 'checkout', '--quiet', '--detach', '--force', ref)
    move(place)
    git(place, 'add', '--all')
    return git(place, 'write-tree')
  }
  git(root, 'worktree', 'add', '--quiet', '--detach', place, before)
  let merged
  try {
    const base = commit(movedTree(before))
    const ours = commit(movedTree(git(root, 'rev-parse', 'HEAD')), base)
    const theirs = commit(`${theMove}^{tree}`, base)
    const args = ['merge-tree', '--write-tree', '--no-messages', '-z', ours, theirs]
    merged = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  } finally {
    git(root, 'worktree', 'remove', '--force', place)
    rmSync(place, { recursive: true, force: true })
  }
  if (merged.status !== 0 && merged.status !== 1) stop(`This needs git 2.38 or newer.\n${merged.stderr}`)
  const [tree, ...conflicts] = merged.stdout.split('\0').filter(Boolean)
  if (!conflicts.length) {
    git(root, 'merge', '--quiet', '--ff-only', commit(tree, 'HEAD', theMove))
    console.log(`Done: this branch has the move. Merge the rest of ${main} next, then run the type check.`)
    return
  }
  /* leave it as `git merge` leaves a conflict: marked files, unmerged entries, and a merge to commit */
  git(root, 'read-tree', '-m', '-u', 'HEAD', tree)
  const paths = [...new Set(conflicts.map((entry) => entry.split('\t')[1]))]
  const entries = [...paths.map((path) => `0 ${'0'.repeat(40)}\t${path}`), ...conflicts]
  execFileSync('git', ['update-index', '-z', '--index-info'], { cwd: root, input: entries.join('\0') + '\0' })
  const gitFile = (name) => git(root, 'rev-parse', '--path-format=absolute', '--git-path', name)
  writeFileSync(gitFile('MERGE_HEAD'), theMove + '\n')
  writeFileSync(gitFile('MERGE_MSG'), message + '\n')
  stop(`Both sides changed ${paths.join(', ')}. Resolve and commit as after any merge.`)
}

const args = process.argv.slice(2)
const root = git(process.cwd(), 'rev-parse', '--show-toplevel')
/** the add-ons import the core's files from their place at addons/ in its checkout */
const home = existsSync(join(root, 'server/index.ts')) ? '' : 'addons/'
const oxfmt = [root, join(root, '..')]
  .map((dir) => join(dir, 'node_modules/oxfmt/bin/oxfmt'))
  .find((file) => existsSync(file))
if (!oxfmt) stop('Run `bun install` first.')

if (args.includes('--here')) {
  for (const [file, area] of args.filter((arg) => arg.includes('=')).map((arg) => arg.split('='))) {
    MOVED.set(file, `server/${area}/${posix.basename(file)}`)
  }
  console.log(`${move(root).length} files changed.`)
} else if (home) stop('In addons/ use --here.')
else cross(args[0] ?? 'origin/main')
if (!home) report()
