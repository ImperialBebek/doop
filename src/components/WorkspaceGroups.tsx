import { useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { WorkspaceDetail, WorkspaceMember } from '../../shared/types'
import type { UserGroup } from '../../shared/folders'
import { api, errorMessage } from '../lib/api'
import { posthog } from '../lib/posthog'
import { routeQuery } from '../lib/queries'
import { useT } from '../lib/i18n'
import { LoadFailed } from './LoadFailed'
import { Avatar } from './ui/avatar'
import { Button } from './ui/button'
import { CardBody, CardDescription, CardHeader, CardTitle, SettingsCard } from './ui/card'
import { Checkbox } from './ui/checkbox'
import { ConfirmDialog } from './ui/alert-dialog'
import { IconButton } from './ui/icon-button'
import { EditIcon, GroupIcon, PlusIcon, TrashIcon, XIcon } from './ui/icons'
import { Input } from './ui/input'
import { PersonRow } from './ui/list'
import { Modal, ModalActions, ModalLede, ModalSpacer, ModalTitle } from './ui/modal'
import { SearchField } from './ui/search-field'
import { Skeleton } from './ui/skeleton'

/**
 * Workspace → Groups: the named sets of members that folders are shared with
 * (shared/folders.ts). Admins make, rename and delete them and choose who is
 * in each; someone added or removed gains or loses what the group was given.
 */
export function WorkspaceGroups({ ws, onToast }: { ws: WorkspaceDetail; onToast: (message: string) => void }) {
  const t = useT()
  const admin = ws.role !== 'member'
  const query = useQuery(routeQuery('GET /api/workspaces/:id/groups', { id: ws.id }))
  const groups = query.data?.groups
  const change = useMutation({
    mutationFn: (write: () => Promise<unknown>) => write(),
    onError: (error) => onToast(errorMessage(error, t('folders.groupFailed'))),
  })
  const busy = change.isPending
  const [name, setName] = useState('')
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
  const [deleting, setDeleting] = useState<UserGroup | null>(null)
  const [addingTo, setAddingTo] = useState<string | null>(null)
  const adding = groups?.find((g) => g.id === addingTo)
  // Escape closes the name field, and a browser may blur a field as it is removed: that blur must not save.
  const renameCancelled = useRef(false)

  function create() {
    const clean = name.trim()
    if (!clean || busy) return
    change.mutate(
      async () => {
        await api.createGroup(ws.id, clean)
        posthog.capture('group_created')
      },
      { onSuccess: () => setName('') },
    )
  }

  /** Saves the name being edited (Enter, or leaving the field); an empty or unchanged one just closes the field. */
  function rename() {
    const target = renaming
    if (!target || busy || renameCancelled.current) return
    const clean = target.name.trim()
    if (!clean || clean === groups?.find((g) => g.id === target.id)?.name) {
      setRenaming(null)
      return
    }
    change.mutate(() => api.renameGroup(ws.id, target.id, clean), { onSuccess: () => setRenaming(null) })
  }

  const memberName = (userId: string) => ws.members.find((m) => m.userId === userId)?.name ?? '…'

  return (
    <>
      <SettingsCard>
        <CardHeader>
          <CardTitle>{t('folders.groupsTitle')}</CardTitle>
          <CardDescription>{t('folders.groupsDescription')}</CardDescription>
        </CardHeader>
        {admin ? (
          <CardBody className="flex flex-col gap-2 sm:flex-row">
            <Input
              variant="well"
              className="flex-1 sm:max-w-[360px]"
              placeholder={t('folders.groupNamePlaceholder')}
              value={name}
              maxLength={80}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => event.key === 'Enter' && create()}
              aria-label={t('folders.groupNameAria')}
            />
            <Button variant="primary" disabled={busy || !name.trim()} onClick={create}>
              {t('folders.createGroup')}
            </Button>
          </CardBody>
        ) : (
          <CardBody>
            <p className="text-label text-ink-faint">{t('folders.groupsAdminsOnly')}</p>
          </CardBody>
        )}
      </SettingsCard>

      <LoadFailed queries={[query]} fallback={t('folders.groupsLoadFailed')} className="mt-5 max-w-[1000px]" />
      {query.isPending && <Skeleton shape="card" className="mt-5 max-w-[1000px]" />}
      {groups?.length === 0 ? (
        <SettingsCard tone="dashed">
          <CardHeader>
            <CardTitle>{t('folders.noGroups')}</CardTitle>
            <CardDescription>{t('folders.noGroupsBody')}</CardDescription>
          </CardHeader>
        </SettingsCard>
      ) : (
        groups?.map((group) => {
          return (
            <SettingsCard key={group.id}>
              <CardHeader className="flex flex-row items-center gap-2.5">
                <GroupIcon size="rail" className="text-ink-soft" aria-hidden />
                {renaming?.id === group.id ? (
                  <Input
                    variant="well"
                    className="max-w-[320px] flex-1"
                    autoFocus
                    value={renaming.name}
                    maxLength={80}
                    disabled={busy}
                    onChange={(event) => setRenaming({ id: group.id, name: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') rename()
                      if (event.key === 'Escape') {
                        renameCancelled.current = true
                        setRenaming(null)
                      }
                    }}
                    onBlur={rename}
                    aria-label={t('folders.groupNameAria')}
                  />
                ) : (
                  <CardTitle className="min-w-0 flex-1 truncate">{group.name}</CardTitle>
                )}
                {admin && (
                  <>
                    <Button
                      size="sm"
                      disabled={busy}
                      aria-label={t('folders.addMembersAria', { name: group.name })}
                      onClick={() => setAddingTo(group.id)}
                    >
                      <PlusIcon size="rail" aria-hidden />
                      {t('folders.addMembers')}
                    </Button>
                    <IconButton
                      size="sm"
                      aria-label={t('folders.renameGroup')}
                      disabled={busy}
                      onClick={() => {
                        renameCancelled.current = false
                        setRenaming({ id: group.id, name: group.name })
                      }}
                    >
                      <EditIcon width={14} height={14} />
                    </IconButton>
                    <IconButton
                      variant="danger"
                      size="sm"
                      aria-label={t('folders.deleteGroup')}
                      disabled={busy}
                      onClick={() => setDeleting(group)}
                    >
                      <TrashIcon width={14} height={14} />
                    </IconButton>
                  </>
                )}
              </CardHeader>
              <CardBody className="flex flex-col gap-[2px]">
                {group.memberIds.length === 0 && <p className="text-label text-ink-faint">{t('folders.groupEmpty')}</p>}
                {group.memberIds.map((userId) => {
                  const member = ws.members.find((m) => m.userId === userId)
                  return (
                    <PersonRow
                      key={userId}
                      className="py-1.5"
                      avatar={<Avatar name={member?.name ?? '?'} image={member?.image} size={28} />}
                      name={member?.name ?? '…'}
                      detail={member?.email}
                      trailing={
                        admin ? (
                          <IconButton
                            variant="danger"
                            size="sm"
                            aria-label={t('folders.removeMember', { name: memberName(userId), group: group.name })}
                            disabled={busy}
                            onClick={() => change.mutate(() => api.removeGroupMember(ws.id, group.id, userId))}
                          >
                            <XIcon width={14} height={14} />
                          </IconButton>
                        ) : undefined
                      }
                    />
                  )
                })}
              </CardBody>
            </SettingsCard>
          )
        })
      )}

      {adding && <AddGroupMembersModal ws={ws} group={adding} onClose={() => setAddingTo(null)} />}

      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={t('folders.deleteGroupTitle', { name: deleting?.name ?? '' })}
        description={t('folders.deleteGroupDescription')}
        confirmLabel={t('folders.deleteGroup')}
        destructive
        onConfirm={() => {
          const target = deleting
          setDeleting(null)
          if (target) change.mutate(() => api.deleteGroup(ws.id, target.id))
        }}
      />
    </>
  )
}

/** Matches a member by name or email, ignoring case. */
function matches(member: WorkspaceMember, query: string) {
  const needle = query.trim().toLowerCase()
  return !needle || member.name.toLowerCase().includes(needle) || member.email.toLowerCase().includes(needle)
}

/**
 * Picks workspace members who are not in `group` yet and adds them in one go.
 * People are added one request at a time; if one fails the modal stays open
 * with the error, and whoever was already added stays added.
 */
function AddGroupMembersModal({ ws, group, onClose }: { ws: WorkspaceDetail; group: UserGroup; onClose: () => void }) {
  const t = useT()
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())

  const outside = ws.members.filter((m) => !group.memberIds.includes(m.userId))
  const shown = outside.filter((m) => matches(m, query))
  const chosen = outside.filter((m) => picked.has(m.userId))
  const add = useMutation({
    mutationFn: async () => {
      for (const { userId } of chosen) await api.addGroupMember(ws.id, group.id, userId)
      posthog.capture('group_members_added', { count: chosen.length })
    },
    onSuccess: onClose,
  })
  const busy = add.isPending

  function toggle(userId: string) {
    setPicked((current) => {
      const next = new Set(current)
      if (!next.delete(userId)) next.add(userId)
      return next
    })
  }

  return (
    <Modal size="sm" onClose={onClose} showClose={!busy}>
      <ModalTitle className="min-w-0">{t('folders.addMembersTitle', { name: group.name })}</ModalTitle>
      <ModalLede>{t('folders.addMembersLede', { workspace: ws.name })}</ModalLede>
      {outside.length === 0 ? (
        <p className="mt-4 text-copy text-ink-soft">{t('folders.addMembersNone', { workspace: ws.name })}</p>
      ) : (
        <>
          <SearchField
            className="mt-4"
            autoFocus
            value={query}
            placeholder={t('folders.addMembersSearch')}
            aria-label={t('folders.addMembersSearch')}
            onChange={(event) => setQuery(event.target.value)}
          />
          <ul className="mt-3 flex max-h-[44vh] flex-col gap-[2px] overflow-y-auto">
            {shown.map((member) => (
              <li key={member.userId}>
                <label className="relative flex cursor-pointer items-center gap-3 rounded-row px-2 py-1.5 hover:bg-paper-deep">
                  <Checkbox
                    checked={picked.has(member.userId)}
                    disabled={busy}
                    onChange={() => toggle(member.userId)}
                    aria-label={member.name}
                  />
                  <PersonRow
                    className="flex-1"
                    avatar={<Avatar name={member.name} image={member.image} size={28} />}
                    name={member.name}
                    detail={member.email}
                  />
                </label>
              </li>
            ))}
            {shown.length === 0 && (
              <li className="px-2 py-1.5 text-label text-ink-faint">{t('folders.addMembersNoMatch', { query })}</li>
            )}
          </ul>
        </>
      )}
      {add.error && (
        <p className="mt-2 text-label text-accent-ink">{errorMessage(add.error, t('folders.groupFailed'))}</p>
      )}
      <ModalActions>
        <ModalSpacer />
        <Button onClick={onClose} disabled={busy}>
          {t('common.cancel')}
        </Button>
        <Button variant="primary" disabled={busy || chosen.length === 0} onClick={() => add.mutate()}>
          {chosen.length > 0 ? t('folders.addMembersConfirm', { count: chosen.length }) : t('folders.add')}
        </Button>
      </ModalActions>
    </Modal>
  )
}
