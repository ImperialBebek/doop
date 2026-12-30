import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { AgentKeyInfo } from '../../shared/api/agentSettings'
import { api, errorMessage } from '../lib/api'
import { posthog } from '../lib/posthog'
import { routeQuery } from '../lib/queries'
import { timeAgo } from '../lib/time'
import { useT } from '../lib/i18n'
import { LoadFailed } from './LoadFailed'
import { ConfirmDialog } from './ui/alert-dialog'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Note } from './ui/note'
import { CodeBlock } from './ui/code-block'
import { CardDescription, CardHeader, CardRow, CardTitle, SettingsCard } from './ui/card'
import { TrashIcon } from './ui/icons'

/* same fixed-column-on-desktop rhythm as the other settings cards */

/** The MCP config a headless client needs, with the key in place. Shown once,
 *  right after minting — the moment the person actually has the secret. */
function headlessConfig(secret: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        doop: { type: 'http', url: `${location.origin}/mcp`, headers: { Authorization: `Bearer ${secret}` } },
      },
    },
    null,
    2,
  )
}

/** The "Agent keys" pane of /settings: mint, list and revoke the bearer
 *  credentials headless MCP clients (Mastra, n8n, CI) connect with. The
 *  secret appears exactly once, in the mint response — after that the list
 *  knows only each key's first characters. */
export function AgentKeys() {
  const t = useT()
  const query = useQuery(routeQuery('GET /api/agent-keys'))
  const keys = query.data
  const [name, setName] = useState('')
  /* the one moment the full secret exists client-side */
  const [minted, setMinted] = useState<{ id: string; secret: string } | null>(null)
  /* the key awaiting "are you sure" — an in-app dialog, since window.confirm
     is a silent "cancel" in the desktop shell's webview */
  const [confirmRevoke, setConfirmRevoke] = useState<AgentKeyInfo | null>(null)

  const mint = useMutation({
    mutationFn: () => api.createAgentKey(name),
    onSuccess: ({ id, secret }) => {
      posthog.capture('agent_key_created')
      setName('')
      setMinted({ id, secret })
    },
  })
  const revoke = useMutation({
    mutationFn: (key: AgentKeyInfo) => api.deleteAgentKey(key.id),
    onSuccess: (_, key) => {
      posthog.capture('agent_key_revoked')
      if (minted?.id === key.id) setMinted(null)
    },
  })

  return (
    <SettingsCard>
      <CardHeader>
        <CardTitle>{t('agentKeys.title')}</CardTitle>
        <CardDescription>{t('agentKeys.description')}</CardDescription>
      </CardHeader>

      <CardRow
        label={t('agentKeys.newKeyRow')}
        action={
          <Button size="sm" disabled={mint.isPending} onClick={() => mint.mutate()}>
            {mint.isPending ? t('agentKeys.creating') : t('agentKeys.createKey')}
          </Button>
        }
        control={
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('agentKeys.namePlaceholder')}
            maxLength={60}
            aria-label={t('agentKeys.nameAria')}
          />
        }
      >
        {mint.error && <Note tone="error">{errorMessage(mint.error, t('agentKeys.createFailed'))}</Note>}
        {revoke.error && <Note tone="error">{errorMessage(revoke.error, t('agentKeys.revokeFailed'))}</Note>}
        <LoadFailed queries={[query]} fallback={t('agentKeys.loadFailed')} />
      </CardRow>

      {minted && (
        <CardRow label={t('agentKeys.yourNewKey')}>
          <div className="min-w-0 flex-1">
            <Note tone="success">{t('agentKeys.copyNow')}</Note>
            <CodeBlock className="mt-2" text={minted.secret} />
            <p className="mb-1.5 mt-3 text-caption font-medium text-ink-faint">{t('agentKeys.headlessConfigLabel')}</p>
            <CodeBlock text={headlessConfig(minted.secret)} />
          </div>
        </CardRow>
      )}

      {keys?.map((key) => (
        <CardRow
          key={key.id}
          label={key.name}
          action={
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('agentKeys.revokeAria', { name: key.name })}
              onClick={() => setConfirmRevoke(key)}
            >
              <TrashIcon /> {t('agentKeys.revoke')}
            </Button>
          }
        >
          <span className="font-mono text-body text-ink-soft">{key.start}…</span>
          <Note>
            {key.lastUsedAt
              ? t('agentKeys.createdLastUsed', { created: timeAgo(key.createdAt), used: timeAgo(key.lastUsedAt) })
              : t('agentKeys.createdNeverUsed', { created: timeAgo(key.createdAt) })}
          </Note>
        </CardRow>
      ))}
      {keys && keys.length === 0 && !minted && (
        <CardRow label={t('agentKeys.noKeysRow')}>
          <Note>{t('agentKeys.noKeysNote')}</Note>
        </CardRow>
      )}
      <ConfirmDialog
        open={!!confirmRevoke}
        onOpenChange={(open) => !open && setConfirmRevoke(null)}
        title={t('agentKeys.revokeConfirmTitle', { name: confirmRevoke?.name ?? '' })}
        description={t('agentKeys.revokeConfirmDescription')}
        confirmLabel={t('agentKeys.revokeConfirm')}
        destructive
        onConfirm={() => {
          const target = confirmRevoke
          setConfirmRevoke(null)
          if (target) revoke.mutate(target)
        }}
      />
    </SettingsCard>
  )
}
