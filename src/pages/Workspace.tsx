import { useEffect, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { WorkspaceDetail, WorkspaceRole } from '../../shared/types'
import { billedSeats, formatUsd, TEAM_SEAT_PRICE, type WorkspaceStatus } from '../../shared/billing'
import { navigate } from '../lib/navigate'
import { useUrlParam } from '../hooks/use-url-param'
import { api, ApiError, errorMessage, paywalledWorkspace } from '../lib/api'
import { authClient } from '../lib/auth'
import { cancelLibraryResume, confirmLibraryResume } from '../lib/libraryResume'
import { takeNameAfterCheckout } from '../lib/upgrade'
import { posthog } from '../lib/posthog'
import { routeQuery, type Change, type Changes } from '../lib/queries'
import { AppRail, railLayout, workspacePanesFor, type WorkspacePane } from '../components/AppRail'
import { LoadFailed } from '../components/LoadFailed'
import { NameWorkspaceModal, UpgradeModal } from '../components/WorkspaceModals'
import { SeatStepper } from '../components/SeatStepper'
import { Avatar } from '../components/ui/avatar'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Callout } from '../components/ui/callout'
import { CardBody, CardDescription, CardHeader, CardRow, CardTitle, SettingsCard } from '../components/ui/card'
import { ConfirmDialog } from '../components/ui/alert-dialog'
import { Input } from '../components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select'
import { PersonRow } from '../components/ui/list'
import { Skeleton } from '../components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '../components/ui/tabs'
import { Toast } from '../components/ui/toast'
import { ChevronRightIcon } from '../components/ui/icons'
import { FontLibrary } from '../components/FontLibrary'
import { CustomAgents } from '../components/CustomAgents'
import { Skills } from '../components/Skills'
import { WorkspaceLibraries } from '../components/WorkspaceLibraries'
import { FrameStatusesCard } from '../components/FrameStatusesCard'
import { WorkspaceGroups } from '../components/WorkspaceGroups'
import type { RouteBody } from '../../shared/api'
import type { GivenRole } from '../../shared/api/workspaces'
import { DashContent, DashHeader, DashLayout, DashMain, DashSubtitle, DashTitle } from '../components/ui/dash'
import { timeAgo } from '../lib/time'
import { getLocale, t as translate, useT, type PlainMessageKey } from '../lib/i18n'

type Pane = WorkspacePane

const PANES: readonly string[] = [
  'members',
  'groups',
  'fonts',
  'agents',
  'libraries',
  'billing',
  'general',
] satisfies Pane[]

function isPane(value: string | null): value is Pane {
  return value !== null && PANES.includes(value)
}

const STATUS_LABEL = {
  inactive: 'workspace.statusInactive',
  trialing: 'workspace.statusTrialing',
  active: 'workspace.statusActive',
  past_due: 'workspace.statusPastDue',
  canceled: 'workspace.statusCanceled',
} as const satisfies Record<WorkspaceStatus, PlainMessageKey>

/* the role as a badge or an invite line says it, lower case like the value */
const ROLE_LABEL = {
  owner: 'workspace.roleOwner',
  admin: 'workspace.roleAdmin',
  member: 'workspace.roleMember',
} as const satisfies Record<WorkspaceRole, PlainMessageKey>

/* the phone's pane switcher, where billing has room for one word */
const TAB_LABEL = {
  members: 'workspace.people',
  groups: 'folders.groupsTitle',
  fonts: 'workspace.fonts',
  agents: 'workspace.agents',
  libraries: 'workspace.libraries',
  billing: 'workspace.billing',
  general: 'workspace.general',
} as const satisfies Record<Pane, PlainMessageKey>

/** A date in the app's language. */
function dateText(at: number): string {
  return new Date(at).toLocaleDateString(getLocale())
}

/**
 * One workspace's settings, in the dashboard shell: who is in it, what it
 * costs, and the name. Stripe's hosted pages do the money — this page only
 * opens them and mirrors what they did. It is also where Checkout lands
 * back (?checkout=success), so the plan takes effect on the screen they see.
 */
