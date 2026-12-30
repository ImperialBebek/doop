import { useRef, useState } from 'react'
import { useT } from '../../lib/i18n'
import { Input } from '../ui/input'

/** The editor owns its keys and pointer gestures while a name is being typed. */
function ItemNameInput({
  name,
  onCommit,
  onDone,
}: {
  name: string
  onCommit: (value: string) => void
  onDone: () => void
}) {
  const t = useT()
  const finished = useRef(false)
  function finish(input: HTMLInputElement, save: boolean) {
    if (finished.current) return
    finished.current = true
    if (save && input.value.trim() !== name) onCommit(input.value)
    onDone()
  }
  return (
    <Input
      autoFocus
      aria-label={t('panels.layersName')}
      variant="bare"
      inputSize="auto"
      className="h-5 w-full bg-surface px-1 text-ink shadow-elevation-1-focus desktop:text-body"
      defaultValue={name}
      onFocus={(e) => e.target.select()}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onBlur={(e) => finish(e.currentTarget, true)}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.nativeEvent.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return
        e.preventDefault()
        const tree = e.currentTarget.closest<HTMLElement>('[role="tree"]')
        finish(e.currentTarget, e.key === 'Enter')
        tree?.focus()
      }}
    />
  )
}

/** A row's name, which turns into a field while it is renamed. */
export function useItemRename(name: string, allowed: boolean, onCommit: (value: string) => void) {
  const [renaming, setRenaming] = useState(false)
  return {
    label:
      renaming && allowed ? <ItemNameInput name={name} onCommit={onCommit} onDone={() => setRenaming(false)} /> : name,
    startRename: () => {
      if (allowed) setRenaming(true)
    },
  }
}
