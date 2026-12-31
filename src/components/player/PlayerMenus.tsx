import { Fragment, useState } from 'react'
import type { SectionDestination } from '../../../shared/prototype'
import { sectionChoices } from '../../lib/prototypeSections'
import { useT } from '../../lib/i18n'
import { isProtoScaling, jumpTargets, type ProtoScaling } from '../../lib/prototypePlayer'
import { useStore } from '../../lib/store'
import { cn } from '../../lib/utils'
import {
  DropdownMenu,
  DropdownMenuCaption,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'
import { IconButton } from '../ui/icon-button'
import { ChevronDownIcon, ScalingIcon, SectionIcon } from '../ui/icons'
import { Pressable } from '../ui/pressable'
import { menuLayer, playerBtn } from './playerStyles'
import { interactiveScreen } from './screenFocus'

/* a closed menu hands the keys back to the prototype: the screen that
   takes them gets the focus; with none up, the button keeps it */
function focusScreen(e: Event) {
  const screen = interactiveScreen()
  if (!screen) return
  e.preventDefault()
  screen.focus()
}

/** The current screen's name, and a menu of every frame to jump to: a jump
 *  is a navigation with no transition, so Back returns from it. */
export function FrameMenu({
  currentId,
  label,
  onPick,
  onSection,
}: {
  currentId: string | undefined
  label: string
  onPick: (frameId: string) => void
  onSection: (section: SectionDestination) => void
}) {
  const t = useT()
  const canvas = useStore((s) => s.canvas)
  /* worked out only while the menu shows: the canvas changes under a
     playing prototype all the time (streams, peers' edits) */
  const [open, setOpen] = useState(false)
  const groups = open && canvas ? jumpTargets(canvas) : []
  const titled = groups.length > 1
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild data-proto-menu-trigger="" onKeyDown={(e) => e.stopPropagation()}>
        <Pressable
          className="flex max-w-[220px] min-w-0 items-center gap-1 rounded-pill px-2 py-1 text-caption text-code-ink/80 hover:bg-white/10 hover:text-code-ink"
          aria-label={t('panels.protoJumpTo')}
          data-proto-frame-menu=""
        >
          <span className="truncate" data-proto-current="">
            {label}
          </span>
          <ChevronDownIcon size={12} className="shrink-0" />
        </Pressable>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        width="lg"
        align="start"
        className={cn(menuLayer, 'max-h-[min(70vh,480px)] overflow-y-auto')}
        data-proto-menu=""
        onKeyDown={(e) => e.stopPropagation()}
        onCloseAutoFocus={focusScreen}
      >
        <DropdownMenuRadioGroup value={currentId ?? ''}>
          {groups.map(({ page, frames }, index) => (
            <Fragment key={page.id}>
              {index > 0 && <DropdownMenuSeparator />}
              {titled && <DropdownMenuCaption>{page.name}</DropdownMenuCaption>}
              {sectionChoices(page).map(({ value, label, section }) => (
                <DropdownMenuItem key={value} data-proto-section={value} onSelect={() => onSection(section)}>
                  <SectionIcon size="rail" />
                  <span className="truncate">{label}</span>
                </DropdownMenuItem>
              ))}
              {frames.map((frame) => (
                <DropdownMenuRadioItem
                  key={frame.id}
                  value={frame.id}
                  data-proto-jump={frame.id}
                  onSelect={() => onPick(frame.id)}
                >
                  <span className="truncate">{frame.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </Fragment>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** How the player scales its screens: the two recommended choices, then
 *  the scaled ones. */
export function ScalingMenu({ scaling, onChange }: { scaling: ProtoScaling; onChange: (next: ProtoScaling) => void }) {
  const t = useT()
  const pick = (value: string) => isProtoScaling(value) && onChange(value)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild data-proto-menu-trigger="" onKeyDown={(e) => e.stopPropagation()}>
        <IconButton size="sm" className={playerBtn} aria-label={t('panels.protoScaling')}>
          <ScalingIcon size="rail" />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        width="md"
        className={menuLayer}
        data-proto-menu=""
        onKeyDown={(e) => e.stopPropagation()}
        onCloseAutoFocus={focusScreen}
      >
        <DropdownMenuRadioGroup value={scaling} onValueChange={pick}>
          <DropdownMenuCaption>{t('panels.protoScalingRecommended')}</DropdownMenuCaption>
          <DropdownMenuRadioItem value="actual">{t('panels.protoScaleActual')}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="responsive">{t('panels.protoScaleResponsive')}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="auto" description={t('panels.protoScaleAutoHint')}>
            {t('panels.protoScaleAuto')}
          </DropdownMenuRadioItem>
          <DropdownMenuSeparator />
          <DropdownMenuCaption>{t('panels.protoScalingOther')}</DropdownMenuCaption>
          <DropdownMenuRadioItem value="fit-width">{t('panels.protoScaleFitWidth')}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="fit">{t('panels.protoScaleFit')}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="fill">{t('panels.protoScaleFill')}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
