import { useState, type ReactNode } from 'react'
import type { ModelKeyKind } from '../../shared/api/modelAccounts'
import { isCustomProviderKind, type CustomProviderKind } from '../../shared/customProvider'
import { useT } from '../lib/i18n'
import { useLocalAgent } from '../lib/localAgent'
import { posthog } from '../lib/posthog'
import { isDesktopShell } from '../lib/shell'
import { CliAgentRow, useCliAgentConnected } from './CliAgentRow'
import { AvailableRow, ConnectionSection } from './ConnectionTable'
import { CustomProviderForm } from './CustomProviderForm'
import { LocalClaudeRow } from './LocalClaude'
import { ChatgptRow } from './models/ChatgptRow'
import { CustomProviderRow } from './models/CustomProviderRow'
import { KeyRow } from './models/KeyRow'
import { MistralSubRow } from './models/MistralSubRow'
import { useModelAccounts } from './models/useModelAccounts'
import { AppIcon, type AppIconBrand } from './ui/brand-mark'
import { Button } from './ui/button'

interface Entry {
  connected: boolean
  node: ReactNode
}

export function ModelAccountPanel({ onChange }: { onChange?: () => void }) {
  const t = useT()
  const desktop = isDesktopShell()
  const page = useModelAccounts(onChange)
  const { view, accountOf } = page
  const localState = useLocalAgent()
  const openCodeConnected = useCliAgentConnected('opencode')
  const [openKey, setOpenKey] = useState<ModelKeyKind | null>(null)
  const [customForm, setCustomForm] = useState<'new' | CustomProviderKind | null>(null)

  if (!view) return null

  const keyRow = (
    kind: ModelKeyKind,
    brand: AppIconBrand,
    title: string,
    short: string,
    placeholder: string,
  ): Entry => ({
    connected: !!accountOf(kind),
    node: (
      <KeyRow
        key={kind}
        page={page}
        kind={kind}
        title={title}
        short={short}
        mark={<AppIcon brand={brand} />}
        placeholder={placeholder}
        open={openKey === kind}
        onOpen={() => setOpenKey(kind)}
        onClose={() => setOpenKey(null)}
      />
    ),
  })
  /* Browser requests can run on a connected desktop even when this device cannot run them locally. */
  const planConnected = desktop
    ? !!localState.native?.connected && !!localState.native.enabled
    : !!localState.preference?.enabled

  const entries: Entry[] = [
    ...(view.chatgptEnabled !== false
      ? [{ connected: !!accountOf('chatgpt'), node: <ChatgptRow key="chatgpt" page={page} /> }]
      : []),
    ...(view.mistralSubEnabled !== false
      ? [{ connected: !!accountOf('mistral-sub'), node: <MistralSubRow key="mistral-sub" page={page} /> }]
      : []),
    keyRow('openai-key', 'openai', t('models.openaiKeyTitle'), t('models.openaiKeyShort'), 'sk-…'),
    keyRow('openrouter-key', 'openrouter', t('models.openrouterKeyTitle'), t('models.openrouterKeyShort'), 'sk-or-…'),
    keyRow('gemini-key', 'gemini', t('models.geminiKeyTitle'), t('models.geminiKeyShort'), 'AIza…'),
    keyRow('deepseek-key', 'deepseek', t('models.deepseekKeyTitle'), t('models.deepseekKeyShort'), 'sk-…'),
    keyRow('kimi-key', 'kimi', t('models.kimiKeyTitle'), t('models.kimiKeyShort'), 'sk-…'),
    keyRow('kimi-code', 'kimi', t('models.kimiCodeTitle'), t('models.kimiCodeShort'), t('models.kimiCodePlaceholder')),
    keyRow(
      'mistral-key',
      'mistral',
      t('models.mistralKeyTitle'),
      t('models.mistralKeyShort'),
      t('models.mistralKeyPlaceholder'),
    ),
    {
      connected: planConnected,
      node: (
        <LocalClaudeRow
          key="claude-local"
          isDefault={page.isDefault('claude-local')}
          onMakeDefault={() => void page.makeDefault('claude-local')}
          onChange={page.refresh}
        />
      ),
    },
    {
      connected: openCodeConnected,
      node: (
        <CliAgentRow
          key="opencode-local"
          agent="opencode"
          isDefault={page.isDefault('opencode-local')}
          onMakeDefault={() => void page.makeDefault('opencode-local')}
          onChange={page.refresh}
        />
      ),
    },
    keyRow('anthropic-key', 'claude', t('models.claudeKeyTitle'), t('models.claudeKeyShort'), 'sk-ant-…'),
    ...view.accounts.flatMap((account) => {
      const { kind, custom } = account
      if (!isCustomProviderKind(kind) || !custom) return []
      const onEdit = () => setCustomForm(kind)
      const node = <CustomProviderRow key={kind} page={page} account={account} custom={custom} onEdit={onEdit} />
      return [{ connected: true, node }]
    }),
  ]
  /* A connected custom provider must leave room to add another. */
  if (view.customProviders !== false) {
    entries.push({
      connected: false,
      node: (
        <AvailableRow
          key="custom-provider"
          mark={<AppIcon brand="headless" />}
          name={t('models.customRowTitle')}
          sub={t('models.customRowShort')}
          action={
            <Button size="sm" onClick={() => setCustomForm('new')} disabled={page.busy}>
              {t('models.customAddAction')}
            </Button>
          }
        />
      ),
    })
  }
  const connected = entries.filter((entry) => entry.connected)
  const unconnected = entries.filter((entry) => !entry.connected)
  const editing = customForm && customForm !== 'new' ? accountOf(customForm) : undefined

  return (
    <div className="mt-4 flex flex-col gap-7 sm:mt-5">
      {connected.length > 0 ? (
        <ConnectionSection title={t('models.connectedTitle')}>{connected.map((entry) => entry.node)}</ConnectionSection>
      ) : (
        <p className="ml-1 text-body text-ink-soft">{t('models.noConnections')}</p>
      )}
      {unconnected.length > 0 && (
        <ConnectionSection title={t('models.addConnection')}>
          {unconnected.map((entry) => entry.node)}
        </ConnectionSection>
      )}
      {page.paneError && (
        <p role="alert" className="ml-1 text-body text-accent-ink">
          {page.paneError}
        </p>
      )}
      {customForm && (customForm === 'new' || editing) && (
        <CustomProviderForm
          {...(editing ? { provider: editing } : {})}
          onClose={() => setCustomForm(null)}
          onSaved={(next) => {
            const added = customForm === 'new'
            page.settle(next)
            setCustomForm(null)
            posthog.capture(added ? 'custom_provider_added' : 'custom_provider_edited')
          }}
        />
      )}
    </div>
  )
}
