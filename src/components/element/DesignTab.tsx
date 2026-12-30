import type { Frame } from '../../../shared/types'
import type { ElementInfo, GeometryEdit, InspectedLayer } from '../../lib/frameBridge'
import { useT } from '../../lib/i18n'
import type { PartSelection } from '../../lib/partStyles'
import { AppearanceSection } from './AppearanceSection'
import type { LayerStyles } from './designSection'
import { FillSection } from './FillSection'
import { LayoutSection } from './LayoutSection'
import { PositionSection } from './PositionSection'
import { StrokeSection } from './StrokeSection'
import { TextSection } from './TextSection'
import { useTokenFields } from './useTokenFields'

/** The styles of one layer, or of several at once (`layers`, the last of them the primary). */
export function DesignTab({
  frame,
  selector,
  info,
  apply,
  editGeometry,
  layers,
  editablePaint,
}: {
  frame: Frame
  selector: string
  info: ElementInfo
  layers?: InspectedLayer[]
  editablePaint?: PartSelection['paint']
  apply: (styles: LayerStyles) => void
  editGeometry: (edit: GeometryEdit) => void
}) {
  const picked = layers?.map((layer) => layer.info)
  const selection = picked ?? [info]
  const t = useT()
  const fields = useTokenFields(frame, selection, apply)
  const section = { selection, info, apply }
  /* a color picked for several layers is written once, when the picker is let go */
  const commitOnEnd = !!picked
  return (
    <>
      <PositionSection {...section} editGeometry={editGeometry} />
      <LayoutSection selection={selection} apply={apply} />
      <AppearanceSection selection={selection} apply={apply} fields={fields} />
      {editablePaint && !editablePaint.fill ? (
        <p className="p-3 text-caption text-ink-soft">{t('components.styleUnavailable')}</p>
      ) : (
        <FillSection frame={frame} selector={selector} info={info} selection={picked} apply={apply} applyEach={apply} />
      )}
      {editablePaint?.stroke !== false && <StrokeSection {...section} fields={fields} commitOnEnd={commitOnEnd} />}
      {selection.every((el) => el.hasText) && <TextSection {...section} fields={fields} commitOnEnd={commitOnEnd} />}
    </>
  )
}
