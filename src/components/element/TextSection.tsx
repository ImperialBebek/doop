import { withPaintAlpha } from '../fill/gradient'
import { familyWeights, libraryFamilies } from '../../../shared/fonts'
import { colorAlpha, colorWithAlpha } from '../../lib/cssValues'
import { useCanvasFonts } from '../../lib/customFonts'
import type { ElementInfo } from '../../lib/frameBridge'
import { useT, type PlainMessageKey } from '../../lib/i18n'
import { AlignCenterIcon, AlignJustifyIcon, AlignLeftIcon, AlignRightIcon, TextSizeIcon } from '../ui/icons'
import { ColorField, NumberField, PropertyRow, PropertySection, SelectField } from '../ui/property-field'
import { Segmented, SegmentedItem } from '../ui/segmented'
import { useCommonValues, type DesignSectionProps } from './designSection'
import { fontName, fontOptions } from './fontOptions'
import { swatchHex, replaceRgb, colorLiteral } from './paint'
import type { TokenFields } from './useTokenFields'

const WEIGHTS = ['100', '200', '300', '400', '500', '600', '700', '800', '900']
const ALIGNS: { value: string; label: PlainMessageKey; Icon: typeof AlignLeftIcon }[] = [
  { value: 'left', label: 'inspector.alignLeft', Icon: AlignLeftIcon },
  { value: 'center', label: 'inspector.alignCenter', Icon: AlignCenterIcon },
  { value: 'right', label: 'inspector.alignRight', Icon: AlignRightIcon },
  { value: 'justify', label: 'inspector.justify', Icon: AlignJustifyIcon },
]

export function TextSection({
  selection,
  info,
  apply,
  fields: { chip, menu, colors },
  commitOnEnd,
}: DesignSectionProps & { fields: TokenFields; commitOnEnd: boolean }) {
  const t = useT()
  const { multiple, common } = useCommonValues(selection)
  const library = useCanvasFonts((state) => state.fonts)
  const customFamilies = libraryFamilies(library)
  /* a library family offers only the weights it was uploaded with; picking
     one it lacks would just show the browser's faux bold */
  const weights = familyWeights(library, fontName(info.fontFamily)) ?? WEIGHTS
  /* runs that disagree show "Mixed", as Figma does for a text layer */
  const textMixed = (key: 'fontSize' | 'fontWeight' | 'fontFamily' | 'color') =>
    selection.some((el) => el.textMixed?.[key] || el[key] !== info[key])
  const textLiteral = (el: ElementInfo) => colorLiteral(el.color)
  const sizeLiteral = (el: ElementInfo) => (el.fontSize === null ? null : `${el.fontSize}px`)
  const textAlign =
    common((el) =>
      el.textAlign === 'start'
        ? el.direction === 'rtl'
          ? 'right'
          : 'left'
        : el.textAlign === 'end'
          ? el.direction === 'rtl'
            ? 'left'
            : 'right'
          : el.textAlign,
    ) ?? ''
  return (
    <PropertySection title={t('inspector.sectionText')}>
      <PropertyRow label={t('inspector.rowFont')}>
        <SelectField
          label={t('inspector.fontFamily')}
          value={textMixed('fontFamily') ? null : info.fontFamily}
          placeholder={t('inspector.mixed')}
          options={fontOptions(
            info,
            customFamilies,
            {
              custom: t('inspector.fontGroupCustom'),
              frame: t('inspector.fontGroupFrame'),
              web: t('inspector.fontGroupWeb'),
              device: t('inspector.fontGroupDevice'),
            },
            t,
          )}
          token={chip('font-family', (el) => el.fontFamily)}
          trailing={menu('font-family', ['fontFamily'], (el) => el.fontFamily)}
          onChange={(v) => apply({ 'font-family': v })}
        />
      </PropertyRow>
      <PropertyRow label={t('inspector.rowSize')}>
        <NumberField
          label={t('inspector.fontSize')}
          prefix={<TextSizeIcon size="rail" />}
          value={textMixed('fontSize') ? null : info.fontSize}
          placeholder={t('inspector.mixed')}
          unit="px"
          token={chip('font-size', sizeLiteral)}
          trailing={menu('font-size', ['fontSize'], sizeLiteral)}
          onCommit={(v) => apply({ 'font-size': `${v}px` })}
        />
      </PropertyRow>
      <PropertyRow label={t('inspector.rowWeight')}>
        <SelectField
          label={t('inspector.fontWeight')}
          value={textMixed('fontWeight') ? null : info.fontWeight}
          placeholder={t('inspector.mixed')}
          options={[...new Set([...weights, info.fontWeight])]
            .sort((a, b) => Number(a) - Number(b))
            .map((w) => ({ value: w, label: w }))}
          token={chip('font-weight', (el) => el.fontWeight)}
          trailing={menu('font-weight', ['fontWeight'], (el) => el.fontWeight)}
          onChange={(v) => apply({ 'font-weight': v })}
        />
      </PropertyRow>
      <PropertyRow label={t('inspector.rowColor')}>
        <ColorField
          value={textMixed('color') ? null : swatchHex(info.color)}
          picker={{
            commitOnEnd,
            library: colors('color', textLiteral, {}, (el) => (el.textMixed?.color ? null : textLiteral(el))),
            alpha: colorAlpha(info.color),
            onAlpha: selection.some((el) => el.textMixed?.color)
              ? undefined
              : (a) => apply((el) => ({ color: withPaintAlpha(el.color, a) })),
            onPaint: (hex, a) => apply({ color: colorWithAlpha(hex, a) }),
          }}
          mixed={multiple && textMixed('color')}
          placeholder={t('inspector.mixed')}
          onCommit={(v) => apply((el) => ({ color: replaceRgb(v, el.color) }))}
        />
      </PropertyRow>
      <PropertyRow label={t('inspector.rowAlign')}>
        <Segmented
          aria-label={t('inspector.textAlignment')}
          className="w-full gap-1 rounded-none bg-transparent p-0"
          value={textAlign}
          onValueChange={(value) => apply({ 'text-align': value })}
        >
          {ALIGNS.map(({ value, label, Icon }) => (
            <SegmentedItem
              key={value}
              value={value}
              aria-label={t(label)}
              title={t(label)}
              className="grid h-[26px] min-h-0 flex-1 place-items-center rounded-row bg-sub p-0 hover:bg-paper-deep sm:flex-1"
            >
              <Icon size="rail" />
            </SegmentedItem>
          ))}
        </Segmented>
      </PropertyRow>
    </PropertySection>
  )
}
