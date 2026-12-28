import { useEffect, useState } from 'react'
import type { McpConnectionInfo } from '../../shared/api/agentSettings'
import { api, errorMessage } from '../lib/api'
import { posthog } from '../lib/posthog'
import { timeAgo } from '../lib/time'
import { t as translate, useT } from '../lib/i18n'
import { ConfirmDialog } from './ui/alert-dialog'
import { Button } from './ui/button'
import { Note } from './ui/note'
import { CardDescription, CardHeader, CardRow, CardTitle, SettingsCard } from './ui/card'
import { UnplugIcon } from './ui/icons'

/** The "Connected agents" card of /settings?pane=keys: the MCP clients this
 *  person approved over OAuth that still hold a live token, each with a
 *  Disconnect that deletes its tokens and consent for this account. */
export function ConnectedAgents() {
  const t = useT()
  const [connections, setConnections] = useState<McpConnectionInfo[] | null>(null)
  const [error, setError] = useState('')
  /* an in-app dialog: window.confirm is a silent "cancel" in the desktop shell */
  const [confirming, setConfirming] = useState<McpConnectionInfo | null>(null)

  useEffect(() => {
    api.listMcpConnections().then(setConnections, (e: unknown) => {
      console.error(e)
      setConnections([])
      setError(errorMessage(e, translate('agentKeys.connectedLoadFailed')))
    })
  }, [])

  async function disconnect(connection: McpConnectionInfo) {
    setError('')
    try {
      await api.disconnectMcpClient(connection.clientId)
      posthog.capture('mcp_client_disconnected')
      setConnections((current) => current?.filter((c) => c.clientId !== connection.clientId) ?? null)
    } catch (e) {
      setError(errorMessage(e, t('agentKeys.connectedDisconnectFailed')))
    }
  }

  return (
    <SettingsCard>
      <CardHeader>
        <CardTitle>{t('agentKeys.connectedTitle')}</CardTitle>
        <CardDescription>{t('agentKeys.connectedDescription')}</CardDescription>
      </CardHeader>

      {error && (
        <CardRow>
          <Note tone="error">{error}</Note>
        </CardRow>
      )}

      {connections?.map((connection) => (
        <CardRow
          key={connection.clientId}
          label={connection.name}
          action={
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('agentKeys.disconnectAria', { name: connection.name })}
              onClick={() => setConfirming(connection)}
            >
              <UnplugIcon /> {t('agentKeys.disconnect')}
            </Button>
          }
        >
          <Note>
            {t('agentKeys.connectedUsed', {
              connected: timeAgo(connection.connectedAt),
              used: timeAgo(connection.lastUsedAt),
            })}
          </Note>
        </CardRow>
      ))}
      {connections && connections.length === 0 && (
        <CardRow label={t('agentKeys.noConnectedRow')}>
          <Note>{t('agentKeys.noConnectedNote')}</Note>
        </CardRow>
      )}
      <ConfirmDialog
        open={!!confirming}
        onOpenChange={(open) => !open && setConfirming(null)}
        title={t('agentKeys.disconnectConfirmTitle', { name: confirming?.name ?? '' })}
        description={t('agentKeys.disconnectConfirmDescription')}
        confirmLabel={t('agentKeys.disconnectConfirm')}
        destructive
        onConfirm={() => {
          const target = confirming
          setConfirming(null)
          if (target) void disconnect(target)
        }}
      />
    </SettingsCard>
  )
}
