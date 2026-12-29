import type { Catalog } from '..'

export const webhooks: Catalog['webhooks'] = {
  healthOff: '已关闭——不会发送事件',
  healthNoDeliveries: '尚无推送记录——可发送测试请求',
  healthFailing: {
    one: '连续失败 {count} 次 · 最近一次 {when}：{error}',
    other: '连续失败 {count} 次 · 最近一次 {when}：{error}',
  },
  healthFailed: '失败',
  healthDelivered: '已于 {when} 送达（HTTP {status}）',

  eventCommentCreated: '元素上新增了评论',
  eventCommentReplied: '评论串中新增了回复',
  eventCommentResolved: '评论串被标记为已解决',
  eventFrameCreated: '创建了新画框',
  eventTaskCompleted: 'Agent 完成了交给它的任务',
  eventTaskFailed: 'Agent 未能完成交给它的任务',

  loadFailed: '无法加载你的 Webhook',
  createFailed: '无法创建该 Webhook',
  pingAnswered: '测试请求返回 HTTP {status}',
  pingFailed: '测试请求失败：{error}',
  pingNoResponse: '无响应',
  testFailed: '无法发送测试请求',
  toggleFailed: '无法保存更改',
  rotateFailed: '无法轮换密钥',
  removeFailed: '无法移除该 Webhook',

  title: 'Webhook',
  descriptionBefore:
    '当你拥有、受邀参与或所属工作区中的画布发生事件时，Doop 会向下方每个 URL 发送签名后的 JSON POST 请求——可用于对接 Slack、n8n、工单系统或任意 HTTP 端点。每次推送都会携带 ',
  descriptionAfter:
    ' 请求头（使用该 Webhook 的密钥进行 HMAC-SHA256 签名），供接收端验证来源。推送失败后会重试三次，持续失败的 Webhook 将自动暂停。',
  newWebhookRow: '新建 Webhook',
  adding: '添加中…',
  addWebhook: '添加 Webhook',
  urlAria: 'Webhook URL',

  signingSecretRow: '签名密钥',
  copyNow: '请立即复制——密钥仅显示一次。请在接收端使用它验证推送签名。',
  signatureFormula:
    'signature = "sha256=" + HMAC-SHA256(secret, X-Doop-Timestamp + "." + raw body)。文档中提供现成的验签示例。',

  sendTest: '发送测试',
  rotateSecret: '轮换密钥',
  turnOff: '关闭',
  turnOn: '开启',
  removeAria: '移除 {host} 的 Webhook',
  remove: '移除',
  noWebhooksRow: '暂无 Webhook',
  noWebhooksNote: '在上方添加一个——可以使用 n8n 的 Webhook 节点或请求测试工具快速体验。',

  rotateConfirmTitle: '轮换 {host} 的密钥？',
  removeConfirmTitle: '移除 {host} 的 Webhook？',
  rotateConfirmDescription: '使用旧密钥签名的推送将不再通过验证。',
  removeWebhook: '移除 Webhook',

  madeByAgent: '由 {agent} 通过 MCP 添加 · 仅限 {canvas}',
  scopedToCanvas: '仅限 {canvas}',
  canvasGone: '已删除的画布',
}
