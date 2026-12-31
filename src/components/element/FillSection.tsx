import type { ReactNode } from 'react'
import type { DesignToken } from '../../../shared/designTokens'
import type { Frame } from '../../../shared/types'
import { commonValue } from '../../lib/cssValues'
import type { ElementInfo, StylePatch } from '../../lib/frameBridge'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { BackgroundFill } from '../fill/BackgroundFill'
import { paint as stopPaint, stopColor, withPaintAlpha, type Stop } from '../fill/gradient'
import { StopOpacity } from '../fill/GradientEditor'
import { DropletIcon } from '../ui/icons'
import { ColorField, NumberField, PropertySection } from '../ui/property-field'
import { COLOR_ROW, fillOf, fillPatch, paintProperties, type PaintInfo } from './paint'
import { colorLibrary, NO_TOKENS, useTokenFields } from './useTokenFields'

function stopLibrary(frame: Frame, tokens: readonly DesignToken[], stop: Stop, edit: (patch: Partial<Stop>) => void) {
  return colorLibrary(
    frame,
    tokens,
    stop.token && tokens.some((token) => token.name === stop.token) ? stop.token : undefined,
    stopPaint(stop, true),
    (token) => edit({ token, overrideAlpha: stop.alpha !== 1 }),
    () => edit({ token: undefined, overrideAlpha: false }),
  )
}

function StopColor({
  frame,
  stop,
  edit,
  swatch,
  commitOnEnd,
}: {
  frame: Frame
  commitOnEnd: boolean
  swatch?: ReactNode
  stop: Stop
  edit: (patch: Partial<Stop>) => void
}) {
  const t = useT()
  const tokens = useStore((state) => state.canvas?.tokens ?? NO_TOKENS)
  return (
    <ColorField
      swatch={swatch}
      label={swatch ? t('inspector.fillColor') : t('inspector.stopColor')}
      picker={{
        commitOnEnd,
        library: stopLibrary(frame, tokens, stop, edit),
        alpha: stop.alpha,
        onAlpha: (alpha) => edit({ alpha, token: undefined, overrideAlpha: true }),
        onPaint: (color, alpha) => edit({ color, alpha, token: undefined, literal: undefined, overrideAlpha: false }),
        sideOffset: 85,
        opacity: <StopOpacity stop={stop} edit={(patch) => edit({ ...patch, token: undefined })} />,
      }}
      value={stop.color}
      className="[&>span:last-child]:right-1 [&>input]:group-hover:pr-4"
      onCommit={(color) =>
        edit(color ? { color, literal: undefined, token: undefined } : { alpha: 0, overrideAlpha: true })
      }
    />
  )
}

/** The Fill section: the paint's color and opacity, token-bindable, and an
 *  image fill when the layer has one. The frame Inspector shows the same
 *  section for the frame's own fill. */
export function FillSection({
  frame,
  selector,
  info,
  apply,
  selection: picked,
  applyEach,
}: {
  frame: Frame
  selector: string
  info: PaintInfo & Pick<ElementInfo, 'image' | 'backgroundLayers'>
  selection?: PaintInfo[]
  applyEach?: (patch: (info: PaintInfo) => StylePatch) => void
  apply: (styles: StylePatch) => void
}) {
  const selection = picked ?? [info]
  const t = useT()
  const paint = paintProperties(info)
  const samePaint = selection.every((el) => !!el.vector === !!info.vector)
  const shown = commonValue(selection, (item) => {
    const { fill, fillAlpha } = fillOf(item)
    return fillAlpha === 0 && fill === '#000000' ? '' : (fill ?? '')
  })
  const alpha = commonValue(selection, (item) => Math.round(fillOf(item).fillAlpha * 100))
  const editPaint = (patch: (item: PaintInfo) => StylePatch) => {
    if (applyEach) applyEach(patch)
    else apply(patch(info))
  }
  /* the fill as the document has it: a translucent one keeps its alpha */
  const fillLiteral = (el: PaintInfo) => {
    const { fill, fillAlpha, fillColor } = fillOf(el)
    if (fillColor === 'none' || fillColor.startsWith('url(')) return null
    if (el.vector && el.vector.fillOpacity !== 1) return withPaintAlpha(fillColor, fillAlpha)
    return fillAlpha < 1 ? fillColor : (fill ?? fillColor)
  }
  const { colors, tokens } = useTokenFields(frame, selection, editPaint)
  const setFillAlpha = (a: number) =>
    editPaint((item) => {
      const { fill, fillColor } = fillOf(item)
      if (!item.vector) return { 'background-color': withPaintAlpha(fillColor, a) }
      if (fill) return fillPatch(item, fill, a)
      if (stopColor(fillColor)) return { fill: withPaintAlpha(fillColor, a), 'fill-opacity': '1' }
      return { 'fill-opacity': String(a) }
    })
  const solid = (
    <div className={COLOR_ROW}>
      <ColorField
        label={t('inspector.fillColor')}
        picker={{
          commitOnEnd: !!picked,
          library: samePaint ? colors(paint.fill, fillLiteral, info.vector ? { 'fill-opacity': '1' } : {}) : undefined,
          alpha: alpha === null ? 1 : alpha / 100,
          onAlpha: setFillAlpha,
          onPaint: (hex, a) => editPaint((item) => fillPatch(item, hex, a)),
        }}
        value={shown || null}
        mixed={shown === null}
        placeholder={shown === null ? t('inspector.mixed') : undefined}
        onCommit={(v) =>
          editPaint((item) => {
            const { fill, fillAlpha } = fillOf(item)
            return fillPatch(item, v, fillAlpha === 0 && (!fill || fill === '#000000') ? 1 : fillAlpha)
          })
        }
      />
      <NumberField
        label={t('inspector.fillOpacity')}
        prefix={<DropletIcon size="rail" />}
        max={100}
        slider={[0, 100]}
        value={alpha}
        placeholder={t('inspector.mixed')}
        unit="%"
        onCommit={(v) => setFillAlpha(v / 100)}
      />
    </div>
  )
  // A single linked part can edit its CSS background via guarded style commands.
  // Native image replacement and crop use the frame writer and stay unavailable there.
  if (!info.vector && (!picked || (picked.length === 1 && info.image?.kind !== 'img')))
    return (
      <BackgroundFill
        key={frame.id + ':' + selector}
        frame={frame}
        selector={selector}
        info={info}
        apply={apply}
        guarded={!!picked}
        libraryFor={(stop, edit) => stopLibrary(frame, tokens, stop, edit)}
        renderColor={(stop, edit, swatch) => (
          <StopColor frame={frame} stop={stop} edit={edit} swatch={swatch} commitOnEnd={!!picked} />
        )}
      />
    )
  return <PropertySection title={t('inspector.sectionFill')}>{solid}</PropertySection>
}
