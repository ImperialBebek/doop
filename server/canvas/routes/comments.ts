import type express from 'express'
import { mentionedRole } from '../../../shared/agents.ts'
import type { CanvasRole } from '../../../shared/canvasRole.ts'
import { canEditComment } from '../../../shared/comments.ts'
import { newElementId } from '../../../shared/elementId.ts'
import { hasPage } from '../../../shared/pages.ts'
import type { ResolvedMentions } from '../../../shared/personMentions.ts'
import type { Canvas, ElementComment } from '../../../shared/types.ts'
import { canEditCanvas } from '../../workspaces/access.ts'
import * as actions from '../actions.ts'
import { provided, refuse, routesOn } from '../../http/apiRoute.ts'
import { readCommentPeople, checkCommentRecipients, threadAuthorIds } from '../canvasPeople.ts'
import { runCanvasWrite } from '../canvasWrites.ts'
import { charged } from '../../workspaces/chargedWork.ts'
import * as persist from '../../db/persist.ts'
import { keep } from '../../db/writes/journal.ts'
import { loadCanvasContent } from '../../http/middleware/canvasLoading.ts'
import { admitTo, canvas, frame } from '../../http/middleware/gates.ts'

/** The comment in the path, for a caller whose role on its canvas allows `need`. */
const comment = (need: CanvasRole) => ({
  admit: async (req: express.Request<{ id: string }>, res: express.Response) => {
    const found = await persist.readComment(req.params.id)
    if (!found) return refuse(404, 'comment not found')
    const admitted = await admitTo(req, res, found.canvasId, need)
    return admitted && { ...admitted, comment: found }
  },
})

const ownComment = provided(
  comment('comment'),
  ({ comment, user }) => !canEditComment(comment, user.id) && refuse(403, 'cannot edit comment'),
)

/** Post a comment with whoever its text @mentions. One that mentions a resident agent is a new
 *  command to the team: it needs edit access, or the agent would make the edits the share link
 *  withholds, and it is charged like a card. Any other is free. */
async function post(
  { canvas, user }: { canvas: Canvas; user: { id: string } },
  { text, mentions: picked }: { text: string; mentions?: string[] },
  write: (mentions: ResolvedMentions) => Promise<ElementComment | undefined>,
  thread: ElementComment[] = [],
) {
  const mentions = await checkCommentRecipients(canvas, text, user.id, { thread, picked })
  if (mentions === 'blocked') return refuse(403, 'This interaction is unavailable.')
  if (mentions === 'unavailable') return refuse(503, 'Could not check who this comment reaches. Try again.')
  if (!mentionedRole(mentions.roleText, await actions.canvasRoster(canvas.id))) return write(mentions)
  if (!(await canEditCanvas(user.id, canvas)))
    return refuse(403, 'asking an agent to change the canvas needs edit access')
  return charged(user.id, () => write(mentions))
}

export function mountCommentRoutes(app: express.Express): void {
  const on = routesOn(app)

  on('POST /api/frames/:id/comments', frame('comment'), async ({ frame, canvas, body, user }) => {
    /* the element is stamped with its id as it is posted: a stamp that is refused undoes the request */
    const posted = await post({ canvas, user }, body, (mentions) =>
      actions.addElementComment(frame.id, { ...body, mentions }, user.name, user.id),
    )
    return posted ?? refuse(404, 'frame not found or empty text')
  })

  /* anyone who may comment may stamp: the write is an annotation, not a design change, so it leaves
     sign-off alone */
  on('POST /api/frames/:id/element-id', frame('comment'), async ({ frame, body, user }) => {
    const like = body.snippet?.slice(0, 400)
    const stamped = await runCanvasWrite(frame.canvasId, {
      type: 'stamp-element-id',
      frameId: frame.id,
      selector: body.selector,
      by: user.name,
      ...(like ? { like } : {}),
      elementId: newElementId(),
    })
    if (!stamped) return refuse(409, 'the element could not be found in the frame right now')
    /* the id is all that was asked for, and it is stored */
    keep()
    return { elementId: stamped.id, frameUpdatedAt: stamped.frame.updatedAt }
  })

  on('POST /api/canvases/:id/comments', canvas('comment', loadCanvasContent), async ({ canvas, body, user }) => {
    if (!hasPage(canvas, body.pageId)) return refuse(400, 'page not found')
    if (!body.text) return refuse(400, 'empty text')
    const posted = await post({ canvas, user }, body, (mentions) =>
      actions.addCanvasComment(canvas.id, { ...body, mentions }, user.name, user.id),
    )
    return posted ?? refuse(409, 'page removed meanwhile')
  })

  on('POST /api/comments/:id/replies', comment('comment'), async ({ comment, canvas, body, user }) => {
    const thread = body.text && (await actions.openThread(comment.id))
    if (!thread) return refuse(404, 'thread resolved or empty text')
    const posted = await post(
      { canvas, user },
      body,
      (mentions) => actions.replyToComment(comment.id, body.text, user.name, user.id, 'user', mentions),
      [comment, thread.root],
    )
    return posted ?? refuse(409, 'thread resolved meanwhile')
  })

  on('PATCH /api/comments/:id', ownComment, async ({ comment, canvas, body: { text, editedAt } }) => {
    const named = comment.text.includes('@') || text.includes('@')
    const people = named ? await readCommentPeople(canvas, await threadAuthorIds(comment)) : []
    const edited = await actions.editComment(comment, text, editedAt, people)
    return typeof edited === 'string' ? refuse(409, edited) : edited
  })

  on('POST /api/comments/:id/resolve', comment('comment'), async ({ comment, user }) => {
    return (await actions.resolveComment(comment.id, user.name)) ?? refuse(404, 'comment not found')
  })

  on('PATCH /api/comments/:id/anchor', comment('comment'), async ({ comment, body, user }) => {
    return (await actions.moveComment(comment.id, body, user.name)) ?? refuse(404, 'frame or page not found')
  })

  on('POST /api/comments/:id/retry', comment('edit'), async ({ comment, user }) => {
    const retried = await charged(user.id, () => actions.retryComment(comment.id, user.name))
    return retried ?? refuse(409, 'thread resolved meanwhile')
  })
}
