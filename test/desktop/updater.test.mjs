import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, test } from "node:test";
import { createUpdater } from "../../desktop/updater.js";

const cleanups = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

function setup(options = {}) {
  const updater = Object.assign(new EventEmitter(), {
    autoDownload: undefined,
    autoInstallOnAppQuit: undefined,
    isUpdaterActive: () => true,
    checkForUpdates: async () => {
      const updateInfo = { version: "2.0.0", releaseDate: "2026-12-05" };
      updater.emit("update-not-available", updateInfo);
      return { updateInfo };
    },
    downloadUpdate: async () => ["/tmp/chorus-2.0.0.dmg"],
    quitAndInstall: () => {},
  });
  const sent = [];
  const errors = [];
  const dialogCalls = [];
  const dialogResponses = [];
  const ipcCalls = [];
  const ipcMain = {
    send(...args) {
      ipcCalls.push(args);
    },
  };
  const send = (channel, payload) => {
    sent.push({ channel, payload });
  };
  const dialog = {
    async showMessageBox(...args) {
      dialogCalls.push(args);
      const response = dialogResponses.shift() ?? { response: 1 };
      if (response instanceof Error) throw response;
      return response;
    },
  };
  const logger = {
    debug() {},
    info() {},
    warn() {},
    error(...args) {
      errors.push(args);
    },
  };

  cleanups.push(async () => {
    updater.dispose?.();
  });

  return {
    updater,
    sent,
    errors,
    dialogCalls,
    dialogResponses,
    ipcCalls,
    send,
    dialog,
    ipcMain,
    create(overrides = {}) {
      return createUpdater({
        enabled: true,
        channel: "update",
        send,
        updaterModule: { autoUpdater: updater },
        electronModule: { dialog, ipcMain },
        logger,
        ...options,
        ...overrides,
      });
    },
  };
}

test("disabled updater skips configuration, listeners, and checks", async () => {
  const context = setup();
  const controller = await context.create({ enabled: false });

  assert.equal(controller.checkForUpdates(), null);
  assert.equal(controller.quitAndInstall(), null);
  assert.equal(context.updater.listenerCount("update-available"), 0);
  assert.equal(context.updater.listenerCount("download-progress"), 0);
  assert.equal(context.updater.listenerCount("update-downloaded"), 0);
  assert.equal(context.updater.autoDownload, undefined);
  assert.deepEqual(context.sent, []);
  assert.deepEqual(context.dialogCalls, []);
});

test("updater without a configured publish source skips safely", async () => {
  const context = setup();
  context.updater.isUpdaterActive = () => false;
  const controller = await context.create();

  assert.equal(await controller.checkForUpdates(), null);
  assert.equal(context.updater.listenerCount("update-available"), 0);
  assert.equal(context.updater.autoDownload, undefined);
  assert.deepEqual(context.sent, []);
});

test("check reports checking and up-to-date states through the injected send callback", async () => {
  const context = setup();
  const controller = await context.create();

  const result = await controller.checkForUpdates();

  assert.equal(result.updateInfo.version, "2.0.0");
  assert.deepEqual(context.ipcCalls, []);
  assert.deepEqual(context.sent, [
    { channel: "update", payload: { state: "checking" } },
    {
      channel: "update",
      payload: { state: "up-to-date", version: "2.0.0" },
    },
  ]);
  assert.deepEqual(context.dialogCalls, []);
});

test("available check result does not incorrectly report up-to-date", async () => {
  const context = setup();
  context.updater.checkForUpdates = async () => {
    const info = { version: "2.0.0" };
    context.updater.emit("update-available", info);
    return { updateInfo: info };
  };
  const controller = await context.create({ autoDownload: true });

  await controller.checkForUpdates();

  assert.deepEqual(context.sent.map((event) => event.payload.state), [
    "checking",
    "available",
  ]);
});

test("default sender uses every window webContents and never calls ipcMain.send", async () => {
  const context = setup();
  const webContentsCalls = [];
  const windows = [
    {
      isDestroyed: () => false,
      webContents: {
        send(...args) {
          webContentsCalls.push(args);
        },
      },
    },
    {
      isDestroyed: () => false,
      webContents: {
        send(...args) {
          webContentsCalls.push(args);
        },
      },
    },
  ];
  const BrowserWindow = { getAllWindows: () => windows };
  const controller = await context.create({
    send: undefined,
    electronModule: { dialog: context.dialog, ipcMain: context.ipcMain, BrowserWindow },
  });

  await controller.checkForUpdates();

  assert.deepEqual(webContentsCalls, [
    ["update", { state: "checking" }],
    ["update", { state: "checking" }],
    ["update", { state: "up-to-date", version: "2.0.0" }],
    ["update", { state: "up-to-date", version: "2.0.0" }],
  ]);
  assert.deepEqual(context.ipcCalls, []);
  assert.deepEqual(context.sent, []);
});

