import type { Catalog } from '..'
import { common } from './common'
import { settings } from './settings'
import { shell } from './shell'
import { home } from './home'
import { rail } from './rail'
import { connect } from './connect'
import { auth } from './auth'
import { account } from './account'
import { agentKeys } from './agentKeys'
import { webhooks } from './webhooks'
import { fonts } from './fonts'
import { agents } from './agents'
import { skills } from './skills'
import { models } from './models'
import { canvas } from './canvas'
import { stage } from './stage'
import { colorPicker } from './colorPicker'
import { inspector } from './inspector'
import { panels } from './panels'
import { automations } from './automations'
import { workspace } from './workspace'
import { community } from './community'
import { admin } from './admin'
import { ui } from './ui'
import { components } from './components'
import { onboarding } from './onboarding'
import { actions } from './actions'
import { plans } from './plans'
import { folders } from './folders'
import { ptBR as extra } from '../../../integrations/optionalMessages'

const defaults = {
  exportTitle: 'Exportar do Doop',
  exportPdfSource: 'Documento PDF',
  exportPdfSourceBlurb: 'Uma página vetorial por frame, o texto continua selecionável.',
  exportLede: 'Escolha um tipo de documento e selecione os frames para exportar.',
  exportWait: 'Nova tentativa de exportar {label} em {seconds} s…',
  exportSaved: 'Arquivos {label} salvos: {saved}/{total}',
  frameExportLede: panels.frameExportLede,
  planImport: plans.rowImportWeb,
  planExport: plans.rowExportFiles,
  planRowImportTools: '',
  planRowExportTools: '',
}

export const ptBR: Catalog = {
  common,
  settings,
  shell,
  home,
  rail,
  connect,
  auth,
  account,
  agentKeys,
  webhooks,
  fonts,
  agents,
  skills,
  models,
  canvas,
  stage,
  inspector,
  colorPicker,
  panels,
  automations,
  workspace,
  community,
  admin,
  ui,
  components,
  tools: { ...defaults, ...extra },
  onboarding,
  actions,
  plans,
  folders,
}
