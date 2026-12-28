import type express from 'express'
import { store } from '../store.ts'
import * as actions from '../actions.ts'
import { captureFeature, captureTokenResults } from '../../ops/featureEvents.ts'
import {
  tokensCss,
  tokensMarkdown,
  tokensTailwind,
  type TokenEdit,
  type TokenResult,
} from '../../../shared/designTokens.ts'
import * as persist from '../../db/persist.ts'
import { runCanvasWrite, type CanvasWriteResults } from '../canvasWrites.ts'
import { userActor, requireCanvas } from '../../http/middleware/canvasAccess.ts'
import { loadCanvas, loadCanvasContent } from '../../http/middleware/canvasLoading.ts'

export function mountDesignRoutes(app: express.Express): void {
  /* upsert a named design doc; empty markdown deletes it (same permission
     model as rename: any signed-in user with access) */
  /* doc history, newest first — '' markdown rows mark deletions */
  app.get('/api/canvases/:id/guidelines/:name/history', loadCanvas, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.id, 'view'))) return
    const rows = await persist.listGuidelineVersions(req.params.id, req.params.name.toLowerCase())
    res.json(rows.map((v) => ({ markdown: v.markdown, savedAt: v.savedAt, savedBy: v.savedBy })))
  })

  /* design tokens (shared/designTokens.ts): the canvas's CSS custom properties.
     `?format=css|tailwind|md` exports them for a codebase; the default is JSON. */
  app.get('/api/canvases/:id/tokens', loadCanvas, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.id, 'view'))) return
    const tokens = store.getTokens(req.params.id)
    const themes = store.getTokenThemes(req.params.id)
    switch (req.query.format) {
      case 'css':
        return res.type('text/css').send(tokensCss(tokens, themes))
      case 'tailwind':
        return res.type('text/css').send(tokensTailwind(tokens, themes))
      case 'md':
        return res.type('text/markdown').send(tokensMarkdown(tokens, themes))
      default:
        return res.json(tokens)
    }
  })

  /* the token themes (light, dark, …), in display order; a theme that leaves takes its values along */
  app.put('/api/canvases/:id/token-themes', loadCanvas, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.id, 'edit'))) return
    let set: CanvasWriteResults['set-token-themes']
    try {
      set = await runCanvasWrite(req.params.id, {
        type: 'set-token-themes',
        themes: req.body?.themes,
        renames: req.body?.renames,
        actor: userActor(req),
      })
    } catch (e) {
      /* only a refusal of the list itself; anything else is the request's failure (a work
         budget's 422, the error handlers), with its writes undone */
      if (e instanceof actions.TokenThemesError) return res.status(400).json({ error: e.message })
      throw e
    }
    if (!set) return res.status(404).json({ error: 'not found' })
    captureFeature(req.user!.id, 'token_themes_set', 'ui', {
      canvas_id: req.params.id,
      theme_count: set.themes.length,
    })
    res.json({ themes: set.themes, tokens: set.tokens })
  })

  app.post('/api/canvases/:id/tokens', loadCanvas, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.id, 'edit'))) return
    const inputs = Array.isArray(req.body?.tokens) ? req.body.tokens : [req.body]
    if (inputs.length > 200) return res.status(400).json({ error: 'at most 200 tokens per request' })
    const written = await runCanvasWrite(req.params.id, {
      type: 'create-tokens',
      tokens: inputs,
      actor: userActor(req),
    })
    if (!written) return res.status(404).json({ error: 'not found' })
    captureTokenResults(req.user!.id, req.params.id, 'ui', written.results)
    res.json({ results: written.results, tokens: written.tokens })
  })

  /** One token by name changed, renamed (newName) or deleted, answered with what the write left. */
  function tokenEditRoute(
    edit: (req: express.Request<{ id: string; name: string }>) => TokenEdit,
    answer: (result: TokenResult | undefined) => Record<string, unknown>,
  ): express.RequestHandler<{ id: string; name: string }> {
    return async (req, res) => {
      if (!(await requireCanvas(req, res, req.params.id, 'edit'))) return
      const written = await runCanvasWrite(req.params.id, {
        type: 'set-tokens',
        edits: [edit(req)],
        actor: userActor(req),
      })
      if (!written) return res.status(404).json({ error: 'not found' })
      captureTokenResults(req.user!.id, req.params.id, 'ui', written.results)
      const [result] = written.results
      if (result?.result === 'error') return res.status(400).json({ error: result.message })
      res.json({ ...answer(result), tokens: written.tokens })
    }
  }

  /* change, rename (newName) or delete (delete: true) one token by name */
  app.put(
    '/api/canvases/:id/tokens/:name',
    loadCanvas,
    tokenEditRoute(
      (req) => ({ ...(typeof req.body === 'object' && req.body !== null ? req.body : {}), name: req.params.name }),
      (result) => ({ result }),
    ),
  )

  app.delete(
    '/api/canvases/:id/tokens/:name',
    loadCanvas,
    tokenEditRoute(
      (req) => ({ name: req.params.name, delete: true }),
      () => ({ ok: true }),
    ),
  )

  /* the styleguide: the canvas's tokens and its guidelines as one markdown
     document — what a coding agent pulls into a repo as its DESIGN.md */
  app.get('/api/canvases/:id/styleguide.md', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'view')
    if (!canvas) return
    const tokens = store.getTokens(req.params.id)
    const themes = store.getTokenThemes(req.params.id)
    const docs = store.getGuidelines(req.params.id)
    const parts = [
      `# ${canvas.name} — styleguide`,
      ...(tokens.length
        ? [
            `## Design tokens\n\nUse these as CSS custom properties (\`var(--name)\`); the Tailwind v4 \`@theme\` block and plain CSS are at \`/api/canvases/${canvas.id}/tokens?format=tailwind|css\`.`,
            tokensMarkdown(tokens, themes),
            '```css\n' + tokensCss(tokens, themes) + '\n```',
          ]
        : []),
      ...docs.map((d) => `## ${actions.guidelineTitle(d)}\n\n${d.markdown}`),
    ]
    res.type('text/markdown').send(parts.join('\n\n') + '\n')
  })

  app.put('/api/canvases/:id/guidelines/:name', loadCanvas, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.id, 'edit'))) return
    const actor = userActor(req)
    const { markdown, x, y, title } = req.body ?? {}
    /* no markdown = metadata patch (position/title): content and history untouched */
    if (markdown === undefined) {
      const patch = {
        ...(x !== undefined || y !== undefined ? { x: Number(x), y: Number(y) } : {}),
        ...(typeof title === 'string' ? { title } : {}),
      }
      if (!actions.patchGuideline(req.params.id, req.params.name, patch, actor))
        return res.status(404).json({ error: 'not found' })
      return res.json({ ok: true })
    }
    try {
      const pos = typeof x === 'number' && typeof y === 'number' ? { x, y } : undefined
      const doc = actions.setGuideline(
        req.params.id,
        req.params.name,
        String(markdown ?? ''),
        actor,
        pos,
        typeof title === 'string' ? title : undefined,
      )
      if (doc === undefined) return res.status(404).json({ error: 'not found' })
      res.json(doc ? { ok: true, doc } : { ok: true, deleted: true })
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'invalid doc' })
    }
  })

  app.put('/api/canvases/:id/decision-capture', loadCanvasContent, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.id, 'edit'))) return
    const enabled = req.body?.enabled
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be a boolean' })
    if (!actions.setDecisionCapture(req.params.id, enabled)) return res.status(404).json({ error: 'canvas not found' })
    res.json({ enabled })
  })

  app.delete('/api/canvases/:id/decisions/:decisionId', loadCanvasContent, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.id, 'edit'))) return
    if (!actions.deleteDecision(req.params.id, req.params.decisionId, userActor(req)))
      return res.status(404).json({ error: 'decision not found' })
    res.json({ ok: true })
  })

  app.post('/api/canvases/:id/proposals/:pid', loadCanvas, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.id, 'edit'))) return
    const actor = userActor(req)
    const proposal = actions.resolveProposal(req.params.id, req.params.pid, !!req.body?.accept, actor)
    if (!proposal) return res.status(404).json({ error: 'proposal not found' })
    res.json(proposal)
  })
}
