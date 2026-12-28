import type express from 'express'
import { tokensCss, tokensMarkdown, tokensTailwind, type TokenEdit } from '../../../shared/designTokens.ts'
import type { Actor, Canvas } from '../../../shared/types.ts'
import * as actions from '../actions.ts'
import { Refusal, SENT, refuse, routesOn } from '../../http/apiRoute.ts'
import { runCanvasWrite } from '../canvasWrites.ts'
import * as persist from '../../db/persist.ts'
import { captureFeature, captureTokenResults } from '../../ops/featureEvents.ts'
import { loadCanvas, loadCanvasContent } from '../../http/middleware/canvasLoading.ts'
import { canvas } from '../../http/middleware/gates.ts'
import { store } from '../store.ts'
import { messageOf } from '../../http/http.ts'

const viewer = canvas('view', loadCanvas)
const editor = canvas('edit', loadCanvas)

/** One token changed, renamed or deleted by name: what the write left, or why it was refused. */
async function editToken(
  { canvas, actor, user }: { canvas: Canvas; actor: Actor; user: { id: string } },
  edit: TokenEdit,
) {
  const written = await runCanvasWrite(canvas.id, { type: 'set-tokens', edits: [edit], actor })
  if (!written) return refuse(404, 'not found')
  captureTokenResults(user.id, canvas.id, 'ui', written.results)
  const result = written.results[0]!
  return result.result === 'error' ? refuse(400, result.message) : { result, tokens: written.tokens }
}

export function mountDesignRoutes(app: express.Express): void {
  const on = routesOn(app)

  on('GET /api/canvases/:id/guidelines/:name/history', viewer, async ({ canvas, params }) => {
    const rows = await persist.listGuidelineVersions(canvas.id, params.name.toLowerCase())
    return rows.map(({ markdown, savedAt, savedBy }) => ({ markdown, savedAt, savedBy }))
  })

  on('GET /api/canvases/:id/tokens', viewer, ({ canvas, query, res }) => {
    const tokens = store.getTokens(canvas.id)
    const themes = store.getTokenThemes(canvas.id)
    if (!query.format) return tokens
    const text = { css: tokensCss, tailwind: tokensTailwind, md: tokensMarkdown }[query.format](tokens, themes)
    res.type(query.format === 'md' ? 'text/markdown' : 'text/css').send(text)
    return SENT
  })

  on('PUT /api/canvases/:id/token-themes', editor, async ({ canvas, body, actor, user }) => {
    try {
      const { themes, renames } = body
      const set = await runCanvasWrite(canvas.id, { type: 'set-token-themes', themes, renames, actor })
      if (!set) return refuse(404, 'not found')
      captureFeature(user.id, 'token_themes_set', 'ui', { canvas_id: canvas.id, theme_count: set.themes.length })
      return { themes: set.themes, tokens: set.tokens }
    } catch (e) {
      /* only a refusal of the list itself; anything else is the request's failure (a work
         budget's 422, the error handlers), with its writes undone */
      if (e instanceof actions.TokenThemesError) return refuse(400, e.message)
      throw e
    }
  })

  on('POST /api/canvases/:id/tokens', editor, async ({ canvas, body, actor, user }) => {
    const written = await runCanvasWrite(canvas.id, { type: 'create-tokens', tokens: body.tokens, actor })
    if (!written) return refuse(404, 'not found')
    captureTokenResults(user.id, canvas.id, 'ui', written.results)
    return { results: written.results, tokens: written.tokens }
  })

  on('PUT /api/canvases/:id/tokens/:name', editor, (request) =>
    editToken(request, { ...request.body, name: request.params.name }),
  )

  on('DELETE /api/canvases/:id/tokens/:name', editor, async (request) => {
    const edited = await editToken(request, { name: request.params.name, delete: true })
    return edited instanceof Refusal ? edited : { ok: true, tokens: edited.tokens }
  })

  on('GET /api/canvases/:id/styleguide.md', viewer, ({ canvas, res }) => {
    const tokens = store.getTokens(canvas.id)
    const themes = store.getTokenThemes(canvas.id)
    const parts = [
      `# ${canvas.name} — styleguide`,
      ...(tokens.length
        ? [
            `## Design tokens\n\nUse these as CSS custom properties (\`var(--name)\`); the Tailwind v4 \`@theme\` block and plain CSS are at \`/api/canvases/${canvas.id}/tokens?format=tailwind|css\`.`,
            tokensMarkdown(tokens, themes),
            '```css\n' + tokensCss(tokens, themes) + '\n```',
          ]
        : []),
      ...store.getGuidelines(canvas.id).map((d) => `## ${actions.guidelineTitle(d)}\n\n${d.markdown}`),
    ]
    res.type('text/markdown').send(parts.join('\n\n') + '\n')
    return SENT
  })

  on('PUT /api/canvases/:id/guidelines/:name', editor, ({ canvas, params, body, actor }) => {
    const { markdown, title, x, y } = body
    if (markdown === undefined) {
      const patched = actions.patchGuideline(canvas.id, params.name, { title, x, y }, actor)
      return patched ? { ok: true } : refuse(404, 'not found')
    }
    try {
      const pos = x !== undefined && y !== undefined ? { x, y } : undefined
      const doc = actions.setGuideline(canvas.id, params.name, markdown, actor, pos, title)
      if (doc === undefined) return refuse(404, 'not found')
      return doc ? { ok: true, doc } : { ok: true, deleted: true }
    } catch (e) {
      return refuse(400, messageOf(e, 'invalid doc'))
    }
  })

  on('PUT /api/canvases/:id/decision-capture', canvas('edit', loadCanvasContent), ({ canvas, body: { enabled } }) =>
    actions.setDecisionCapture(canvas.id, enabled) ? { enabled } : refuse(404, 'canvas not found'),
  )

  on('DELETE /api/canvases/:id/decisions/:decisionId', canvas('edit', loadCanvasContent), ({ canvas, params, actor }) =>
    actions.deleteDecision(canvas.id, params.decisionId, actor) ? { ok: true } : refuse(404, 'decision not found'),
  )

  on('POST /api/canvases/:id/proposals/:pid', editor, ({ canvas, params, body, actor }) => {
    return actions.resolveProposal(canvas.id, params.pid, body.accept, actor) ?? refuse(404, 'proposal not found')
  })
}
