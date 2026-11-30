/** T3 路由占位 */
import { notImplemented } from '../daemon/api-error.js'

export const routes = {
  'GET /api/feishu/requirements': notImplemented('T3', '权限与事件清单'),
  'POST /api/feishu/setup-flows': notImplemented('T3', '扫码创建飞书机器人'),
  'POST /api/feishu/existing-app/verify': notImplemented('T3', '校验已有飞书应用'),
  'POST /api/feishu/permission-checks': notImplemented('T3', '权限检测'),
  'POST /api/feishu/lark-cli/ensure': notImplemented('T3', '准备 lark-cli'),
  'GET /api/members/:id/chats': notImplemented('T3', '成员所在群列表'),
  'GET /api/members/:id/chats/:chatId/members': notImplemented('T3', '群成员列表'),
  'GET /api/members/:id/invite': notImplemented('T3', '邀请机器人入群指引'),
}
