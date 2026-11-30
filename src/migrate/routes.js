/** T5 路由占位 */
import { notImplemented } from '../daemon/api-error.js'

export const routes = {
  'GET /api/migrate/instances': notImplemented('T5', '探测旧实例'),
  'POST /api/migrate/preview': notImplemented('T5', '导入预览'),
  'POST /api/migrate/import': notImplemented('T5', '导入旧实例'),
  'GET /api/migrate/imports': notImplemented('T5', '导入记录'),
  'POST /api/migrate/instances/:name/uninstall-service': notImplemented('T5', '卸载旧服务'),
}
