const UPDATE_CHANNEL = "update";

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function updateInfoPayload(info = {}) {
  return {
    version: info.version,
    releaseNotes: info.releaseNotes,
    releaseDate: info.releaseDate,
  };
}

function disabledController(log, reason) {
  log("info", reason);
  const skip = () => null;
  return {
    checkForUpdates: skip,
    quitAndInstall: skip,
    dispose() {},
  };
}

/**
 * Create the main-process update controller.
 *
 * Options: enabled, autoDownload, channel, send, logger, updaterModule, electronModule.
 * The default channel is "update"; payloads contain a state field and update details.
 * Without send, events are delivered through each BrowserWindow's webContents.
 */
export async function createUpdater(options = {}) {
  const {
    enabled = true,
    autoDownload = false,
    channel = UPDATE_CHANNEL,
    logger = console,
  } = options;
  let send = options.send;

  const log = (level, context, error) => {
    if (level === "error") {
      logger.error?.("[updater]", context, error);
    } else {
      logger[level]?.("[updater]", context);
    }
  };

  if (!enabled) {
    return disabledController(log, "自动更新已关闭");
  }

  let updater;
  let dialog;
  let BrowserWindow;
  try {
    ({ autoUpdater: updater } = options.updaterModule ?? await import("electron-updater"));
    ({ dialog, BrowserWindow } = options.electronModule ?? await import("electron"));
  } catch (error) {
    log("error", "init", error);
    return disabledController(log, "自动更新依赖不可用");
  }

  if (typeof send !== "function" && typeof BrowserWindow?.getAllWindows === "function") {
    send = (sendChannel, payload) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (window.isDestroyed?.() || window.webContents.isDestroyed?.()) continue;
        window.webContents.send(sendChannel, payload);
      }
    };
  }
  if (typeof send !== "function") {
    log("warn", "未提供 send 回调，且 BrowserWindow 不可用");
  }

  let active = false;
  try {
    active = typeof updater.isUpdaterActive === "function" ? updater.isUpdaterActive() : true;
  } catch (error) {
    log("error", "source", error);
    return disabledController(log, "自动更新发布源检查失败");
  }
  if (!active) {
    return disabledController(log, "自动更新发布源未配置");
  }

  updater.autoDownload = autoDownload;
  updater.autoInstallOnAppQuit = true;

  let disposed = false;
  let checking = false;

  function emit(payload) {
    if (disposed || typeof send !== "function") return;
    try {
      send(channel, payload);
    } catch (error) {
      log("error", "send", error);
    }
  }

  function reportError(context, error) {
    log("error", context, error);
    emit({ state: "error", message: errorMessage(error) });
  }

  async function showDialog(kind, message, buttons, defaultId, cancelId) {
    try {
      return await dialog.showMessageBox({
        type: kind,
        title: "软件更新",
        message,
        buttons,
        defaultId,
        cancelId,
        noLink: true,
      });
    } catch (error) {
      log("error", "dialog", error);
      return null;
    }
  }

  async function onUpdateAvailable(info) {
    emit({ state: "available", ...updateInfoPayload(info) });
    if (autoDownload) return;

    const response = await showDialog(
      "info",
      `发现新版本 ${info.version}，是否立即下载？`,
      ["下载", "稍后"],
      0,
      1,
    );
    if (response?.response === 0 && !disposed) {
      try {
        await updater.downloadUpdate();
      } catch (error) {
        reportError("download", error);
      }
    }
  }

  function onUpdateNotAvailable(info) {
    emit({ state: "up-to-date", version: info.version });
  }

  function onDownloadProgress(progress) {
    emit({
      state: "downloading",
      percent: progress.percent,
      bytesPerSecond: progress.bytesPerSecond,
      transferred: progress.transferred,
      total: progress.total,
    });
  }

  async function onUpdateDownloaded(info) {
    emit({ state: "downloaded", ...updateInfoPayload(info), downloadedFile: info.downloadedFile });
    const response = await showDialog(
      "info",
      `版本 ${info.version} 已下载完成，是否立即重启？`,
      ["立即重启", "稍后"],
      0,
      1,
    );
    if (response?.response === 0 && !disposed) {
      quitAndInstall();
    }
  }

  function onUpdaterError(error) {
    reportError("event", error);
  }

  updater.on("update-available", onUpdateAvailable);
  updater.on("update-not-available", onUpdateNotAvailable);
  updater.on("download-progress", onDownloadProgress);
  updater.on("update-downloaded", onUpdateDownloaded);
  updater.on("error", onUpdaterError);

  async function checkForUpdates() {
    if (disposed || checking) return null;
    checking = true;
    emit({ state: "checking" });
    try {
      return await updater.checkForUpdates();
    } catch (error) {
      reportError("check", error);
      return null;
    } finally {
      checking = false;
    }
  }

  function quitAndInstall() {
    if (disposed) return;
    try {
      updater.quitAndInstall();
    } catch (error) {
      reportError("restart", error);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    updater.removeListener("update-available", onUpdateAvailable);
    updater.removeListener("update-not-available", onUpdateNotAvailable);
    updater.removeListener("download-progress", onDownloadProgress);
    updater.removeListener("update-downloaded", onUpdateDownloaded);
    updater.removeListener("error", onUpdaterError);
  }

  return { checkForUpdates, quitAndInstall, dispose };
}