export function Workspace({ workspaceId }: { workspaceId: string }) {
  const t = useT()
  const { data: session } = authClient.useSession()
  const meId = session?.user.id
  const [upgrade, setUpgrade] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  /* paid for a workspace the upgrade modal named with a placeholder: ask for the real name */
  const [naming, setNaming] = useState(false)
  /* the checkout round-trip lands here with its outcome in the query; read
     once, then clean the URL in the effect below */
  const [landing] = useState(() => {
    const q = new URLSearchParams(location.search)
    return {
      checkout: q.get('checkout'),
      sessionId: q.get('session_id') ?? undefined,
    }
  })
  const [picked, setPane] = useUrlParam('pane', { defaultValue: 'members', validate: isPane })

  /* back from checkout: pulls the subscription rather than wait for the webhook; the page is read after it */
  const paidFor = useMutation({
    mutationFn: () => api.syncWorkspaceBilling(workspaceId, landing.sessionId),
    onSuccess: (summary) => {
      if (!summary.active || !summary.plan) return
      posthog.capture('workspace_plan_activated', { workspaceId, interval: summary.interval })
      showToast(translate('workspace.planActive'))
      /* they were on the way to a component library when the plan came up:
         back to that canvas, where the Components panel picks it up */
      const back = confirmLibraryResume(workspaceId)
      if (back) navigate(back)
    },
    onError: console.error,
  })
  const query = useQuery({
    ...routeQuery('GET /api/workspaces/:id', { id: workspaceId }),
    enabled: landing.checkout !== 'success' || paidFor.isSuccess || paidFor.isError,
  })
  const ws = query.data
  const missing = query.error instanceof ApiError && query.error.status === 404
  /* for the rail, so a rename or a new plan shows in its row too */
  const spaces = useQuery(routeQuery('GET /api/workspaces'))

  const pullSubscription = paidFor.mutate
  useEffect(() => {
    if (!landing.checkout) return
    const url = new URL(location.href)
    url.searchParams.delete('checkout')
    url.searchParams.delete('session_id')
    url.searchParams.set('pane', 'billing')
    navigate(url.pathname + url.search + url.hash, { replace: true })
    if (landing.checkout === 'success') pullSubscription()
    else if (landing.checkout === 'canceled') {
      cancelLibraryResume(workspaceId)
      showToast(translate('workspace.checkoutCanceled'))
    }
  }, [landing, workspaceId, pullSubscription])

  const paid = ws?.role === 'owner' && ws.active && !!ws.plan
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the note is in the browser's storage, and reading it takes it
    if (paid && takeNameAfterCheckout(workspaceId)) setNaming(true)
  }, [paid, workspaceId])

  function showToast(message: string) {
    setToast(message)
    window.setTimeout(() => setToast(null), 3200)
  }

  const change = useMutation({
    mutationFn: ({ write }: Change) => write(),
    onSuccess: (said) => {
      if (said) showToast(said)
    },
    onError: (caught, { failed }) => {
      /* every 402 on this page means the same thing */
      if (paywalledWorkspace(caught))
        setUpgrade(t('workspace.needsPlan', { name: ws?.name ?? t('workspace.thisWorkspace') }))
      else showToast(errorMessage(caught, failed))
    },
  })

  const admin = ws ? ws.role !== 'member' : false
  const isOwner = ws?.role === 'owner'
  /* billing and settings are for the owner and admins; anyone else asking
     for them (a stale link) sees the people */
  const panes = workspacePanesFor(ws?.role)
  const pane: Pane = !ws || panes.includes(picked) ? picked : 'members'

  if (missing) {
    return (
      <DashLayout className={railLayout}>
        <AppRail active={null} />
        <DashMain className="[background:var(--paper)]">
          <DashHeader variant="bare" />
          <DashContent>
            <DashTitle>{t('workspace.notFound')}</DashTitle>
            <DashSubtitle>{t('workspace.notFoundBody')}</DashSubtitle>
            <Button className="mt-5" onClick={() => navigate('/')}>
              {t('workspace.backToCanvases')}
            </Button>
          </DashContent>
        </DashMain>
      </DashLayout>
    )
  }

  return (
    <DashLayout className={railLayout}>
      {/* the app rail, lit on this workspace, with its panes open under its row */}
      <AppRail
        active={`ws:${workspaceId}`}
        workspaces={spaces.data?.workspaces}
        workspacePane={pane}
        onWorkspacePane={setPane}
      />

      <DashMain className="[background:var(--paper)]">
        <DashHeader variant="bare">
          <nav className="flex items-center gap-2 text-body text-ink-faint" aria-label={t('workspace.breadcrumb')}>
            <Button
              variant="link"
              size="sm"
              className="px-0 py-0 text-body font-normal text-ink-faint hover:text-ink"
              onClick={() => navigate('/')}
            >
              {t('workspace.home')}
            </Button>
            <ChevronRightIcon size={12} />
            <b className="truncate font-semibold text-ink">{ws?.name ?? '…'}</b>
          </nav>
        </DashHeader>

        <DashContent>
          <div className="flex items-start gap-4 md:items-end">
            <div className="min-w-0">
              <DashTitle className="truncate">{ws?.name ?? '…'}</DashTitle>
              <DashSubtitle>
                {ws
                  ? `${t('workspace.memberCount', { count: ws.memberCount })} · ${t('workspace.canvasCount', {
                      count: ws.canvasCount,
                    })} · ${ws.billing.enabled ? t(STATUS_LABEL[ws.status]) : t('workspace.selfHostedIncluded')}`
                  : '…'}
              </DashSubtitle>
            </div>
          </div>

          <Tabs value={pane} onValueChange={(next) => setPane(next as Pane)} className="mt-4 flex md:hidden">
            <TabsList variant="card">
              {panes.map((p) => (
                <TabsTrigger key={p} value={p}>
                  {t(TAB_LABEL[p])}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>

          {ws && ws.billing.enabled && !ws.active && (
            <Callout className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center">
              <span className="flex-1">
                <b>{t('workspace.noPlanYet')}</b> {t('workspace.noPlanBody')}
                {ws.status === 'canceled' ? t('workspace.canceledBody') : ''}
              </span>
              {isOwner && (
                <Button variant="primary" size="sm" onClick={() => setUpgrade('')}>
                  {ws.status === 'canceled' ? t('workspace.reactivate') : t('workspace.choosePlan')}
                </Button>
              )}
            </Callout>
          )}
          {ws && ws.status === 'past_due' && (
            <Callout tone="error" className="mt-4">
              <b>{t('workspace.paymentFailed')}</b> {t('workspace.paymentFailedBody')}
            </Callout>
          )}

          <LoadFailed queries={[query]} fallback={t('workspace.loadFailed')} className="mt-5 max-w-[1000px]" />
          {!ws ? (
            query.isPending && <Skeleton shape="card" className="mt-5 max-w-[1000px]" />
          ) : pane === 'members' ? (
            <MembersPane ws={ws} meId={meId} admin={admin} change={change} />
          ) : pane === 'groups' ? (
            <WorkspaceGroups ws={ws} onToast={showToast} />
          ) : pane === 'fonts' ? (
            <FontLibrary workspaceId={ws.id} />
          ) : pane === 'agents' ? (
            <>
              <CustomAgents workspaceId={ws.id} />
              <Skills workspaceId={ws.id} />
            </>
          ) : pane === 'libraries' ? (
            <WorkspaceLibraries workspaceId={ws.id} onToast={showToast} />
          ) : pane === 'billing' ? (
            <BillingPane ws={ws} isOwner={isOwner} change={change} onUpgrade={() => setUpgrade('')} />
          ) : (
            <GeneralPane ws={ws} admin={admin} isOwner={isOwner} change={change} />
          )}
        </DashContent>
      </DashMain>

      {naming && ws && <NameWorkspaceModal workspace={ws} onClose={() => setNaming(false)} />}

      {upgrade !== null && (
        <UpgradeModal
          workspaceId={workspaceId}
          reason={upgrade || undefined}
          onClose={() => {
            /* a plan may have been bought meanwhile, in another tab */
            setUpgrade(null)
            void query.refetch()
            void spaces.refetch()
          }}
        />
      )}
      {toast && <Toast>{toast}</Toast>}
    </DashLayout>
  )
}

/* ---- people ---- */

function MembersPane({
  ws,
  meId,
  admin,
  change,
}: {
  ws: WorkspaceDetail
  meId?: string
  admin: boolean
  change: Changes
}) {
  const t = useT()
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<GivenRole>('member')
  const [removing, setRemoving] = useState<{ userId: string; name: string } | null>(null)
  const busy = change.isPending

  function invite() {
    const clean = email.trim()
    if (!clean || busy) return
    change.mutate({
      failed: t('workspace.inviteFailed'),
      write: async () => {
        const result = await api.inviteToWorkspace(ws.id, clean, role)
        posthog.capture('workspace_member_invited', { pending: 'invite' in result })
        setEmail('')
        if ('member' in result) return t('workspace.invitedMember', { name: result.member.name })
        return t(result.emailed ? 'workspace.inviteEmailed' : 'workspace.invitePending', { email: clean })
      },
    })
  }

  const changeRole = (userId: string, next: GivenRole) =>
    change.mutate({
      failed: t('workspace.roleChangeFailed'),
      write: async () => void (await api.setWorkspaceRole(ws.id, userId, next)),
    })

  const remove = (userId: string) =>
    change.mutate({
      failed: t('workspace.removeFailed'),
      write: async () => {
        await api.removeWorkspaceMember(ws.id, userId)
        if (userId === meId) navigate('/')
      },
    })

  const revoke = (inviteId: string) =>
    change.mutate({
      failed: t('workspace.revokeFailed'),
      write: async () => void (await api.revokeWorkspaceInvite(ws.id, inviteId)),
    })

  return (
    <SettingsCard>
      <CardHeader>
        <CardTitle>{t('workspace.people')}</CardTitle>
        <CardDescription>
          {t('workspace.peopleDescription')}
          {ws.billing.enabled ? t('workspace.oneSeatEach') : ''}
        </CardDescription>
        {admin && (
          <div className="mt-4 flex flex-col items-stretch gap-2 sm:flex-row">
            <Input
              variant="well"
              className="flex-1"
              placeholder={t('workspace.inviteByEmail')}
              type="email"
              value={email}
              disabled={busy}
              onChange={(event) => setEmail(event.target.value)}
              onKeyDown={(event) => event.key === 'Enter' && invite()}
              aria-label={t('workspace.emailToInvite')}
            />
            <Select value={role} disabled={busy} onValueChange={(value) => setRole(value as GivenRole)}>
              <SelectTrigger aria-label={t('workspace.role')}>
                <SelectValue />
              </SelectTrigger>
              <RoleOptions />
            </Select>
            <Button variant="primary" className="justify-center" disabled={busy || !email.trim()} onClick={invite}>
              {t('workspace.invite')}
            </Button>
          </div>
        )}
      </CardHeader>
      <div>
        {ws.members.map((m) => {
          const self = m.userId === meId
          const isOwnerRow = m.role === 'owner'
          return (
            <CardRow
              key={m.userId}
              className="py-3"
              action={
                isOwnerRow ? (
                  <Badge tone="accent">{t('workspace.roleOwner')}</Badge>
                ) : admin ? (
                  <>
                    <Select
                      value={m.role}
                      disabled={busy}
                      onValueChange={(value) => changeRole(m.userId, value as GivenRole)}
                    >
                      <SelectTrigger size="sm" aria-label={t('workspace.roleOf', { name: m.name })}>
                        <SelectValue />
                      </SelectTrigger>
                      <RoleOptions />
                    </Select>
                    <Button
                      variant="bare-danger"
                      size="sm"
                      disabled={busy}
                      onClick={() => setRemoving({ userId: m.userId, name: self ? 'yourself' : m.name })}
                    >
                      {self ? t('workspace.leave') : t('workspace.remove')}
                    </Button>
                  </>
                ) : (
                  <>
                    <Badge>{t(ROLE_LABEL[m.role])}</Badge>
                    {self && (
                      <Button
                        variant="bare-danger"
                        size="sm"
                        disabled={busy}
                        onClick={() => setRemoving({ userId: m.userId, name: 'yourself' })}
                      >
                        {t('workspace.leave')}
                      </Button>
                    )}
                  </>
                )
              }
            >
              <PersonRow
                className="flex-1"
                avatar={<Avatar name={m.name} image={m.image} size={32} />}
                name={self ? t('workspace.you', { name: m.name }) : m.name}
                detail={t('workspace.emailJoined', { email: m.email, time: timeAgo(m.addedAt) })}
              />
            </CardRow>
          )
        })}
        {ws.invites.length > 0 && (
          <CardBody className="border-t border-line-soft bg-paper/60">
            <span className="text-caption text-ink-faint">{t('workspace.waitingToSignUp')}</span>
            {ws.invites.map((inv) => (
              <div key={inv.id} className="mt-2 flex items-center gap-3 text-body">
                <span className="min-w-0 flex-1 truncate">
                  {inv.email}{' '}
                  <span className="text-ink-faint">
                    {t('workspace.invitedBy', { role: t(ROLE_LABEL[inv.role]), name: inv.invitedByName })}
                  </span>
                </span>
                <Button variant="bare" size="sm" disabled={busy} onClick={() => revoke(inv.id)}>
                  {t('workspace.revoke')}
                </Button>
              </div>
            ))}
          </CardBody>
        )}
      </div>
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={
          removing?.userId === meId
            ? t('workspace.leaveTitle', { name: ws.name })
            : t('workspace.removeTitle', { name: removing?.name ?? '' })
        }
        description={removing?.userId === meId ? t('workspace.leaveDescription') : t('workspace.removeDescription')}
        confirmLabel={removing?.userId === meId ? t('workspace.leaveWorkspace') : t('workspace.remove')}
        destructive
        onConfirm={() => {
          if (removing) remove(removing.userId)
          setRemoving(null)
        }}
      />
    </SettingsCard>
  )
}

/* ---- plan & billing ---- */

function BillingPane({
  ws,
  isOwner,
  change,
  onUpgrade,
}: {
  ws: WorkspaceDetail
  isOwner: boolean
  change: Changes
  onUpgrade: () => void
}) {
  const t = useT()
  const busy = change.isPending
  /* the seats the owner is about to pay for; null while unchanged */
  const [seatDraft, setSeatDraft] = useState<number | null>(null)
  const perSeat = ws.interval ? TEAM_SEAT_PRICE[ws.interval] : TEAM_SEAT_PRICE.month
  const people = Math.max(1, ws.memberCount)
  /* the stepper edits the minimum the owner pays for; the bill is that or the
     people, whichever is larger, so a minimum below the people releases it */
  const minimum = seatDraft ?? ws.seatsBought
  const billed = billedSeats(minimum, people)
  const changingSeats = seatDraft !== null && seatDraft !== ws.seatsBought

  const paid = ws.plan === 'team' && ws.status !== 'inactive'

  function saveSeats() {
    if (seatDraft === null) return
    change.mutate(
      {
        failed: t('plans.seatsFailed'),
        write: async () => {
          await api.setWorkspaceSeats(ws.id, seatDraft)
          posthog.capture('workspace_seats_changed', { workspaceId: ws.id, seats: seatDraft })
          return t('plans.seatsUpdated')
        },
      },
      { onSuccess: () => setSeatDraft(null) },
    )
  }

  const portal = () =>
    change.mutate({
      failed: t('workspace.portalFailed'),
      write: async () => {
        posthog.capture('workspace_portal_opened')
        const { url } = await api.workspacePortal(ws.id)
        location.assign(url)
      },
    })

  const sync = () =>
    change.mutate({
      failed: t('workspace.refreshFailed'),
      write: async () => {
        await api.syncWorkspaceBilling(ws.id)
        return t('workspace.upToDate')
      },
    })

  return (
    <SettingsCard>
      <CardHeader>
        <CardTitle>{t('workspace.planBilling')}</CardTitle>
        <CardDescription>
          {ws.billing.enabled ? t('workspace.billingDescription') : t('workspace.billingDisabledDescription')}
        </CardDescription>
      </CardHeader>
      <CardRow label={t('workspace.plan')}>
        <b className="text-copy">
          {paid
            ? t('workspace.planTeam')
            : ws.billing.enabled
              ? t('workspace.planPersonal')
              : t('workspace.planSelfHosted')}
        </b>
        {ws.billing.enabled && (
          <Badge
            tone={
              ws.status === 'active' || ws.status === 'trialing'
                ? 'accent'
                : ws.status === 'past_due'
                  ? 'banned'
                  : 'default'
            }
          >
            {t(STATUS_LABEL[ws.status])}
          </Badge>
        )}
        {ws.cancelAtPeriodEnd && ws.currentPeriodEnd && (
          <span className="text-label text-ink-faint">
            {t('workspace.endsOn', { date: dateText(ws.currentPeriodEnd) })}
          </span>
        )}
      </CardRow>
      {paid && (
        <>
          <CardRow label={t('workspace.seats')}>
            {isOwner && <SeatStepper value={minimum} min={1} disabled={busy} onChange={setSeatDraft} />}
            <span className="text-copy">
              {t('workspace.seatsMath', { seats: billed, price: formatUsd(perSeat) })}{' '}
              <b>{formatUsd(billed * perSeat)}</b>{' '}
              {ws.interval === 'year' ? t('workspace.perYear') : t('workspace.perMonth')}
            </span>
            {changingSeats ? (
              <Button size="sm" variant="primary" onClick={saveSeats} disabled={busy}>
                {t('plans.updateSeats')}
              </Button>
            ) : (
              <span className="text-label text-ink-faint">
                {ws.seats !== billed
                  ? t('workspace.seatsCatchUp', { count: ws.memberCount })
                  : t('plans.seatsInUse', { count: ws.memberCount, seats: billed })}
              </span>
            )}
          </CardRow>
          {ws.currentPeriodEnd && (
            <CardRow label={ws.cancelAtPeriodEnd ? t('workspace.ends') : t('workspace.renews')}>
              <span className="text-copy">{dateText(ws.currentPeriodEnd)}</span>
            </CardRow>
          )}
        </>
      )}
      {ws.billing.enabled && (
        <CardRow label={t('workspace.manage')}>
          {isOwner ? (
            <>
              {!ws.active || !paid ? (
                <Button variant="primary" onClick={onUpgrade}>
                  {ws.status === 'canceled' ? t('workspace.reactivateTeam') : t('workspace.choosePlan')}
                </Button>
              ) : null}
              {ws.billing.portal && (
                <Button onClick={portal} disabled={busy}>
                  {busy ? t('workspace.opening') : t('workspace.manageOnStripe')}
                </Button>
              )}
              {ws.billing.portal && (
                <Button variant="ghost" onClick={sync} disabled={busy}>
                  {t('workspace.refresh')}
                </Button>
              )}
              <span className="text-label text-ink-faint">{t('workspace.stripePortalNote')}</span>
            </>
          ) : (
            <span className="text-body text-ink-soft">{t('workspace.ownerHoldsBilling')}</span>
          )}
        </CardRow>
      )}
    </SettingsCard>
  )
}

/* ---- general ---- */

function GeneralPane({
  ws,
  admin,
  isOwner,
  change,
}: {
  ws: WorkspaceDetail
  admin: boolean
  isOwner: boolean
  change: Changes
}) {
  const t = useT()
  const [name, setName] = useState(ws.name)
  /* a rename from elsewhere (or fresh details over cached ones) updates the
     field unless it is being edited */
  const [seenName, setSeenName] = useState(ws.name)
  if (ws.name !== seenName) {
    setSeenName(ws.name)
    if (name === seenName) setName(ws.name)
  }
  const busy = change.isPending
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmLinkSharingOff, setConfirmLinkSharingOff] = useState(false)

  const update = (patch: RouteBody<'PATCH /api/workspaces/:id'>, saved: string, failed: string, event?: string) =>
    change.mutate({
      failed,
      write: async () => {
        await api.updateWorkspace(ws.id, patch)
        if (event) posthog.capture(event, { policy: Object.values(patch)[0] })
        return saved
      },
    })

  function rename() {
    const clean = name.trim()
    if (clean && clean !== ws.name && !busy)
      update({ name: clean }, t('workspace.renamed'), t('workspace.renameFailed'))
  }

  const setLibraryPublish = (libraryPublish: WorkspaceDetail['libraryPublish']) =>
    update({ libraryPublish }, t('workspace.libraryPublishSaved'), t('workspace.libraryPublishFailed'))
  const setLinkSharing = (linkSharing: WorkspaceDetail['linkSharing']) =>
    update(
      { linkSharing },
      t('workspace.linkSharingSaved'),
      t('workspace.linkSharingFailed'),
      'workspace_link_sharing_changed',
    )
  const setApprovals = (approvals: WorkspaceDetail['approvals']) =>
    update({ approvals }, t('folders.settingSaved'), t('folders.settingFailed'), 'workspace_approvals_changed')
  const setPersonalCanvases = (personalCanvases: WorkspaceDetail['personalCanvases']) =>
    update(
      { personalCanvases },
      t('folders.settingSaved'),
      t('folders.settingFailed'),
      'workspace_personal_canvases_changed',
    )

  const remove = () =>
    change.mutate({
      failed: t('workspace.deleteFailed'),
      write: async () => {
        await api.deleteWorkspace(ws.id)
        posthog.capture('workspace_deleted')
        navigate('/')
      },
    })

  return (
    <>
      <SettingsCard>
        <CardHeader>
          <CardTitle>{t('workspace.general')}</CardTitle>
          <CardDescription>{t('workspace.generalDescription')}</CardDescription>
        </CardHeader>
        <CardRow
          label={t('workspace.name')}
          action={
            admin ? (
              <Button size="sm" disabled={busy || !name.trim() || name.trim() === ws.name} onClick={rename}>
                {t('common.save')}
              </Button>
            ) : undefined
          }
        >
          <Input
            variant="well"
            className="max-w-[360px]"
            value={name}
            maxLength={80}
            disabled={!admin || busy}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => event.key === 'Enter' && rename()}
            aria-label={t('workspace.workspaceName')}
          />
        </CardRow>
        <CardRow label={t('workspace.created')}>
          <span className="text-body text-ink-soft">{timeAgo(ws.createdAt)}</span>
        </CardRow>
        {admin && (
          <CardRow
            label={t('workspace.libraryPublish')}
            control={
              <Select
                value={ws.libraryPublish}
                disabled={busy}
                onValueChange={(value) => setLibraryPublish(value as WorkspaceDetail['libraryPublish'])}
              >
                <SelectTrigger className="w-full" aria-label={t('workspace.libraryPublishAria')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="everyone">{t('workspace.libraryPublishEveryone')}</SelectItem>
                  <SelectItem value="admins">{t('workspace.libraryPublishAdmins')}</SelectItem>
                </SelectContent>
              </Select>
            }
          />
        )}
        {admin && (
          <CardRow
            label={t('workspace.linkSharing')}
            control={
              <Select
                value={ws.linkSharing}
                disabled={busy}
                onValueChange={(value) =>
                  value === 'off' ? setConfirmLinkSharingOff(true) : setLinkSharing('allowed')
                }
              >
                <SelectTrigger className="w-full" aria-label={t('workspace.linkSharingAria')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="allowed">{t('workspace.linkSharingAllowed')}</SelectItem>
                  <SelectItem value="off">{t('workspace.linkSharingOff')}</SelectItem>
                </SelectContent>
              </Select>
            }
          >
            <span className="text-label text-ink-faint">
              {ws.linkSharing === 'off' ? t('workspace.linkSharingOffHint') : t('workspace.linkSharingAllowedHint')}
            </span>
          </CardRow>
        )}
        {admin && (
          <CardRow
            label={t('folders.approvals')}
            control={
              <Select
                value={ws.approvals}
                disabled={busy}
                onValueChange={(value) => setApprovals(value as WorkspaceDetail['approvals'])}
              >
                <SelectTrigger className="w-full" aria-label={t('folders.approvalsAria')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="editors">{t('folders.approvalsEditors')}</SelectItem>
                  <SelectItem value="approvers">{t('folders.approvalsApprovers')}</SelectItem>
                </SelectContent>
              </Select>
            }
          >
            <span className="text-label text-ink-faint">
              {ws.approvals === 'approvers' ? t('folders.approvalsApproversHint') : t('folders.approvalsEditorsHint')}
            </span>
          </CardRow>
        )}
        {admin && (
          <CardRow
            label={t('folders.personalCanvases')}
            control={
              <Select
                value={ws.personalCanvases}
                disabled={busy}
                onValueChange={(value) => setPersonalCanvases(value as WorkspaceDetail['personalCanvases'])}
              >
                <SelectTrigger className="w-full" aria-label={t('folders.personalCanvasesAria')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="allowed">{t('folders.personalAllowed')}</SelectItem>
                  <SelectItem value="off">{t('folders.personalOff')}</SelectItem>
                </SelectContent>
              </Select>
            }
          >
            <span className="text-label text-ink-faint">
              {ws.personalCanvases === 'off' ? t('folders.personalOffHint') : t('folders.personalAllowedHint')}
            </span>
          </CardRow>
        )}
      </SettingsCard>
      <FrameStatusesCard ws={ws} admin={admin} change={change} />
      {isOwner && (
        <SettingsCard tone="flat" className="border-accent-ink/30">
          <CardHeader>
            <CardTitle className="text-accent-ink">{t('workspace.deleteWorkspace')}</CardTitle>
            <CardDescription>
              {t('workspace.deleteDescription')}
              {ws.billing.enabled && ws.plan ? t('workspace.deleteCancelsTeam') : ''}
            </CardDescription>
          </CardHeader>
          <CardBody>
            <Button variant="danger" disabled={busy} onClick={() => setConfirmDelete(true)}>
              {t('workspace.deleteNamed', { name: ws.name })}
            </Button>
          </CardBody>
        </SettingsCard>
      )}
      <ConfirmDialog
        open={confirmLinkSharingOff}
        onOpenChange={setConfirmLinkSharingOff}
        title={t('workspace.linkSharingOffTitle')}
        description={t('workspace.linkSharingOffDescription')}
        confirmLabel={t('workspace.linkSharingOffConfirm')}
        destructive
        onConfirm={() => {
          setConfirmLinkSharingOff(false)
          setLinkSharing('off')
        }}
      />
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t('workspace.deleteTitle', { name: ws.name })}
        description={t('workspace.deleteConfirmDescription')}
        confirmLabel={t('workspace.deleteWorkspace')}
        destructive
        onConfirm={() => {
          setConfirmDelete(false)
          remove()
        }}
      />
    </>
  )
}

/** The roles an admin can hand out; the owner is not one of them. */
function RoleOptions() {
  const t = useT()
  return (
    <SelectContent>
      <SelectItem value="member">{t('workspace.member')}</SelectItem>
      <SelectItem value="admin">{t('workspace.admin')}</SelectItem>
    </SelectContent>
  )
}
