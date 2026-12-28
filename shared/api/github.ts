import { z } from 'zod'
import type { GithubImportRunner, RepoScreenRef } from '../types.ts'
import { anyText, checkedByWrite, orIgnored } from './fields.ts'
import { json, sent, type RouteTable } from './route.ts'

/* A GitHub repository as something to import from: connected through the GitHub App or with a
   pasted token, then read for what there is to pick. A connection is a standing credential, so
   it is for the canvas's owner and invited members. */

/** A GitHub repo connected as an import source. The server keeps the token;
 *  clients only ever see connection metadata. */
export interface GithubConnectionInfo {
  id: string
  canvasId: string
  repo: string
  branch: string
  createdAt: number
  lastSyncedAt: number | null
  /** how the connection authenticates: the GitHub App, or a pasted token */
  via: 'app' | 'token'
  /** frames on the canvas imported through this connection */
  frames: number
}

/** A repository the GitHub App may read for this person. */
export interface InstallationRepo {
  fullName: string
  private: boolean
}

/** Something in the repository to import. */
export interface RepoScreen extends RepoScreenRef {
  /** its route has parameters in it, so there is no one page to show */
  dynamic: boolean
}

export interface RepoManifest {
  connection: Omit<GithubConnectionInfo, 'frames'>
  framework: string | null
  screens: RepoScreen[]
  /** there is more in the repository than was read */
  truncated: boolean
}

/** An import queues board cards — nothing lands on the canvas until the
 *  Doop Agent finishes each one. `rejected` lists selections the server no
 *  longer finds in the repo manifest. */
export interface GithubImportResult {
  cards: string[]
  rejected: string[]
  /** who carries the cards out */
  runner: GithubImportRunner
  /** cards that were waiting for their own agent, now the Doop Agent's */
  handedOver?: number
}

export const githubRoutes = {
  'GET /api/canvases/:id/github': { answer: json<GithubConnectionInfo[]>() },
  'POST /api/canvases/:id/github': {
    body: z.object({
      repo: anyText,
      token: orIgnored(z.string()),
      /** from the GitHub App's round trip, in place of a token */
      pass: orIgnored(z.string()),
      /** the repository's default branch without it */
      branch: orIgnored(z.string()),
    }),
    answer: json<GithubConnectionInfo>(),
  },
  'DELETE /api/canvases/:id/github/:connId': { answer: json<{ ok: true }>() },
  'POST /api/canvases/:id/github/:connId/analyze': { answer: json<RepoManifest>() },
  'POST /api/canvases/:id/github/:connId/import': {
    body: z.object({
      /** as the repository was read last: what it no longer holds is answered as `rejected` */
      screens: orIgnored(
        z.array(checkedByWrite(z.object({ kind: z.string(), route: z.string(), sourcePath: z.string() }))),
      ),
      /** its colors, type and components too, unless this is false */
      design_system: z.preprocess((sent: boolean | undefined) => sent !== false, z.boolean().default(true)),
    }),
    answer: json<GithubImportResult>(),
  },

  /** the GitHub App this server connects through, when it has one */
  'GET /api/github/app': { answer: json<{ enabled: boolean; slug: string }>() },
  /** where to go to connect: the person says on GitHub which repositories Doop may read */
  'POST /api/canvases/:id/github/app/start': { answer: json<{ url: string }>() },
  /** straight on to GitHub's page for adding repositories, from the picker */
  'GET /api/canvases/:id/github/app/install': { answer: sent('text/html') },
  /** where GitHub sends the browser back to: on to the canvas, with a pass for what was allowed */
  'GET /api/github/app/setup': {
    query: z.object({ state: anyText, code: anyText, installation_id: anyText }),
    answer: sent('text/html'),
  },
  'GET /api/canvases/:id/github/app/repos': {
    query: z.object({ pass: anyText }),
    answer: json<InstallationRepo[]>(),
  },
} satisfies RouteTable
