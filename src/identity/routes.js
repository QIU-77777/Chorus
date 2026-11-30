/** T2 路由占位 */
import { notImplemented } from '../daemon/api-error.js'

export const routes = {
  'POST /api/members/:id/tool-accounts': notImplemented('T2', '添加工具账号'),
  'PUT /api/members/:id/tool-accounts/:name': notImplemented('T2', '更新工具账号'),
  'DELETE /api/members/:id/tool-accounts/:name': notImplemented('T2', '删除工具账号'),
  'GET /api/members/:id/identity': notImplemented('T2', '身份预览'),
  'POST /api/github/app-flows': notImplemented('T2', '创建 GitHub App'),
  'GET /github/manifest/:flowId': notImplemented('T2', 'GitHub App Manifest 页面'),
  'GET /github/callback': notImplemented('T2', 'GitHub App 回调'),
  'GET /github/installed': notImplemented('T2', 'GitHub App 安装回调'),
  'POST /api/github/credentials/verify': notImplemented('T2', '校验 GitHub 凭证'),
  'GET /api/members/:id/github': notImplemented('T2', 'GitHub 身份状态'),
  'GET /api/members/:id/github/installations': notImplemented('T2', 'GitHub 安装仓库'),
}
