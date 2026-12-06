const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

/** 仅在打包应用中激活更新控制器；模块缺失或未导出工厂函数时跳过。 */
export async function activateUpdater({ isPackaged, updaterModule, dependencies }) {
  if (!isPackaged || typeof updaterModule?.createUpdater !== 'function') return null
  return updaterModule.createUpdater(dependencies)
}

/** 管理更新检查定时器；定时器不阻止应用退出。 */
export function createUpdaterLifecycle({
  controller,
  setInterval: schedule = setInterval,
  clearInterval: cancel = clearInterval,
  onError = (error) => console.error(error),
}) {
  let timer
  let active = false
  let disposed = false

  async function check() {
    try {
      await controller.checkForUpdates()
    } catch (error) {
      onError(error)
    }
  }

  return {
    async start() {
      if (!controller || active || disposed) return
      active = true
      await check()
      if (!active || disposed) return
      timer = schedule(() => { void check() }, CHECK_INTERVAL_MS)
      timer?.unref?.()
    },
    async dispose() {
      if (disposed) return
      disposed = true
      active = false
      if (timer !== undefined) cancel(timer)
      timer = undefined
      try {
        await controller?.dispose?.()
      } catch (error) {
        onError(error)
      }
    },
  }
}
