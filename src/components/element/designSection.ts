import { commonValue } from '../../lib/cssValues'
import type { ElementInfo, StylePatch } from '../../lib/frameBridge'
import { useT } from '../../lib/i18n'

/** The styles to give every picked layer, or what each gets from its own values. */
export type LayerStyles = StylePatch | ((info: ElementInfo) => StylePatch)

/** What each section of the design tab reads and writes. */
export interface DesignSectionProps {
  /** the picked layers; the section shows the last one's values where it cannot show all */
  selection: ElementInfo[]
  info: ElementInfo
  apply: (styles: LayerStyles) => void
}

/** Reads one value over all picked layers: null, shown as "Mixed", where they disagree. */
export function useCommonValues(selection: ElementInfo[]) {
  const t = useT()
  const multiple = selection.length > 1
  return {
    multiple,
    common: <V>(read: (el: ElementInfo) => V) => commonValue(selection, read),
    placeholder: multiple ? t('inspector.mixed') : undefined,
  }
}
