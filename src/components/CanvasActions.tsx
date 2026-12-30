import { Fragment, useState, type ComponentType } from 'react'
import { PRESENT_SHORTCUT_HINT } from '../lib/keys'
import { navigate } from '../lib/navigate'
import { useStore } from '../lib/store'
import { useT } from '../lib/i18n'
import { cn } from '../lib/utils'
import { BarDivider, BarPill, barIconBtn, barPillBtn, barPillIconBtn } from './TopBar'
import { Button } from './ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu'
import { GearIcon, LayersIcon, MoreHorizontalIcon, PrototypeModeIcon, type IconProps } from './ui/icons'
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from './ui/sheet'
import { Tooltip } from './ui/tooltip'

/** One of the canvas bar's actions. CanvasTopBar lists the ones the person has,
 *  once, and each layout draws that list its own way: the pills in a wide
 *  window, the ••• menu in a narrow one, the sheet on a phone. */
export interface CanvasAction {
  id: 'import' | 'export' | 'share' | 'present'
  Icon: ComponentType<IconProps>
  label: string
  /** the bar button's longer description, on hover */
  title?: string
  disabled?: boolean
  run: () => void
}

/** A wide window: files in one pill, sharing and Play in the next. */
export function CanvasActionPills({ actions }: { actions: CanvasAction[] }) {
  const files = actions.filter(({ id }) => id === 'import' || id === 'export')
  const showing = actions.filter(({ id }) => id === 'share' || id === 'present')
  return (
    <>
      {files.length > 0 && (
        <BarPill>
          {files.map((action, i) => (
            <Fragment key={action.id}>
              {i > 0 && <BarDivider className="mx-0.5" />}
              <PillButton action={action} />
            </Fragment>
          ))}
        </BarPill>
      )}
      <BarPill>
        {showing.map((action) =>
          action.id === 'present' ? (
            <PlayButton key={action.id} action={action} />
          ) : (
            <PillButton key={action.id} action={action} />
          ),
        )}
      </BarPill>
    </>
  )
}

function PillButton({ action: { Icon, label, title, run } }: { action: CanvasAction }) {
  return (
    <Button variant="bare" className={barPillBtn} onClick={run} title={title}>
      <Icon className="size-3.5" />
      {label}
    </Button>
  )
}

function PlayButton({ action: { Icon, label, disabled, run } }: { action: CanvasAction }) {
  const t = useT()
  return (
    <Tooltip label={disabled ? label : `${label} · ${PRESENT_SHORTCUT_HINT}`} side="bottom">
      <span className="inline-flex">
        <Button
          variant="bare"
          size="icon-sm"
          className={barPillIconBtn}
          aria-label={t('canvas.presentPrototypeLabel')}
          disabled={disabled}
          onClick={run}
        >
          <Icon className="size-3.5" />
        </Button>
      </span>
    </Tooltip>
  )
}

/** A narrow window: the same actions folded into the bar's ••• menu. */
export function CanvasActionsMenu({ actions, docked }: { actions: CanvasAction[]; docked: boolean }) {
  const t = useT()
  return (
    <DropdownMenu>
      <Tooltip label={t('canvas.canvasActions')} side="bottom" align="end">
        <DropdownMenuTrigger asChild>
          <Button
            variant={docked ? 'bare' : 'ghost'}
            size={docked ? 'icon-sm' : 'icon'}
            className={docked ? barPillIconBtn : barIconBtn}
            aria-label={t('canvas.canvasActions')}
          >
            <MoreHorizontalIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent side="bottom" align="end" width="sm">
        {actions.map(({ id, Icon, label, disabled, run }) => (
          <DropdownMenuItem key={id} disabled={disabled} onSelect={run}>
            <Icon size="rail" />
            {label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const sheetRow = 'h-11 justify-start gap-2.5 border-line bg-surface px-4'

/** A phone: a sheet with the same actions, and what the desktop keeps in its
 *  rails and tool strip (Layers, Prototype mode, settings). */
export function CanvasActionsSheet({
  actions,
  guest,
  onOpenLayers,
}: {
  actions: CanvasAction[]
  guest: boolean
  onOpenLayers: () => void
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const prototypeMode = useStore((s) => s.prototypeMode)
  const closeThen = (run: () => void) => () => {
    setOpen(false)
    run()
  }
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <Tooltip label={t('canvas.canvasActions')} side="bottom" align="end">
        <SheetTrigger asChild>
          <Button variant="ghost" size="icon" className={barIconBtn} aria-label={t('canvas.canvasActions')}>
            <MoreHorizontalIcon className="size-4" />
          </Button>
        </SheetTrigger>
      </Tooltip>
      <SheetContent
        side="bottom"
        className="gap-0 overflow-hidden rounded-t-panel border-line bg-surface p-0 pb-[env(safe-area-inset-bottom)] shadow-pop"
      >
        <div className="border-b border-line-soft px-5 py-4 pr-14">
          <SheetTitle className="text-heading font-semibold">{t('canvas.canvasActions')}</SheetTitle>
          <SheetDescription className="mt-1 text-copy text-ink-soft">
            {t('canvas.canvasActionsDescription')}
          </SheetDescription>
        </div>
        {/* the same glyphs as the desktop bar and islands; pages live
            in the Layers sheet, as on desktop */}
        <div className="grid gap-2 p-4 [&_svg]:size-3.5 [&_svg]:text-ink-soft">
          <Button variant="ghost" className={sheetRow} onClick={closeThen(onOpenLayers)}>
            <LayersIcon /> {t('canvas.layers')}
          </Button>
          {actions.map(({ id, Icon, label, disabled, run }) => (
            <Button key={id} variant="ghost" className={sheetRow} disabled={disabled} onClick={closeThen(run)}>
              <Icon /> {label}
            </Button>
          ))}
          {/* the phone's tool strip has no room for the Edit / Prototype
              switch, so Prototype mode toggles here */}
          <Button
            variant="ghost"
            className={cn(sheetRow, 'aria-pressed:bg-paper-deep')}
            aria-pressed={prototypeMode}
            onClick={closeThen(() => useStore.getState().setPrototypeMode(!prototypeMode))}
          >
            <PrototypeModeIcon /> {prototypeMode ? t('canvas.leavePrototypeMode') : t('canvas.prototypeMode')}
          </Button>
          {!guest && (
            <Button
              variant="ghost"
              className="h-11 justify-start gap-2.5 px-4 text-ink-soft"
              onClick={() => navigate('/settings')}
            >
              <GearIcon /> {t('shell.settings')}
            </Button>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
