import { useState, type ReactNode } from 'react'
import { frameTheme } from '../../../shared/designTokens'
import type { Frame } from '../../../shared/types'
import { commonValue } from '../../lib/cssValues'
import type { ElementInfo, StylePatch } from '../../lib/frameBridge'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { BackgroundFill } from '../fill/BackgroundFill'
import { paint as stopPaint, type Stop } from '../fill/gradient'
import { StopOpacity } from '../fill/GradientEditor'
import { DropletIcon } from '../ui/icons'
import { ColorField, NumberField, PropertySection } from '../ui/property-field'
import { COLOR_ROW, fillOf, fillPatch, paintProperties, type PaintInfo } from './paint'
import { TokenMenu } from './TokenMenu'
import { fieldToken, NO_TOKENS, useTokenFields } from './useTokenFields'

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
  const theme = frameTheme(frame.html) ?? undefined
  const bound = tokens.find((token) => token.name === stop.token)
  const [open, setOpen] = useState(false)
  const detach = () => edit({ token: undefined, overrideAlpha: false })
  return (
    <ColorField
      swatch={swatch}
      label={swatch ? t('inspector.fillColor') : t('inspector.stopColor')}
      picker={{ commitOnEnd, sideOffset: 85, opacity: <StopOpacity stop={stop} edit={edit} /> }}
      value={stop.color}
      className={
        bound ? '[&>span:last-child]:pointer-events-none' : '[&>span:last-child]:right-1 [&>input]:group-hover:pr-4'
      }
      token={fieldToken(bound, tokens, theme, { onPick: () => setOpen(true), onDetach: detach, picking: open })}
      trailing={
        <TokenMenu
          canvasId={frame.canvasId}
          types={['color']}
          tokens={tokens}
          theme={theme}
          literal={stopPaint(stop, true)}
          bound={bound}
          open={open}
          onOpenChange={setOpen}
          onPick={(token) => edit({ token, overrideAlpha: stop.alpha !== 1 })}
          onDetach={detach}
        />
      }
      onCommit={(color) =>
        edit(color ? { color, literal: undefined, token: undefined } : { alpha: 0, overrideAlpha: true })
      }
    />
  )
}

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
    return fill && fillAlpha < 1 ? fillColor : fill
  }
  const { chip, menu } = useTokenFields(frame, selection, editPaint)
  const solid = (
    <div className={COLOR_ROW}>
      <ColorField
        label={t('inspector.fillColor')}
        picker={{ commitOnEnd: !!picked }}
        value={shown || null}
        mixed={shown === null}
        placeholder={shown === null ? t('inspector.mixed') : undefined}
        token={samePaint ? chip(paint.fill, fillLiteral) : undefined}
        trailing={
          samePaint &&
          menu(
            paint.fill,
            ['color'],
            fillLiteral,
            /* a token carries its own alpha: a vector's earlier fill-opacity goes */
            info.vector ? { 'fill-opacity': '1' } : {},
          )
        }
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
        onCommit={(v) =>
          editPaint((item) => {
            const { fill, fillColor } = fillOf(item)
            return item.vector && !fill
              ? { 'fill-opacity': String(v / 100) }
              : fillPatch(item, fill ?? fillColor, v / 100)
          })
        }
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
        renderColor={(stop, edit, swatch) => (
          <StopColor frame={frame} stop={stop} edit={edit} swatch={swatch} commitOnEnd={!!picked} />
        )}
      />
    )
  return <PropertySection title={t('inspector.sectionFill')}>{solid}</PropertySection>
}
