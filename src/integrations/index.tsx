import type { ComponentType, ReactNode } from 'react'
import type { Frame } from '../../shared/types'
import type { FrameExportFormat } from '../lib/frameExport'
import type { IntegrationsStatus } from '../../shared/api/integrations'
import type { ImportSource } from '../components/ImportSources'
import { optionalIntegrations } from './optionalIntegrations'
import type { PlainMessageKey, Translate } from '../lib/i18n'
import { linearIntegration } from './linear'
import { slackIntegration } from './slack'
import { posthogIntegration } from './posthog'
import { storybookIntegration } from './storybook'

/**
 * An integration may include a settings card, an import section or both.
 * The pages enumerate clientIntegrations, including any optional entries
 * supplied during setup.
 */

export interface ExportChecklist {
  icon: ReactNode
  title: string
  lede: string
  note?: string
  action: string
}

/** The two export pickers share a destination. A dialog takes the original
 *  selection directly. Otherwise Export asks for a checklist first. */
export type ExportTarget = ImportSource & {
  first?: boolean
  frameTitle(count: number): string
  frameHint: string
  frameLede?: string
  disabledRow?(openIntegrations: () => void): ReactNode
  connectStep?(back: () => void, openIntegrations: () => void): ReactNode
} & (
    | { Dialog: ComponentType<{ frames: Frame[]; onClose(): void }> }
    | ({ checklist(count: number): ExportChecklist } & (
        | { format: FrameExportFormat }
        | { send(frames: Frame[]): Promise<void> }
      ))
  )

export interface SettingsCardProps {
  status: IntegrationsStatus
  busy: boolean
  setBusy: (busy: boolean) => void
  setStatus: (status: IntegrationsStatus) => void
  showToast: (message: string) => void
  /** open the shared "Disconnect …?" confirm; the page calls `disconnect` */
  requestDisconnect: () => void
}

export interface ImportSectionProps {
  canvasId: string
  /** Keep the modal open while a foreground import is pending. */
  busy: boolean
  setBusy: (busy: boolean) => void
  /** swap the modal to a review view (null returns to this screen) */
  setReview: (view: ReactNode | null) => void
  /** the import started and runs on as a task — close the modal */
  onImporting: (frameCount: number) => void
  onDone: (frameIds: string[], failedCount: number) => void
  onClose: () => void
  /** return to the source picker */
  onBack: () => void
}

type Settings =
  | {
      SettingsCard: ComponentType<SettingsCardProps>
      disconnectCopy: PlainMessageKey
      disconnect: () => Promise<IntegrationsStatus>
    }
  | { SettingsCard?: never; disconnectCopy?: never; disconnect?: never }

type ClientIntegrationBase = Settings & {
  id: string
  name: string
  /** the integration's mark on a paper tile (step chains, list rows) */
  Tile?: ComponentType<{ size?: number; className?: string }>
  /** its row in the import modal's source picker (with `ImportSection`);
   *  `icon` is its `AppIcon` at the list's 32px */
  importSource?: Omit<ImportSource, 'id'> | ((t: Translate) => Omit<ImportSource, 'id'>)
  importPosition?: 'file' | 'end'
  /** A pasted link can go directly to its integration, even from Website. */
  importLink?: {
    matches(url: string): boolean
    action: PlainMessageKey
    progress: string
    run(canvasId: string, url: string): Promise<{ created: string[] } | { error: ReactNode }>
  }
  isConnected(status: IntegrationsStatus): boolean
  ImportSection?: ComponentType<ImportSectionProps>
  /** drawn in the stage's world layer, over the frames (world coordinates) */
  StageOverlay?: ComponentType
  /** rows at the end of a frame's right-click menu (on its name, or on any
   *  element inside it); renders null to offer none */
  FrameMenuItem?: ComponentType<{ frame: Frame }>
}

/** An automation-capable integration must bring its own tile — step chains
 *  and list rows would otherwise have nothing honest to show for it. */
export type ClientIntegration =
  | (ClientIntegrationBase & { automationPull?: undefined })
  | (ClientIntegrationBase & {
      Tile: ComponentType<{ size?: number; className?: string }>
      automationPull: {
        /** the add-step tile's line */
        blurb: string
        /** what a pull lands, e.g. "Frames" */
        subtitle: string
        placeholder: string
        /** the source field on the step */
        field: 'url'
      }
    })

export const clientIntegrations: ClientIntegration[] = [
  ...optionalIntegrations,
  linearIntegration,
  slackIntegration,
  posthogIntegration,
  storybookIntegration,
]
