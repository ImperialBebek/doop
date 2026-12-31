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
import { zhCN as extra } from '../../../integrations/optionalMessages'

const defaults = {
  exportTitle: '从 Doop 导出',
  exportPdfSource: 'PDF 文档',
  exportPdfSourceBlurb: '每个画框生成一页矢量图，文本仍可选择。',
  exportLede: '选择文档类型，然后选择要导出的画框。',
  exportWait: '{seconds} 秒后重试导出 {label}…',
  exportSaved: '已保存 {saved}/{total} 个 {label} 文件',
  frameExportLede: panels.frameExportLede,
  planImport: plans.rowImportWeb,
  planExport: plans.rowExportFiles,
  planRowImportTools: '',
  planRowExportTools: '',
}

export const zhCN: Catalog = {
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
