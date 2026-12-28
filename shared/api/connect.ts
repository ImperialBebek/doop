import { z } from 'zod'
import { parseCliConnect } from '../cliConnect.ts'
import { editorRedirect } from '../editorConnect.ts'
import { orIgnored, readBy, worded } from './fields.ts'
import { json, nothing, type RouteTable } from './route.ts'

/* Letting a program into the account, from the page it opened in the browser: the doop CLI
   (shared/cliConnect.ts), a code editor (shared/editorConnect.ts), or an agent over MCP
   (server/accounts/mcpOAuth.ts). The programs themselves call routes outside /api. */

/** The code a terminal shows and a person types. Several wrong ones in a row are refused with a 429. */
const typedCode = z.object({ user_code: orIgnored(z.string()) })

export const connectRoutes = {
  /** answers where to go to hand the CLI its code, or the code to paste when it is not listening */
  'POST /api/cli/connect': {
    body: readBy(
      (sent) => parseCliConnect(sent as object) ?? 'this link is not from the doop CLI',
      z.object({ state: z.string(), challenge: z.string(), name: z.string(), port: z.number().optional() }),
    ),
    answer: json<{ url: string } | { code: string }>(),
  },
  /** the machine that is waiting with this code */
  'POST /api/cli/device/check': { body: typedCode, answer: json<{ name: string }>() },
  'POST /api/cli/device/approve': { body: typedCode, answer: nothing },
  'POST /api/cli/device/deny': { body: typedCode, answer: nothing },

  'POST /api/editor/connect': {
    body: worded(
      'this link is not from a Doop editor extension',
      z.object({
        redirect: z.string().refine((url) => editorRedirect(url) !== null),
        state: z.string().regex(/^[0-9a-f]{32}$/),
      }),
    ),
    answer: json<{ url: string; editor: string }>(),
  },

  /** the agent a consent page asks about. `oauth_query` is that page's own query, which the server
   *  signed: a 404 once it has expired */
  'GET /api/mcp-consent': {
    query: z.object({ oauth_query: orIgnored(z.string()) }),
    answer: json<{ name: string }>(),
  },
  'POST /api/mcp-consent': {
    body: z.object({ accept: z.boolean('Choose whether to connect.'), oauth_query: orIgnored(z.string()) }),
    answer: json<{ redirectURI: string }>(),
  },
} satisfies RouteTable
