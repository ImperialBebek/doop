import { eq } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { env } from '../env.ts'
import { storeAsset } from './assets.ts'
import { keep } from '../db/writes/journal.ts'
import { readFontFile } from './fontFile.ts'
import { InputError } from '../http/inputError.ts'
import { isWorkspaceMember } from '../workspaces/workspaceMembers.ts'
import { unlimitedFonts } from '../workspaces/entitlements.ts'
import { FREE_FONT_FAMILIES } from '../../shared/billing.ts'
import type { Canvas } from '../../shared/types.ts'
import { MAX_FONT_BYTES, type CustomFont, type FontFormat, type FontScope, type FontStyle } from '../../shared/fonts.ts'
import { db } from '../db/index.ts'
import * as t from '../db/schema.ts'
import {
  heldFaces,
  inLibraryOrder,
  libraryOf,
  libraryOfCanvas,
  readFaces,
  removeFace,
  replaceFace,
  type FontRow,
} from './fontLibrary.ts'

/** A Free library already holds its families; the route answers 402 so the
 *  page can offer Pro. */
export class FontLimitError extends InputError {}

/** Refuse a family a Free library has no room for. A face of a family the
 *  library already has is always welcome, so a family stays complete. */
export async function checkFamilyRoom(scope: FontScope, userId: string, family?: string): Promise<void> {
  if (await unlimitedFonts(scope, userId)) return
  const faces = await readFaces(libraryOf(scope, userId))
  const families = new Map(faces.map((face) => [face.family.toLowerCase(), face.family]))
  if (families.size < FREE_FONT_FAMILIES || (family && families.has(family.toLowerCase()))) return
  if (!family)
    throw new FontLimitError(
      `This library has reached the Free plan limit of ${FREE_FONT_FAMILIES} font families. To add a weight or style, pass family with one of ${JSON.stringify([...families.values()])}. For a new family, remove one first or upgrade to Pro.`,
    )
  throw new FontLimitError(
    `the Free plan holds ${FREE_FONT_FAMILIES} font families and this library has ${families.size}: upgrade to Pro for unlimited fonts, or remove a family first`,
  )
}

function toFont(row: FontRow): CustomFont {
  return {
    id: row.id,
    family: row.family,
    weight: row.weight,
    style: row.style as FontStyle,
    format: row.format as FontFormat,
    url: `${env.BETTER_AUTH_URL}/a/${row.assetId}.${row.ext}`,
    fileName: row.fileName,
    size: row.size,
    createdAt: row.createdAt,
  }
}

/** Whether a person may read and change a library. */
export async function canUseScope(scope: FontScope, userId: string): Promise<boolean> {
  return 'personal' in scope || isWorkspaceMember(scope.workspaceId, userId)
}

export async function listFonts(scope: FontScope, userId: string): Promise<CustomFont[]> {
  return inOrder(await readFaces(libraryOf(scope, userId)))
}

function inOrder(rows: readonly FontRow[]): CustomFont[] {
  return [...rows]
    .sort((a, b) => a.family.localeCompare(b.family) || a.weight.localeCompare(b.weight) || a.createdAt - b.createdAt)
    .map(toFont)
}

type Designed = Pick<Canvas, 'workspaceId' | 'ownerId'>

/** The fonts of that library, held since the canvas was opened (server/canvas/heldFonts.ts). */
export function fontsForCanvas(canvas: Designed): CustomFont[] {
  const library = libraryOfCanvas(canvas)
  return inOrder((library && heldFaces(library)) ?? [])
}

/** Add a font file to a library. A file for a face the library already has
 *  (same family, weight and style) replaces it, so re-uploading a fixed
 *  version needs no delete first. */
export async function addFont(
  scope: FontScope,
  user: { id: string; name: string },
  buf: Buffer,
  fileName: string,
): Promise<CustomFont> {
  if (buf.length === 0) throw new InputError('empty file')
  if (buf.length > MAX_FONT_BYTES)
    throw new InputError(`file is ${(buf.length / 1024 / 1024).toFixed(1)} MB — the limit is 10 MB`)
  let info
  try {
    info = readFontFile(buf)
  } catch (e) {
    throw new InputError(e instanceof Error ? e.message : 'the font file could not be read')
  }
  /* a quick refusal before anything waits in the queue */
  await checkFamilyRoom(scope, user.id, info.family)
  const cleanName = fileName.replace(/[^\w.\- ]+/g, '').slice(0, 120)
  /* find-and-replace runs one at a time per library: two uploads of the same
     face racing would otherwise each miss the other's row and both stay. The
     file is stored inside the queue, after the checks, so a refused upload
     leaves nothing behind. */
  const library = libraryOf(scope, user.id)
  return inLibraryOrder(library, async () => {
    /* checked again in the queue: the workspace may have been deleted, or the
       uploader removed from it, while earlier uploads ran */
    if (!(await canUseScope(scope, user.id))) throw new InputError('this workspace no longer exists or you left it')
    /* again in the queue: two new families uploaded at once both passed the first look */
    await checkFamilyRoom(scope, user.id, info.family)
    keep()
    const asset = await storeAsset(buf, info, { ownerId: user.id, uploadedBy: user.name })
    const row: FontRow = {
      id: nanoid(10),
      workspaceId: 'workspaceId' in scope ? scope.workspaceId : null,
      ownerId: user.id,
      family: info.family,
      weight: info.weight,
      style: info.style,
      format: info.format,
      assetId: asset.id,
      ext: asset.ext,
      fileName: cleanName || `font.${asset.ext}`,
      size: buf.length,
      uploadedBy: user.id,
      createdAt: Date.now(),
    }
    await replaceFace(row, library)
    return toFont(row)
  })
}

/** Remove a font from a library. Frames that already load it keep the face
 *  (the asset is immutable); the font just stops being offered. */
export async function deleteFont(id: string, userId: string): Promise<boolean> {
  const [row] = await db.select().from(t.fonts).where(eq(t.fonts.id, id))
  if (!row) return false
  if (row.workspaceId ? !(await isWorkspaceMember(row.workspaceId, userId)) : row.ownerId !== userId) return false
  const library = row.workspaceId ? { workspaceId: row.workspaceId } : { ownerId: userId }
  await inLibraryOrder(library, () => removeFace(id, library))
  return true
}
