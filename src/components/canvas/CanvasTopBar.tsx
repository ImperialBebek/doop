import { useMemo, useRef } from 'react'
import { avatarUrl } from '../../../shared/avatar'
import { api } from '../../lib/api'
import { authClient } from '../../lib/auth'
import { t as translate, useT } from '../../lib/i18n'
import { getIdentity } from '../../lib/identity'
import { presentStartFrame } from '../../lib/present'
import { roleOf, useStore } from '../../lib/store'
import { tellEditFailed } from '../../lib/tellEditFailed'
import { cn } from '../../lib/utils'
import type { CanvasLayout } from '../../hooks/use-mobile'
import { CanvasActionPills, CanvasActionsMenu, CanvasActionsSheet, type CanvasAction } from '../CanvasActions'
import { LivePresence } from '../LivePresence'
import { DoopMark } from '../Logo'
import { MainMenu } from '../MainMenu'
import { BarPill, TopBar, TopBarTitle, barPillIconBtn, barPrimaryBtn, barPrimaryCompactBtn } from '../TopBar'
import { Badge, badgeVariants } from '../ui/badge'
import { Button } from '../ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu'
import { CopyIcon, ExportIcon, ImportIcon, LinkIcon, PlayIcon, PlusIcon, ShareUpIcon } from '../ui/icons'
import { Pressable } from '../ui/pressable'
import type { CanvasDialogsState } from './useCanvasDialogs'

/* Floating pills over the canvas, which shows through the transparent
   bar: the title pill on the left, live presence centred, sharing on
   the right. Phones and tablets fold actions into the ••• sheet. */
export function CanvasTopBar({
  canvasId,
  guest,
  readOnly,
  layout,
  docked,
  hidden,
  inset,
  dialogs,
  onOpenLayers,
  onCopied,
}: {
  canvasId: string
  guest: boolean
  readOnly: boolean
  layout: CanvasLayout
  docked: boolean
  hidden: boolean
  /** with rulers on, how far in the bar floats from them */
  inset: number
  dialogs: CanvasDialogsState
  onOpenLayers: () => void
  onCopied: (message: string) => void
}) {
  const t = useT()
  const connected = useStore((s) => s.connected)
  const role = useStore(roleOf)
  const actions = useBarActions({ guest, readOnly, dialogs })
  const connectButton = cn(docked ? barPrimaryCompactBtn : barPrimaryBtn, 'shadow-ring')

  return (
    <TopBar
      variant={docked ? 'docked' : 'canvas'}
      className={cn(hidden && 'hidden')}
      style={inset ? { top: inset, left: inset } : undefined}
    >
      <div className="flex min-w-0 items-center gap-2">
        <BarPill className="min-w-0 gap-1 pr-3 pl-1">
          <MainMenu
            trigger={
              <Button
                variant="bare"
                size="icon-sm"
                className={barPillIconBtn}
                aria-label={t('actions.mainMenu')}
                title={t('actions.mainMenu')}
              >
                <DoopMark size={14} />
              </Button>
            }
          />
          <CanvasName readOnly={readOnly} />
          {readOnly && (
            <Badge tone="outline" title={t('canvas.readOnlyBadgeTitle')}>
              {role === 'comment' ? t('canvas.canComment') : t('canvas.viewOnly')}
            </Badge>
          )}
          <CanvasIdMenu canvasId={canvasId} onCopied={onCopied} />
          {connected ? (
            /* nothing to save for someone who can only look */
            !readOnly && (
              <span className="ml-1 whitespace-nowrap text-ink-faint max-lg:hidden">{t('canvas.autoSaved')}</span>
            )
          ) : (
            <span className="ml-1 whitespace-nowrap text-accent-ink">{t('canvas.reconnecting')}</span>
          )}
        </BarPill>
      </div>
      {/* the presence pill takes the bar's true centre from 1180px; below
          that the actions need it, so the pill sits in the room between the
          title and them, its status line truncating. A phone has no room. */}
      <div
        className={cn(
          'flex min-w-0 flex-1 justify-center max-sm:hidden min-[1180px]:absolute min-[1180px]:left-1/2 min-[1180px]:flex-none min-[1180px]:-translate-x-1/2',
          docked ? 'min-[1180px]:top-1' : 'min-[1180px]:top-3.5',
        )}
      >
        <Presence onRenameSelf={() => dialogs.show({ rename: true })} />
      </div>
      {layout === 'wide' ? (
        <div className="ml-auto flex flex-none items-center gap-2">
          <CanvasActionPills actions={actions} />
          {/* the bar's one black action — it opens the MCP connection modal;
              an agent connected through a view or comment link could not
              change anything, so readers are not offered it */}
          {!readOnly && (
            <Button variant="primary" className={connectButton} onClick={dialogs.openConnect}>
              <PlusIcon className="size-3.5" strokeWidth={1.4} />
              {t('canvas.connectAi')}
            </Button>
          )}
        </div>
      ) : (
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {!readOnly && (
            <Button variant="primary" className={connectButton} onClick={dialogs.openConnect}>
              <PlusIcon className="size-3.5" strokeWidth={1.4} />
              <span className="max-sm:hidden">{t('canvas.connectAi')}</span>
              <span className="sm:hidden">{t('canvas.connectAiShort')}</span>
            </Button>
          )}
          {layout === 'narrow' ? (
            <CanvasActionsMenu actions={actions} docked={docked} />
          ) : (
            <CanvasActionsSheet actions={actions} guest={guest} onOpenLayers={onOpenLayers} />
          )}
        </div>
      )}
    </TopBar>
  )
}

