import { canvasPages, COMPONENTS_PAGE, framePageId } from '../../shared/pages.ts'
import type { Canvas, Frame } from '../../shared/types.ts'
import type { ComponentDef } from '../../shared/components.ts'
import { componentClosure } from '../../shared/frameCompose.ts'
import { styleIn } from '../canvas/frames/authoredCss.ts'
import { frameStyle, placedIn } from '../canvas/frames/storedText.ts'

/**
 * What an agent should know before adding to a canvas that already has a look: the colors
 * and fonts its frames share. Without it an agent asked
 * for "one more page" copies hex values and redraws the nav by hand, and the canvas ends up
 * with seven copies of a header instead of a component and a set of tokens.
 */

/** Below this many frames there is no established style to read, only a first frame. */
const MIN_FRAMES = 2
const MAX_COLORS = 8
const MAX_FONTS = 4

export interface ExistingStyle {
  frames: number
  /** most shared first; only filled when the canvas has no tokens */
  colors: { value: string; frames: number }[]
  fonts: { family: string; frames: number }[]
}

/** How many frames name each value, most first. */
function tally(perFrame: (readonly string[])[], limit: number): { value: string; frames: number }[] {
  const counts = new Map<string, number>()
  for (const values of perFrame) for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return [...counts]
    .map(([value, frames]) => ({ value, frames }))
    .sort((a, b) => b.frames - a.frames)
    .slice(0, limit)
}

/** The colors and fonts each frame shows: those its own HTML names, and those in the markup of the
 *  components it uses, as they are now. */
function shownStyles(defs: readonly ComponentDef[], frames: readonly Frame[]) {
  const brought = new Map<string, { colors: string[]; fonts: string[] }>()
  const broughtBy = (id: string) => {
    let style = brought.get(id)
    if (!style)
      brought.set(
        id,
        (style = styleIn(
          componentClosure([id], defs)
            .map(({ template }) => template)
            .join('\n'),
        )),
      )
    return style
  }
  return frames.map((frame) => {
    const styles = [frameStyle(frame), ...[...placedIn(frame, defs).keys()].map(broughtBy)]
    return {
      colors: [...new Set(styles.flatMap(({ colors }) => colors))],
      fonts: [...new Set(styles.flatMap(({ fonts }) => fonts))],
    }
  })
}

/** The established style of a canvas, or null when it has fewer than two of the user's frames. */
export function existingStyle(canvas: Canvas): ExistingStyle | null {
  /* the Components page holds the library's mains, not screens in the canvas's style */
  const library = new Set(
    canvasPages(canvas)
      .filter((page) => page.name === COMPONENTS_PAGE)
      .map((page) => page.id),
  )
  const frames = canvas.frames.filter((frame) => !frame.demo && !library.has(framePageId(canvas, frame)))
  if (frames.length < MIN_FRAMES) return null
  /* with tokens the palette is already named: nothing to read off the frames */
  if ((canvas.tokens ?? []).length) return { frames: frames.length, colors: [], fonts: [] }
  const styles = shownStyles(canvas.components ?? [], frames)
  const colors = tally(
    styles.map((style) => style.colors),
    MAX_COLORS,
  )
  const fonts = tally(
    styles.map((style) => style.fonts),
    MAX_FONTS,
  ).map(({ value, frames }) => ({ family: value, frames }))
  return { frames: frames.length, colors, fonts }
}

/** What to do with it, in the words both get_canvas and the resident kickoff use. */
export function existingStyleBrief(style: ExistingStyle, { tokens }: { tokens: boolean }): string {
  const lines = [
    `This canvas already has a style: ${style.frames} frames set it. New work follows it rather than a fresh brief.`,
  ]
  if (!tokens) {
    const colors = style.colors.map((color) => `${color.value} (${color.frames} frames)`).join(', ')
    const fonts = style.fonts.map((font) => `${font.family} (${font.frames} frames)`).join(', ')
    lines.push(
      'It has no design tokens yet. Before your first new frame, read its values off the existing frames' +
        (colors
          ? ` (shared colors: ${colors}` + (fonts ? `; fonts: ${fonts})` : ')')
          : fonts
            ? ` (fonts: ${fonts})`
            : '') +
        ' and get_frame on a page or two for type sizes, radii and spacing, then create them with create_tokens by role ' +
        'and write var(--name) in what you add.',
    )
  }
  lines.push(
    'Do not rewrite the existing frames to use new tokens or components unless the human asked: ' +
      'when you finish, offer to bring them onto the same tokens and components.',
  )
  return lines.join(' ')
}
