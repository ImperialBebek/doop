import type Anthropic from '@anthropic-ai/sdk'
import { frameScreenshot } from '../../render/previews.ts'
import type { ComponentDef } from '../../../shared/components.ts'
import { renderPreview } from '../../render/componentPreview.ts'
import type { Frame } from '../../../shared/types.ts'

const MAX_SHOT_HEIGHT = 4000

type ImageBlocks = NonNullable<Exclude<Anthropic.ToolResultBlockParam['content'], string>>

/** How the resident takes a picture of a component preview of this size: at most 7000px wide,
 *  the top MAX_SHOT_HEIGHT, and a JPEG once it is big. A frame's picture takes its scale. */
function shotOf(size: { width: number; height: number }) {
  const scale = Math.min(1, 7000 / size.width)
  const big = Math.max(size.width, Math.min(size.height, MAX_SHOT_HEIGHT)) * scale > 2000
  return { scale, big, opts: { maxHeight: MAX_SHOT_HEIGHT, ...(big ? { type: 'jpeg' as const, quality: 80 } : {}) } }
}

function imageBlocks(image: Buffer, jpeg: boolean, note: string): ImageBlocks {
  return [
    {
      type: 'image',
      source: { type: 'base64', media_type: jpeg ? 'image/jpeg' : 'image/png', data: image.toString('base64') },
    },
    ...(note ? [{ type: 'text' as const, text: note }] : []),
  ]
}

/** A frame as the resident sees it: the JPEG every agent is shown, from the image cache while
 *  the frame is as it was (`frameScreenshot`), at most 7000px wide and the top MAX_SHOT_HEIGHT. */
export async function frameImageBlocks(
  f: Frame,
  options: { finishAnimations?: boolean; delayMs?: number },
): Promise<ImageBlocks> {
  const image = await frameScreenshot(f, shotOf(f).scale, { maxHeight: MAX_SHOT_HEIGHT, ...options })
  const note =
    f.height > MAX_SHOT_HEIGHT
      ? `Note: this frame is ${Math.round(f.height)}px tall — the screenshot shows only the top ${MAX_SHOT_HEIGHT}px.`
      : ''
  return imageBlocks(image, true, note)
}

/** A component's preview sheet, its picture taken as `shotOf` would take one of the
 *  size it lays out at. */
export async function previewImageBlocks(canvasId: string, def: ComponentDef, combos: Record<string, string>[]) {
  const { image, choice, note } = await renderPreview(canvasId, def, combos, shotOf)
  return imageBlocks(image, choice.big, note && `Note: ${note}`)
}

/** Runs one tool call of the resident's loop. Exported for tests. */