test("available update prompts and starts download only after confirmation", async () => {
  const context = setup();
  let downloads = 0;
  context.updater.downloadUpdate = async () => {
    downloads += 1;
    return ["/tmp/chorus-2.0.0.dmg"];
  };
  context.dialogResponses.push({ response: 0 });
  await context.create({ autoDownload: false });

  context.updater.emit("update-available", {
    version: "2.0.0",
    releaseNotes: "Fixes update checks",
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(context.dialogCalls.length, 1);
  assert.equal(context.dialogCalls[0][0].type, "info");
  assert.match(context.dialogCalls[0][0].message, /2\.0\.0/);
  assert.deepEqual(context.dialogCalls[0][0].buttons, ["下载", "稍后"]);
  assert.equal(downloads, 1);
  assert.deepEqual(context.sent[0], {
    channel: "update",
    payload: {
      state: "available",
      version: "2.0.0",
      releaseNotes: "Fixes update checks",
      releaseDate: undefined,
    },
  });
});

test("available update respects the user's choice to download later", async () => {
  const context = setup();
  let downloads = 0;
  context.updater.downloadUpdate = async () => {
    downloads += 1;
  };
  context.dialogResponses.push({ response: 1 });
  await context.create({ autoDownload: false });

  context.updater.emit("update-available", { version: "2.0.0" });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(downloads, 0);
});

test("automatic download reports progress and prompts to restart after completion", async () => {
  const context = setup();
  let restarts = 0;
  context.updater.quitAndInstall = () => {
    restarts += 1;
  };
  context.dialogResponses.push({ response: 0 });
  const controller = await context.create({ autoDownload: true });

  assert.equal(context.updater.autoDownload, true);
  assert.equal(context.updater.autoInstallOnAppQuit, true);
  context.updater.emit("download-progress", {
    percent: 42.5,
    bytesPerSecond: 1024,
    transferred: 425,
    total: 1000,
  });
  context.updater.emit("update-downloaded", {
    version: "2.0.0",
    downloadedFile: "/tmp/chorus-2.0.0.dmg",
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(context.sent, [
    {
      channel: "update",
      payload: {
        state: "downloading",
        percent: 42.5,
        bytesPerSecond: 1024,
        transferred: 425,
        total: 1000,
      },
    },
    {
      channel: "update",
      payload: {
        state: "downloaded",
        version: "2.0.0",
        downloadedFile: "/tmp/chorus-2.0.0.dmg",
        releaseNotes: undefined,
        releaseDate: undefined,
      },
    },
  ]);
  assert.equal(context.dialogCalls.length, 1);
  assert.match(context.dialogCalls[0][0].message, /2\.0\.0/);
  assert.deepEqual(context.dialogCalls[0][0].buttons, ["立即重启", "稍后"]);
  assert.equal(restarts, 1);
});

test("restart can be deferred without quitting", async () => {
  const context = setup();
  let restarts = 0;
  context.updater.quitAndInstall = () => {
    restarts += 1;
  };
  context.dialogResponses.push({ response: 1 });
  await context.create();

  context.updater.emit("update-downloaded", { version: "2.0.0" });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(restarts, 0);
});

test("check failures and updater error events are logged and sent to the renderer", async () => {
  const context = setup();
  context.updater.checkForUpdates = async () => {
    throw new Error("network unavailable");
  };
  const controller = await context.create();

  const result = await controller.checkForUpdates();
  assert.equal(result, null);
  context.updater.emit("error", new Error("download failed"));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(context.sent, [
    { channel: "update", payload: { state: "checking" } },
    {
      channel: "update",
      payload: { state: "error", message: "network unavailable" },
    },
    {
      channel: "update",
      payload: { state: "error", message: "download failed" },
    },
  ]);
  assert.equal(context.errors.length, 2);
  assert.equal(context.errors[0][1], "check");
  assert.equal(context.errors[1][1], "event");
});

test("dialog failures are logged without an unhandled rejection", async () => {
  const context = setup();
  context.dialogResponses.push(new Error("dialog unavailable"));
  await context.create({ autoDownload: false });

  context.updater.emit("update-available", { version: "2.0.0" });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(context.errors.length, 1);
  assert.equal(context.errors[0][1], "dialog");
  assert.equal(context.sent[0].payload.state, "available");
});

test("restart failures are logged and reported without rejection", async () => {
  const context = setup();
  context.updater.quitAndInstall = () => {
    throw new Error("restart unavailable");
  };
  context.dialogResponses.push({ response: 0 });
  const controller = await context.create();

  context.updater.emit("update-downloaded", { version: "2.0.0" });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(context.errors.length, 1);
  assert.equal(context.errors[0][1], "restart");
  assert.deepEqual(context.sent.at(-1), {
    channel: "update",
    payload: { state: "error", message: "restart unavailable" },
  });
});

test("dispose removes every updater listener and is idempotent", async () => {
  const context = setup();
  const controller = await context.create();

  assert.equal(context.updater.listenerCount("update-available"), 1);
  assert.equal(context.updater.listenerCount("update-not-available"), 1);
  assert.equal(context.updater.listenerCount("download-progress"), 1);
  assert.equal(context.updater.listenerCount("update-downloaded"), 1);
  assert.equal(context.updater.listenerCount("error"), 1);

  controller.dispose();
  controller.dispose();

  assert.equal(context.updater.listenerCount("update-available"), 0);
  assert.equal(context.updater.listenerCount("update-not-available"), 0);
  assert.equal(context.updater.listenerCount("download-progress"), 0);
  assert.equal(context.updater.listenerCount("update-downloaded"), 0);
  assert.equal(context.updater.listenerCount("error"), 0);
});
