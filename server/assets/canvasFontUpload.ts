import { addFont, canUseScope, checkFamilyRoom } from './fonts.ts'
import { InputError } from '../http/inputError.ts'
import { store } from '../canvas/store.ts'
import type { CustomFont, FontScope } from '../../shared/fonts.ts'

/**
 * An agent adding a font file to the library a canvas designs with
 * (upload_font over MCP, its curl ticket, and the resident's upload_font):
 * the canvas's workspace library, or its owner's own for a personal canvas.
 * The font is then used by family name and Doop writes the @font-face, the
 * way an uploaded library font always is, instead of the file riding inside
 * the frame as base64.
 */

/** The library a canvas's fonts live in, if this person may add to it. */
async function scopeFor(canvasId: string, userId: string): Promise<FontScope> {
  const canvas = store.canvasIfLoaded(canvasId) ?? (await store.open(canvasId))
  if (!canvas) throw new InputError('canvas not found')
  if (canvas.workspaceId) {
    const scope = { workspaceId: canvas.workspaceId }
    if (!(await canUseScope(scope, userId)))
      throw new InputError("only members of this canvas's workspace can add to its font library")
    return scope
  }
  if (canvas.ownerId !== userId)
    throw new InputError(
      "this personal canvas uses its owner's font library, which only they can add to: ask them to upload the font in Settings → Fonts",
    )
  return { personal: true }
}

export async function checkCanvasFont(canvasId: string, userId: string, family?: string) {
  await checkFamilyRoom(await scopeFor(canvasId, userId), userId, family)
}

export async function addCanvasFont(
  canvasId: string,
  user: { id: string; name: string },
  buf: Buffer,
  fileName: string,
): Promise<CustomFont> {
  return addFont(await scopeFor(canvasId, user.id), user, buf, fileName)
}

/** What an agent is told once its font is in the library. */
export function uploadedFontResult(font: CustomFont) {
  return {
    ok: true,
    family: font.family,
    weight: font.weight,
    style: font.style,
    css: `font-family: "${font.family}", sans-serif;`,
    note: `Added to this canvas's font library. Name the family in CSS (${`font-family: "${font.family}"`}) and Doop writes the @font-face into the frame; never inline the file. Upload each weight and style you use as its own file.`,
  }
}
