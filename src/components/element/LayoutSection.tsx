import { cn } from '@/lib/utils'
import { aspectRatio, lengthValue, type SizeMode } from '../../lib/cssValues'
import type { ElementInfo } from '../../lib/frameBridge'
import { useT, type PlainMessageKey } from '../../lib/i18n'
import { FlexLayoutControls, PaddingControls } from '../FlexLayoutControls'
import { Button } from '../ui/button'
import { ColumnGapIcon, LinkIcon, RowGapIcon, UnlinkIcon } from '../ui/icons'
import { LengthField, NumberField, PropertyRow, PropertySection, SelectField } from '../ui/property-field'
import { Tooltip } from '../ui/tooltip'
import { useCommonValues, type DesignSectionProps } from './designSection'
import { sizing } from './sizing'

const DISPLAYS: { value: string; label: string }[] = [
  { value: 'block', label: 'block' },
  { value: 'flex', label: 'flex' },
  { value: 'grid', label: 'grid' },
  { value: 'inline-block', label: 'inline-block' },
  { value: 'inline-flex', label: 'inline-flex' },
  { value: 'inline', label: 'inline' },
  { value: 'none', label: 'none' },
]
const SIZE_MODES: { value: SizeMode; label: PlainMessageKey }[] = [
  { value: 'auto', label: 'inspector.sizeAuto' },
  { value: 'fixed', label: 'inspector.sizeFixed' },
  { value: 'fill', label: 'inspector.sizeFill' },
  { value: 'hug', label: 'inspector.sizeHug' },
]

function displayValue(info: ElementInfo): string {
  return DISPLAYS.some((d) => d.value === info.display) ? info.display : 'block'
}

/** How large the layers are, and how they lay out what is in them. */
export function LayoutSection({ selection, apply }: Omit<DesignSectionProps, 'info'>) {
  const t = useT()
  const { common, placeholder } = useCommonValues(selection)
  const sizeModes = SIZE_MODES.map(({ value, label }) => ({ value, label: t(label) }))
  const linked = common((el) => aspectRatio(el.aspectRatio, el.naturalAspectRatio) !== null)
  const canLink = selection.every((el) => (el.width ?? 0) > 0 && (el.height ?? 0) > 0)
  const minWidth = common((el) => el.inline['min-width'] ?? (el.minWidth === '0px' ? '' : el.minWidth))
  const isFlex = selection.every((el) => el.display === 'flex' || el.display === 'inline-flex')
  return (
    <>
      <PropertySection
        title={t('inspector.sectionLayout')}
        action={
          <Tooltip
            label={
              linked === true
                ? t('inspector.unlinkSize')
                : canLink
                  ? t('inspector.linkSize')
                  : t('inspector.linkSizeDisabled')
            }
          >
            <span>
              <Button
                variant="bare"
                size="icon-sm"
                className={cn(
                  'size-5 rounded-tag',
                  linked === true ? 'bg-ink text-paper hover:bg-ink/85 hover:text-paper' : 'text-ink-faint',
                )}
                aria-label={t('inspector.linkSize')}
                aria-pressed={linked ?? 'mixed'}
                disabled={linked !== true && !canLink}
                onClick={() => apply((el) => sizing(el).setLinked(linked !== true))}
              >
                {linked === true ? <LinkIcon size="rail" /> : <UnlinkIcon size="rail" />}
              </Button>
            </span>
          </Tooltip>
        }
      >
        <div className="grid grid-cols-2 gap-1.5">
          {(['width', 'height'] as const).map((axis) => (
            <div key={axis} className="flex min-w-0 flex-col gap-1">
              <NumberField
                label={axis === 'width' ? t('inspector.width') : t('inspector.height')}
                prefix={axis === 'width' ? 'W' : 'H'}
                value={common((el) => el[axis])}
                placeholder={placeholder}
                unit="px"
                onCommit={(v) => apply((el) => sizing(el).setSize(axis, 'fixed', v))}
              />
              <SelectField
                label={axis === 'width' ? t('inspector.widthSizing') : t('inspector.heightSizing')}
                value={common((el) => sizing(el).modeFor(axis))}
                placeholder={placeholder}
                options={sizeModes}
                onChange={(v) => apply((el) => sizing(el).setSize(axis, v))}
              />
            </div>
          ))}
        </div>
        <PropertyRow label={t('inspector.rowMinWidth')}>
          <LengthField
            label={t('inspector.minimumWidth')}
            value={minWidth}
            placeholder={minWidth === null ? t('inspector.mixed') : 'auto'}
            onCommit={(v) => apply({ 'min-width': lengthValue(v) })}
          />
        </PropertyRow>
        <PropertyRow label={t('inspector.rowDisplay')}>
          <SelectField
            label={t('inspector.display')}
            value={common(displayValue)}
            placeholder={placeholder}
            options={DISPLAYS}
            onChange={(value) => apply({ display: value })}
          />
        </PropertyRow>
        {!isFlex && (
          <>
            {selection.every((el) => el.display.includes('grid')) && (
              <PropertyRow label={t('inspector.rowGap')}>
                <NumberField
                  label={t('inspector.rowGapLabel')}
                  prefix={<RowGapIcon size="rail" />}
                  value={common((el) => el.rowGap ?? 0)}
                  placeholder={placeholder}
                  unit="px"
                  onCommit={(v) => apply({ 'row-gap': `${Math.max(0, v)}px` })}
                />
                <NumberField
                  label={t('inspector.columnGap')}
                  prefix={<ColumnGapIcon size="rail" />}
                  value={common((el) => el.columnGap ?? 0)}
                  placeholder={placeholder}
                  unit="px"
                  onCommit={(v) => apply({ 'column-gap': `${Math.max(0, v)}px` })}
                />
              </PropertyRow>
            )}
            <PaddingControls selection={selection} apply={apply} />
          </>
        )}
      </PropertySection>
      {isFlex && <FlexLayoutControls selection={selection} apply={apply} />}
    </>
  )
}
