import { cn } from '@/lib/utils'
import type { ElementInfo, GeometryEdit } from '../../lib/frameBridge'
import { useT } from '../../lib/i18n'
import { Button } from '../ui/button'
import {
  AlignCenterHorizontalIcon,
  AlignCenterVerticalIcon,
  AlignEndHorizontalIcon,
  AlignEndVerticalIcon,
  AlignStartHorizontalIcon,
  AlignStartVerticalIcon,
  FlipHorizontal2Icon,
  FlipVertical2Icon,
  RotationIcon,
} from '../ui/icons'
import { FieldUnit, NumberField, PropertyRow, PropertySection, SelectField, StaticField } from '../ui/property-field'
import { useCommonValues, type DesignSectionProps } from './designSection'

const POSITIONS = ['static', 'relative', 'absolute', 'fixed', 'sticky']
const LAYER_ALIGNS = [
  { axis: 'x', edge: 'start', label: 'inspector.alignLayerLeft', Icon: AlignStartVerticalIcon },
  { axis: 'x', edge: 'center', label: 'inspector.centerLayerHorizontally', Icon: AlignCenterVerticalIcon },
  { axis: 'x', edge: 'end', label: 'inspector.alignLayerRight', Icon: AlignEndVerticalIcon },
  { axis: 'y', edge: 'start', label: 'inspector.alignLayerTop', Icon: AlignStartHorizontalIcon },
  { axis: 'y', edge: 'center', label: 'inspector.centerLayerVertically', Icon: AlignCenterHorizontalIcon },
  { axis: 'y', edge: 'end', label: 'inspector.alignLayerBottom', Icon: AlignEndHorizontalIcon },
] as const

function parentLayout(info: ElementInfo): string {
  const p = info.parent
  if (!p) return ''
  if (p.display === 'grid' || p.display === 'inline-grid') return 'grid'
  if (p.display === 'flex' || p.display === 'inline-flex') return `flex ${p.flexDirection.replace('-reverse', '')}`
  return p.display
}

/** Where the layers stand in their parent: aligned, placed, turned and flipped. */
export function PositionSection({
  selection,
  info,
  apply,
  editGeometry,
}: DesignSectionProps & { editGeometry: (edit: GeometryEdit) => void }) {
  const t = useT()
  const { multiple, common, placeholder } = useCommonValues(selection)
  return (
    <>
      <PropertySection title={t('inspector.sectionAlignment')}>
        <div className="flex gap-1" role="group" aria-label={t('inspector.layerAlignment')}>
          {LAYER_ALIGNS.map(({ axis, edge, label, Icon }) => (
            <Button
              key={`${axis}-${edge}`}
              variant="bare"
              size="icon-sm"
              className="h-[26px] min-w-0 flex-1 rounded-row bg-sub text-ink-soft hover:bg-paper-deep"
              aria-label={t(label)}
              title={t('inspector.withinParent', { label: t(label) })}
              disabled={!selection.every((el) => el.geometry.canAlign)}
              onClick={() => editGeometry({ kind: 'align', axis, edge })}
            >
              <Icon size="rail" />
            </Button>
          ))}
        </div>
      </PropertySection>
      <PropertySection title={t('inspector.sectionPosition')}>
        <div className="grid grid-cols-2 gap-1.5" title={t('inspector.positionTitle')}>
          <NumberField
            label={t('inspector.xPosition')}
            min={-Infinity}
            prefix="X"
            value={common((el) => el.geometry.x)}
            placeholder={placeholder}
            unit="px"
            disabled={!selection.every((el) => el.geometry.enabled)}
            onCommit={(value) => editGeometry({ kind: 'position', axis: 'x', value })}
          />
          <NumberField
            label={t('inspector.yPosition')}
            min={-Infinity}
            prefix="Y"
            value={common((el) => el.geometry.y)}
            placeholder={placeholder}
            unit="px"
            disabled={!selection.every((el) => el.geometry.enabled)}
            onCommit={(value) => editGeometry({ kind: 'position', axis: 'y', value })}
          />
        </div>
        <div className="mt-1.5 grid grid-cols-2 gap-1.5">
          <NumberField
            label={t('inspector.rotation')}
            min={-Infinity}
            prefix={<RotationIcon size="rail" />}
            value={common((el) => el.geometry.rotation)}
            placeholder={placeholder}
            unit="°"
            disabled={!selection.every((el) => el.geometry.enabled)}
            onCommit={(value) => editGeometry({ kind: 'rotate', value })}
          />
          <div className="grid grid-cols-2 gap-1.5">
            {(['x', 'y'] as const).map((axis) => {
              const Icon = axis === 'x' ? FlipHorizontal2Icon : FlipVertical2Icon
              const label = axis === 'x' ? t('inspector.flipHorizontally') : t('inspector.flipVertically')
              const pressed = common((el) => (axis === 'x' ? el.geometry.scaleX : el.geometry.scaleY) < 0)
              return (
                <Button
                  key={axis}
                  variant="bare"
                  size="icon-sm"
                  aria-label={label}
                  title={label}
                  aria-pressed={pressed ?? 'mixed'}
                  disabled={!selection.every((el) => el.geometry.enabled)}
                  className={cn(
                    'h-[26px] w-full rounded-row bg-sub text-ink-soft hover:bg-paper-deep',
                    pressed && 'bg-paper-deep text-ink',
                  )}
                  onClick={() => editGeometry({ kind: 'flip', axis })}
                >
                  <Icon size="rail" />
                </Button>
              )
            })}
          </div>
        </div>
        <PropertyRow label={t('inspector.rowType')}>
          <SelectField
            label={t('inspector.positionType')}
            value={common((el) => el.position)}
            placeholder={placeholder}
            options={POSITIONS.map((p) => ({ value: p, label: p }))}
            onChange={(value) => apply({ position: value })}
          />
        </PropertyRow>
        {!multiple && (
          <PropertyRow label={t('inspector.rowOrder')}>
            <StaticField>
              {info.index}
              <FieldUnit>
                {t('inspector.orderOf', { count: info.count })}
                {parentLayout(info) && ` · ${parentLayout(info)}`}
              </FieldUnit>
            </StaticField>
          </PropertyRow>
        )}
      </PropertySection>
    </>
  )
}
