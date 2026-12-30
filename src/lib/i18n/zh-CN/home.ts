import type { Catalog } from '..'

export const home: Catalog['home'] = {
  /* header */
  import: '导入',
  newCanvas: '新建画布',
  newShort: '新建',
  hidePromptBox: '隐藏提示框',
  hidePromptBoxTitle: '隐藏提示框？',
  hidePromptBoxLede: '这会从首页工作台隐藏提示框，你可以随时在“设置 → 通用”中重新开启。',

  /* failures and toasts */
  createCanvasFailed: '无法创建画布',
  startCanvasFailed: '无法打开画布',
  startImportFailed: '无法启动导入',
  briefNotQueued: '需求未能加入队列——请重试发送',
  duplicateFailed: '无法复制画布',
  shareFailed: '无法打开分享窗口',
  linkCopied: '画布链接已复制',
  movedTo: '已移至 {name}',
  movedToFallback: '该工作区',
  movedToPersonal: '已移至个人空间',

  /* upgrade reasons */
  reasonAddCanvas: '向工作区添加画布需要 Pro 套餐。',
  reasonMoveCanvas: '将画布移入工作区需要 Pro 套餐。',
  reasonWorkspaceReady: '“{name}”已就绪——请选择套餐以开始使用。',

  /* scopes */

  /* a workspace without a plan */
  noPlanTitle: '{name} 尚未选择套餐。',
  noPlanAskOwner: '请联系所有者选择套餐——在此之前无法向该工作区添加画布。',
  noPlanChoose: '选择 Pro 套餐即可添加画布并邀请团队成员。',
  choosePlan: '选择套餐',

  /* list header */
  people: { one: '{count} 位成员', other: '{count} 位成员' },
  teamPlan: 'Pro 套餐',
  sharedWorkspace: '共享工作区',
  noPlanYet: '暂无套餐',
  sortAria: '排序：{label}',
  sortUpdated: '最近编辑',
  sortName: '名称',
  sortCreated: '最新创建',
  viewAria: '视图',
  gridView: '网格视图',
  listView: '列表视图',

  /* list body */
  emptyTitle: '创建你的第一个画布',
  emptyDescription:
    '画布是承载实时 HTML 画框的共享空间——你在浏览器中设计，AI Agent 通过 MCP 协作设计，所有人都能实时看到每一个变化。',
  createCanvas: '+ 创建画布',
  nothingHere: '这里暂时没有内容——试试切换其他范围。',
  createNewCanvasAria: '创建新画布',
  frames: { one: '{count} 个画框', other: '{count} 个画框' },

  /* delete */
  deleteTitle: '删除“{name}”？',
  deleteFallbackName: '画布',
  deleteDescription: '这将永久删除该画布及其中所有内容，且无法撤销。',
  deleteConfirm: '删除画布',

  /* tile meta */
  claimTitle: '此画布创建于账号系统之前，所有人可见。认领后即可归属于你。',
  claimBadge: '未认领——归入我的名下',
  sharedByTitle: '你受邀协作编辑此画布',
  sharedBy: '由 {name} 共享',
  edited: '编辑于 {time}',
  inWorkspace: '位于 {workspace} 工作区',

  /* canvas actions */
  actionsFor: '{name} 的操作',
  share: '分享',
  duplicating: '复制中…',
  duplicate: '创建副本',
  rename: '重命名…',
  renameTitle: '重命名画布',
  canvasNameAria: '画布名称',
  renaming: '保存中…',
  renameFailed: '无法重命名画布',
  move: '移动…',
  moveToWorkspace: '移至工作区…',

  /* hero */
  greeting: '告诉我你想设计什么',
  chipLanding: '设计落地页',
  chipLandingPrompt: '为以下产品设计一个落地页：',
  chipAutomation: '运行自动化',
  chipAgents: '连接你的 Agent',
  chipImport: '导入设计',
  chipIntegrations: '探索集成',
  chipTemplates: '浏览模板',
  composerPlaceholder: '描述一个界面、一段流程或整个网站…',
  composerAria: '让 Doop 帮你设计',
  attachTitle: '附加现有设计作为起点',
  files: '文件',
  draftsAria: '每次提示生成草稿数：{count}',
  drafts: { one: '{count} 份草稿', other: '{count} 份草稿' },
  draftsCaption: '每次提示生成的草稿数',
  singleDraftDescription: '基于需求生成 1 个方案',
  multipleDraftsDescription: '并排生成 {count} 个方案供你挑选',
  draftsCustom: '自定义',
  draftsCustomDescription: '任意数量',
  draftsFewer: '减少草稿数',
  draftsMore: '增加草稿数',
  draftsCustomAria: '自定义草稿数量',
  send: '发送',
  connectDesigns: '连接你现有的设计以获得更佳效果',

  /* agent allowance */
  meterClaudeLocal: 'Doop Agent 正在使用本机 Claude CLI',
  meterCliAgent: 'Doop Agent 正在使用本机 {agent}',
  meterChatgpt: 'Doop Agent 正在使用你的 ChatGPT',
  meterProviderKey: 'Doop Agent 正在使用你的 {provider} 密钥',
  meterCustomProvider: 'Doop Agent 正在使用 {provider}',
  meterCustomProviderUnnamed: 'Doop Agent 正在使用自定义提供商',
  meterNoFreeTier: '在设置中连接模型套餐即可使用 Doop Agent',
  meterUsedUp: '免费 Doop Agent 任务额度已用完——连接 ChatGPT 即可继续',
  meterUsedUpLine: '免费 Doop Agent 任务额度已用完——连接 ChatGPT 即可继续',
  meterLeft: {
    one: '剩余 {left} / {count} 次免费 Doop Agent 任务',
    other: '剩余 {left} / {count} 次免费 Doop Agent 任务',
  },
  wallUsedUpTitle: '你的免费 Doop Agent 任务额度已用完',
  wallConnectTitle: '连接套餐以使用 Doop Agent',
  wallUsedUpBefore: '此前的免费额度由我们提供。连接你的',
  wallUsedUpBold: 'ChatGPT 订阅',
  wallUsedUpAfter: '，Doop Agent 就能继续照常工作——同样的画布、同样的 Agent，改用你的套餐运行。',
  wallConnectBefore: 'Doop Agent 可使用你已有的订阅在画布上设计。只需连接',
  wallConnectAfter: '一次，之后的任务均使用你的订阅额度，Doop 不另行计费。',
  wallConnectButton: '连接你的套餐',
  wallMcp:
    '更习惯通过 Claude Code、Codex 或其他 MCP 客户端亲自驱动画布？你的 Agent 会随指令设计，排队的任务仍由 Doop Agent 处理。',
  wallMcpLink: '查看连接方法',

  /* create a workspace */
  workspacesEyebrow: '工作区',
  nameWorkspace: '为你的工作区命名',
  createWorkspaceLede: '工作区是团队的共享空间：所有成员都能打开其中的每个画布。创建后也可以将现有画布移入。',
  workspaceNameAria: '工作区名称',
  creating: '创建中…',
  workspacesLoadFailed: '无法加载你的工作区。',
  createWorkspace: '创建工作区',
  createWorkspaceFailed: '无法创建工作区',

  /* the upgrade wall */
  plansFor: '{name} 的套餐方案',
  unlock: '解锁 {name}',
  plans: '套餐方案',
  upgradeDefaultReason: '共享工作区是 Doop 的付费功能。',
  upgradeLede:
    '工作区内的每位成员均可打开其中的所有画布——无需逐个邀请或转发链接。席位随成员加入计费，移除时按比例退还。',
  billingOff: '此服务器未启用计费，因此工作区已包含在内，无需购买即可直接创建。',
  monthly: '按月计费',
  yearly: '按年计费',
  yearlyPrice: '每席位每月 {perMonth}，按年支付 {perYear}',
  monthlyPrice: '每席位 {price}，按月支付',
  totalPerMonth: '= 每月 {total}',
  totalPerYear: '= 每年 {total}',
  alreadyOnTeam: '——已开通 Pro 套餐，请在账单中管理。',
  countingSeats: '正在统计席位数…',
  stripeNote: '你将在 Stripe 安全结账页面完成支付设置，可随时在账单门户取消订阅。',
  askOwnerBefore: '请联系',
  askOwnerAfter: '选择套餐——只有所有者可以管理账单。',
  workspaceOwnerFallback: '工作区所有者',
  openingStripe: '正在打开 Stripe…',
  continueCheckout: '前往结账',
  checkoutFailed: '无法发起结账',
  popular: '热门',
  current: '当前方案',
  letsTalk: '联系洽谈',
  perSeatMonth: '/ 席位 / 月',
  billedYearly: '按年计费，每席位 {price}',
  contactUs: '联系我们',

  /* move a canvas */
  moveTitle: '移动“{name}”',
  moveLede: '工作区内的画布对所有成员可见。将其移回个人空间后，只有你和受邀者保留访问权限。',
  destinationAria: '目标位置',
  personalOption: '个人空间——仅自己与受邀者',
  needsPlanSuffix: '（需要套餐）',
  targetNoPlan: '{name} 尚未选择套餐——接下来将提示你选择套餐。',
  moving: '移动中…',
  moveCanvas: '移动画布',
  moveFailed: '无法移动画布',
  deleteFailed: '无法删除画布',
}
