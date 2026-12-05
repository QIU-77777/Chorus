/** 仅在打包应用中激活更新控制器；模块缺失或未导出工厂函数时跳过。 */
export function activateUpdater({ isPackaged, updaterModule, dependencies }) {
  if (!isPackaged || typeof updaterModule?.createUpdater !== 'function') return null
  return updaterModule.createUpdater(dependencies)
}
