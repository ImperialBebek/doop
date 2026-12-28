import { Router } from 'express'
import { refuse, routesOn, signedIn } from '../../http/apiRoute.ts'
import { FontLimitError, addFont, deleteFont, listFonts } from '../fonts.ts'
import { library } from '../../http/middleware/gates.ts'

/** /api/fonts: the font libraries Settings and Workspace manage. `?workspace=`
 *  names a workspace's library (members only); without it the library is the
 *  signed-in person's own. The /api session gate upstream means impersonating
 *  admins can look but not change anything. */
export const fontsRouter = Router()
const on = routesOn(fontsRouter, '/api/fonts')

on('GET /api/fonts', library, ({ scope, user }) => listFonts(scope, user.id))

on('POST /api/fonts', library, async ({ scope, user, file, req }) => {
  try {
    return await addFont(scope, user, file, fileNameOf(req.get('x-file-name')))
  } catch (error) {
    if (error instanceof FontLimitError) return refuse(402, { error: error.message, upgrade: 'fonts' })
    throw error
  }
})

on('DELETE /api/fonts/:id', signedIn, async ({ user, params }) =>
  (await deleteFont(params.id, user.id)) ? { ok: true } : refuse(404, 'font not found'),
)

function fileNameOf(header = ''): string {
  try {
    return decodeURIComponent(header)
  } catch {
    /* a malformed name is only cosmetic */
    return ''
  }
}