/* what this person can do from the bar, for each layout to draw (CanvasActions) */
function useBarActions({
  guest,
  readOnly,
  dialogs,
}: {
  guest: boolean
  readOnly: boolean
  dialogs: CanvasDialogsState
}): CanvasAction[] {
  const t = useT()
  const frameSelected = useStore((s) => !!s.selectedId)
  const sectionCount = useStore((s) => s.selectedSectionIds.length)
  const canPresent = useStore(
    (s) => !!s.selectedSectionId || !!presentStartFrame(s.canvas, s.selectedId, s.activePageId),
  )
  const presentLabel = sectionCount
    ? t(sectionCount > 1 ? 'canvas.presentFromSections' : 'canvas.presentFromSection')
    : frameSelected
      ? t('canvas.presentFromFrame')
      : canPresent
        ? t('canvas.presentPrototype')
        : t('canvas.addFrameToPresent')
  const offered: (CanvasAction | false)[] = [
    !readOnly && {
      id: 'import',
      Icon: ImportIcon,
      label: t('canvas.import'),
      title: t('canvas.importTitle'),
      run: () => dialogs.show({ import: true }),
    },
    !guest && {
      id: 'export',
      Icon: ExportIcon,
      label: t('canvas.export'),
      title: t('tools.exportTitle'),
      run: dialogs.openExport,
    },
    !guest && {
      id: 'share',
      Icon: ShareUpIcon,
      label: t('canvas.share'),
      run: () => dialogs.show({ share: true }),
    },
    { id: 'present', Icon: PlayIcon, label: presentLabel, disabled: !canPresent, run: dialogs.present },
  ]
  return offered.filter((action) => action !== false)
}

/* Who is here, read below the page: someone joining, or an agent's new status line, redraws the pill alone. */
function Presence({ onRenameSelf }: { onRenameSelf: () => void }) {
  const presences = useStore((s) => s.presences)
  const me = getIdentity()
  /* the face's photo comes from the account, not the room: our own presence
     is never in the roster */
  const { data: session } = authClient.useSession()
  const others = useMemo(
    () => Object.values(presences).filter((p) => p.clientId !== me.clientId),
    [presences, me.clientId],
  )
  return (
    <LivePresence
      me={{
        name: me.name,
        image: avatarUrl(session?.user.image),
        color: presences[me.clientId]?.color ?? 'var(--brand)',
      }}
      others={others}
      onRenameSelf={onRenameSelf}
    />
  )
}

/* The id badge in the bar opens a menu that copies the id (what agents hand
   the MCP tools) or the canvas link. */
function CanvasIdMenu({ canvasId, onCopied }: { canvasId: string; onCopied: (msg: string) => void }) {
  const t = useT()
  async function copy(text: string, msg: string) {
    try {
      await navigator.clipboard.writeText(text)
      onCopied(msg)
    } catch {
      onCopied(t('canvas.copyFailed'))
    }
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {/* Pressable forwards the trigger's ref (Badge does not), so the menu
            anchors to the badge and focus returns to it on close */}
        <Pressable
          layout="inline"
          focus="ring"
          aria-label={t('canvas.canvasIdMenu')}
          title={t('canvas.canvasIdTitle')}
          className={cn(badgeVariants({ interactive: true }), 'max-md:hidden data-[state=open]:bg-current/10')}
        >
          {canvasId}
        </Pressable>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="bottom" align="start" width="sm">
        <DropdownMenuItem onSelect={() => void copy(canvasId, t('canvas.idCopied'))}>
          <CopyIcon size="rail" />
          {t('canvas.copyId')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void copy(`${location.origin}/c/${canvasId}`, t('canvas.linkCopied'))}>
          <LinkIcon size="rail" />
          {t('canvas.copyLink')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/* The canvas title doubles as its rename field. */
function CanvasName({ readOnly }: { readOnly: boolean }) {
  const name = useStore((s) => s.canvas?.name)
  /* the last name the server took, and how many renames are still on their way to it */
  const saved = useRef<{ id: string; name: string; pending: number } | null>(null)
  return (
    <TopBarTitle
      pill
      readOnly={readOnly}
      loading={name === undefined}
      value={name ?? ''}
      onCommit={(next) => {
        const s = useStore.getState()
        const id = s.canvas?.id
        if (!id) return
        if (saved.current?.id !== id || saved.current.pending === 0)
          saved.current = { id, name: s.canvas?.name ?? '', pending: 0 }
        const track = saved.current
        track.pending++
        void api
          .renameCanvas(id, next)
          .then(
            () => {
              track.name = next
            },
            (err: unknown) => {
              /* the name on screen is what was saved: put the saved one back, unless it was renamed again */
              const now = useStore.getState()
              if (now.canvas?.id === id && now.canvas.name === next) now.renameCanvasLocal(track.name)
              tellEditFailed(translate('home.renameFailed'), { error: err, canvasId: id })
            },
          )
          .finally(() => track.pending--)
        s.renameCanvasLocal(next)
      }}
    />
  )
}
