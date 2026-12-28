import { env } from './env.ts'
import http from 'node:http'
import { startLiveActivityDelivery } from './integrations/liveActivities.ts'
import * as imageDescriptions from './assets/imageDescriptions.ts'
import { reportError } from './ops/errorReports.ts'
import { extensions } from './extensions.ts'
import { startAccessChecks } from './realtime/access.ts'
import { broadcast } from './realtime/broadcast.ts'
import { startRoomEviction } from './realtime/pages.ts'
import { startPresenceExpiry } from './realtime/presence.ts'
import { attachRealtime } from './realtime/server.ts'
import { installShutdown } from './shutdown.ts'
import { createApp, mountFallbacks } from './app.ts'
import { bootstrap, reportAgentConfig } from './bootstrap.ts'
import { wireServices } from './wiring.ts'
import { startBackfills, startBackgroundJobs } from './background.ts'

const PORT = env.PORT
const HOST = env.HOST

const data = await bootstrap()

/* image descriptions for agents: recover the backlog and listen for new assets. */
void imageDescriptions.startImageDescriptions(broadcast)

/* One stray rejection must never take down the multiplayer server: Node's
   default is to exit, which turned a single aborted analytics upload into
   sitewide 502s (2026-08-20). Log loudly instead — a real bug shows up here
   as a stack trace, not an outage. */
process.on('unhandledRejection', (reason) => {
  reportError(reason, { where: 'process.unhandled_rejection', handled: false })
})

const shutdown = installShutdown()

startAccessChecks()
startPresenceExpiry()
wireServices()

const app = createApp(shutdown.trackRequests)
startLiveActivityDelivery()
const DESKTOP_UPDATE_FEED = 'https://github.com/doop-design/doop/releases/download/desktop-updates/latest.json'
/* the official desktop shell's update feed (tauri.conf.json `plugins.updater`):
     desktop-release.yml keeps the newest latest.json on one fixed release, and
     this indirection lets the feed move without shipping a new shell */
app.get('/desktop/latest.json', (_req, res) => {
  res.set('Cache-Control', 'no-cache').redirect(302, DESKTOP_UPDATE_FEED)
})
for (const extension of extensions) await extension.mountAppRoutes?.(app)
mountFallbacks(app)

const server = http.createServer(app)
const wss = attachRealtime(server)
shutdown.attach(server, wss)

server.listen({ port: PORT, host: HOST }, () => {
  const displayHost = HOST?.includes(':') ? `[${HOST}]` : (HOST ?? 'localhost')
  console.log(`⟡ doop server     http://${displayHost}:${PORT}`)
  startRoomEviction()
  startBackfills(data)
  console.log(`⟡ mcp endpoint      http://localhost:${PORT}/mcp`)
  console.log(`⟡ websocket         ws://localhost:${PORT}/ws`)
  reportAgentConfig()
  startBackgroundJobs(() => wss.clients.size)
})
