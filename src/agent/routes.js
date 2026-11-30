/** T1 路由占位。T1 把每个键替换成真实实现；键与 src/daemon/routes.js 保持一致。 */
import { notImplemented } from '../daemon/api-error.js'

export const routes = {
  'GET /api/agents': notImplemented('T1', '本地智能体目录'),
  'POST /api/agents/scan': notImplemented('T1', '重新扫描本地智能体'),
  'GET /api/agents/:registryId': notImplemented('T1', '智能体详情'),
  'GET /api/agents/:registryId/install-guide': notImplemented('T1', '安装指引'),
  'GET /api/agents/:registryId/models': notImplemented('T1', '模型列表'),
  'POST /api/agents/:registryId/login': notImplemented('T1', '智能体登录'),
  'GET /api/members/:id/sessions': notImplemented('T1', '会话历史列表'),
  'GET /api/members/:id/sessions/:key/messages': notImplemented('T1', '会话历史消息'),
}
