import { z } from 'zod'
import { framePageId } from '../../shared/pages.ts'
import type { Canvas } from '../../shared/types.ts'

export const frameListParameters = z.object({
  query: z.string().optional().describe('Case-insensitive substring of the frame name'),
  page_id: z.string().optional(),
  offset: z.number().int().nonnegative().optional().describe('Number of matching frames to skip'),
  limit: z.number().int().min(1).max(50).optional().describe('Maximum frames to return, default 20'),
})

/** Frame numbers follow the canvas order, including when a search skips other frames. */
export function listResidentFrames(
  canvas: Canvas,
  { query, page_id, offset = 0, limit = 20 }: z.infer<typeof frameListParameters>,
) {
  const needle = query?.trim().toLowerCase()
  const frames = []
  let number = 0
  let matches = 0
  for (const frame of canvas.frames) {
    if (frame.demo) continue
    number++
    if (needle && !frame.name.toLowerCase().includes(needle)) continue
    const pageId = framePageId(canvas, frame)
    if (page_id && pageId !== page_id) continue
    if (matches++ < offset) continue
    if (frames.length === limit) return { frames, next_offset: offset + limit }
    frames.push({ number, id: frame.id, name: frame.name, pageId })
  }
  return { frames, next_offset: null }
}
