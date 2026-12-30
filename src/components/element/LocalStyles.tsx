import { useStore as useDraftStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { editorSession } from '../../lib/editorSession'
import { useT } from '../../lib/i18n'
import { commitPartStyles, localStyleRows, type PartSelection } from '../../lib/partStyles'
import { DraftNotice, ResetPropertyButton } from '../ComponentSection'
import { PropertySection } from '../ui/property-field'

/** The styles a component instance has of its own, each with its reset, and the ones that failed to save. */
export function LocalStyles({ selection }: { selection: PartSelection }) {
  const t = useT()
  const { frame, parts } = selection
  const drafts = useDraftStore(
    editorSession().propertyDrafts,
    useShallow((all) => {
      const failed = new Map<string, string>()
      for (const [key, { command, state }] of Object.entries(all)) {
        if (
          state !== 'saving' &&
          command.frameId === frame.id &&
          'field' in command &&
          command.field !== 'text' &&
          parts.some(
            ({ identity, shapes }) =>
              identity.instanceId === command.instanceId &&
              ((parts.length > 1 && identity.part === command.part) ||
                shapes?.some(({ part }) => part === command.part)),
          )
        )
          failed.set(command.requestId, key)
      }
      return [...failed.values()]
    }),
  )
  const rows = parts.length === 1 ? localStyleRows(parts[0]!) : []
  if (!rows.length && !drafts.length) return null
  return (
    <PropertySection title={t('components.localStyles')}>
      {drafts.map((id) => (
        <DraftNotice key={id} draftId={id} locked={false} />
      ))}
      {rows.map(({ name, value, editable }) => (
        <div key={name} className="flex min-h-6 items-center gap-1.5 text-caption">
          <span className="size-1.5 shrink-0 rounded-full bg-brand" />
          <span className="min-w-0 flex-1 truncate text-ink-soft" title={name}>
            {name}
          </span>
          <span className="max-w-20 truncate font-mono text-ink" title={value}>
            {value}
          </span>
          <ResetPropertyButton
            name={name}
            disabled={!editable}
            onReset={() => void commitPartStyles(selection, [{ [name]: null }], true)}
          />
        </div>
      ))}
    </PropertySection>
  )
}
