import { borderSummary, colorAlpha, colorWithAlpha } from '../../lib/cssValues'
import type { ElementInfo, StylePatch } from '../../lib/frameBridge'
import { useT, type PlainMessageKey } from '../../lib/i18n'
import { stopColor, withPaintAlpha } from '../fill/gradient'
import { StrokeWidthIcon } from '../ui/icons'
import { ColorField, NumberField, PropertySection } from '../ui/property-field'
import { useCommonValues, type DesignSectionProps } from './designSection'
import { COLOR_ROW, swatchHex, replaceRgb, colorLiteral, paintProperties } from './paint'
import type { TokenFields } from './useTokenFields'

const BORDER_SIDES: Record<string, PlainMessageKey> = {
  top: 'inspector.sideTop',
  right: 'inspector.sideRight',
  bottom: 'inspector.sideBottom',
  left: 'inspector.sideLeft',
}

function strokeAlpha(el: ElementInfo) {
  const { vector } = el
  return vector ? colorAlpha(vector.stroke) * (vector.strokeOpacity ?? 1) : colorAlpha(el.borderColor)
}

function strokeLiteral(el: ElementInfo) {
  return colorLiteral(el.vector ? el.vector.stroke : el.borderColor)
}

function strokeForToken(el: ElementInfo) {
  const literal = strokeLiteral(el)
  return literal && el.vector && el.vector.strokeOpacity !== 1
    ? withPaintAlpha(el.vector.stroke, strokeAlpha(el))
    : literal
}

function strokeOpacityPatch(el: ElementInfo, alpha: number): StylePatch {
  if (!el.vector) return { 'border-color': withPaintAlpha(el.borderColor, alpha) }
  const { stroke } = el.vector
  if (!stopColor(stroke)) return { 'stroke-opacity': String(alpha) }
  return { stroke: withPaintAlpha(stroke, alpha), 'stroke-opacity': '1' }
}

/** A box's border, or a vector's stroke. */
export function StrokeSection({
  selection,
  info,
  apply,
  fields: { colors },
  commitOnEnd,
}: DesignSectionProps & { fields: TokenFields; commitOnEnd: boolean }) {
  const t = useT()
  const { multiple, common, placeholder } = useCommonValues(selection)
  const paint = paintProperties(info)
  const sharedStroke = common((el) => swatchHex(el.vector ? el.vector.stroke : el.borderColor) ?? '')
  const sameStroke = selection.every(
    (el) => !!el.vector === !!info.vector && (el.borderStyle === 'none') === (info.borderStyle === 'none'),
  )
  const strokeOn: StylePatch = info.vector
    ? { 'stroke-opacity': '1' }
    : info.borderStyle === 'none'
      ? { 'border-style': 'solid' }
      : {}
  const border = borderSummary(info.borderWidths)
  return (
    <PropertySection title={t('inspector.sectionStroke')}>
      <div className={COLOR_ROW}>
        <ColorField
          label={t('inspector.borderColor')}
          picker={{
            commitOnEnd,
            library: sameStroke ? colors(paint.stroke, strokeLiteral, strokeOn, strokeForToken) : undefined,
            alpha: strokeAlpha(info),
            onAlpha: (a) => apply((el) => strokeOpacityPatch(el, a)),
            onPaint: (hex, a) =>
              apply((el): StylePatch =>
                el.vector
                  ? { stroke: colorWithAlpha(hex, a), 'stroke-opacity': '1' }
                  : {
                      'border-color': colorWithAlpha(hex, a),
                      ...(el.borderStyle === 'none' ? { 'border-style': 'solid' } : {}),
                    },
              ),
          }}
          value={sharedStroke || null}
          mixed={sharedStroke === null}
          placeholder={sharedStroke === null ? t('inspector.mixed') : undefined}
          onCommit={(v) =>
            apply((el): StylePatch =>
              el.vector
                ? { stroke: replaceRgb(v, el.vector.stroke) ?? 'none' }
                : {
                    'border-color': replaceRgb(v, el.borderColor),
                    ...(v && el.borderStyle === 'none' ? { 'border-style': 'solid' } : {}),
                  },
            )
          }
        />
        <NumberField
          label={t('inspector.borderWidth')}
          prefix={<StrokeWidthIcon size="rail" />}
          value={common((el) => (el.vector ? el.vector.strokeWidth : borderSummary(el.borderWidths).width))}
          placeholder={placeholder}
          unit="px"
          onCommit={(v) =>
            apply((el): StylePatch =>
              el.vector
                ? { 'stroke-width': `${Math.max(0, v)}px` }
                : {
                    'border-width': `${Math.max(0, v)}px`,
                    ...(v > 0 && el.borderStyle === 'none' ? { 'border-style': 'solid' } : {}),
                  },
            )
          }
        />
      </div>
      {!multiple && !info.vector && border.sides && (
        <p className="mt-1 text-micro text-ink-faint">
          {t('inspector.sides', {
            sides: border.sides
              .split(' ')
              .map((side) => {
                const key = BORDER_SIDES[side]
                return key ? t(key) : side
              })
              .join(' '),
          })}
        </p>
      )}
    </PropertySection>
  )
}
