import type { ElementInfo } from '../../lib/frameBridge'
import { useT } from '../../lib/i18n'
import { Button } from '../ui/button'
import { DropletIcon, EyeClosedIcon, EyeIcon, RadiusIcon } from '../ui/icons'
import { NumberField, PropertySection } from '../ui/property-field'
import { Switch } from '../ui/switch'
import { useCommonValues, type DesignSectionProps } from './designSection'
import type { TokenFields } from './useTokenFields'

/* the corner radius slider's span; a typed value may go past it */
const RADIUS_SLIDE = [0, 100] as const

/** Whether the layers show, how solid they are, their corners, and whether they cut off what sticks out. */
export function AppearanceSection({
  selection,
  apply,
  fields: { chip, menu },
}: Omit<DesignSectionProps, 'info'> & { fields: TokenFields }) {
  const t = useT()
  const { common, placeholder } = useCommonValues(selection)
  const visible = common((el) => el.visibility !== 'hidden')
  const clipped = common((el) => el.clipsContent)
  const radiusLiteral = (el: ElementInfo) => (el.borderRadius === null ? null : `${el.borderRadius}px`)
  return (
    <PropertySection
      title={t('inspector.sectionAppearance')}
      action={
        <Button
          variant="bare"
          size="icon-sm"
          className="size-5 rounded-tag text-ink-faint"
          aria-label={visible === false ? t('inspector.showElement') : t('inspector.hideElement')}
          title={visible === false ? t('inspector.showElement') : t('inspector.hideElement')}
          aria-pressed={visible === null ? 'mixed' : !visible}
          onClick={() => apply({ visibility: visible === false ? 'visible' : 'hidden' })}
        >
          {visible !== false ? <EyeIcon size="rail" /> : <EyeClosedIcon size="rail" />}
        </Button>
      }
    >
      <div className="grid grid-cols-2 gap-1.5">
        <NumberField
          label={t('inspector.elementOpacity')}
          max={100}
          slider={[0, 100]}
          prefix={<DropletIcon size="rail" />}
          value={common((el) => (el.opacity === null ? null : Math.round(el.opacity * 100)))}
          placeholder={placeholder}
          unit="%"
          onCommit={(v) => apply({ opacity: String(Math.min(100, Math.max(0, v)) / 100) })}
        />
        <NumberField
          label={t('inspector.cornerRadius')}
          slider={RADIUS_SLIDE}
          prefix={<RadiusIcon size="rail" />}
          value={common((el) => el.borderRadius)}
          placeholder={placeholder}
          unit="px"
          token={chip('border-radius', radiusLiteral)}
          trailing={menu('border-radius', ['radius'], radiusLiteral)}
          onCommit={(v) => apply({ 'border-radius': `${Math.max(0, v)}px` })}
        />
      </div>
      <label className="mt-2 flex h-5 cursor-pointer items-center justify-between text-caption text-ink-soft">
        {t('inspector.clipContent')}
        {clipped === null && <span className="ml-auto mr-1 text-ink-faint">{t('inspector.mixed')}</span>}
        <Switch
          size="sm"
          aria-description={clipped === null ? t('inspector.mixed') : undefined}
          aria-label={t('inspector.clipContent')}
          className="data-[state=checked]:bg-ink"
          checked={clipped === true}
          onCheckedChange={(on) => apply({ overflow: on ? 'hidden' : 'visible' })}
        />
      </label>
    </PropertySection>
  )
}
