# 桌面应用发布

桌面发布由 `.github/workflows/desktop-release.yml` 执行。推送 `v*` 标签后，工作流在 macOS 和 Windows 上分别运行桌面单元测试、构建和产物验证。配置完整签名 Secrets 时，macOS 会签名并通过 Apple 公证，Windows 会进行 Authenticode 签名。缺少签名 Secrets 时，工作流自动构建带免费 ad-hoc 签名的 macOS 应用和未签名 Windows 桌面包，用于小范围分发，并将 Release 标记为 Prerelease。两个平台成功后，工作流上传 GitHub Release 和自动更新元数据。

`.github/workflows/desktop-ci.yml` 在每个拉取请求上检查桌面构建入口。根目录 `package.json` 同时提供 `test:desktop` 与 `desktop:build` 时，工作流在 macOS 与 Windows 上运行桌面单元测试及无签名构建检查。任一脚本不存在时，工作流跳过桌面测试和构建并正常结束。拉取请求工作流不读取签名证书。

Windows 构建完成后，CI 与发布工作流设置 `ELECTRON_RUN_AS_NODE=1`，调用打包后的 `Chorus.exe` 执行 `resources\app.asar\bin\chorus.js --version`，断言输出为 `0.2.2`；随后再用同一个 `Chorus.exe` 运行一次临时探针脚本，`import` `resources\app.asar/src/agent/acp-process.js` 并断言成功。前一步只加载 CLI 自身，不会加载 ACP SDK——v0.2.1 正是因为 SDK 的 peer 依赖 `zod` 没被打进 `app.asar` 而启动失败，`--version` 没能暴露。两步合起来覆盖 ASAR 路径、Electron Node 运行时和随包依赖的完整性，不启动 GUI 或守护进程。

## 桌面构建契约

桌面相关代码合并后，根目录 `package.json` 必须提供：

- `test:desktop`：运行桌面单元测试。
- `desktop:build`：构建当前平台的桌面产物，输出到 `dist/desktop`，并接受 electron-builder 命令行参数。

根目录 `electron-builder.yml` 必须满足：

- macOS 目标包含 `dmg` 和 `zip`。自动更新需要 ZIP 及其 `.blockmap`。
- Windows 目标包含 `nsis` 和 `zip`。安装包使用 NSIS EXE；自动更新元数据可以声明 EXE 或 ZIP，并为对应产物生成 `.blockmap`。
- `publish` 配置为当前 GitHub 仓库的 GitHub Provider。
- macOS 启用 `hardenedRuntime` 和 `notarize: true`，并配置签名权限文件。
- macOS 与 Windows 产物使用包含版本号和架构的文件名。
- electron-builder 生成 `latest-mac.yml` 与 `latest.yml`。

发布工作流执行 `npm run desktop:build -- --publish never`，并附加平台目标。构建过程不会直接发布到 GitHub。macOS 使用 electron-builder 内置公证流程，对配置中的全部架构执行签名、Apple 公证和票据装订。工作流将 `APPLE_API_KEY` 指向临时 `.p8` 文件，并提供 `APPLE_API_KEY_ID` 与 `APPLE_API_ISSUER_ID`。构建完成后，工作流遍历所有架构的 `.app`、ZIP 内应用和 DMG，验证 Developer ID 签名与装订票据。工作流继续重新计算 `latest-mac.yml` 中的文件大小与 SHA512，保证更新元数据与最终产物一致。

### 免费 ad-hoc 签名

未配置完整 macOS 签名 Secrets 时，工作流通过 `--config.mac.identity=null` 跳过 electron-builder 的 Developer ID 签名。electron-builder 26 会在跳过签名时跳过 `afterSign` hook，因此 `electron-builder.yml` 注册 `afterPack` hook，调用 `scripts/macos-adhoc-sign.mjs`。hook 在每个架构的应用复制完成后执行 `xattr -cr` 和 `codesign --force --deep --sign -`，并立即运行 `codesign --verify --deep --strict`。签名完成后才生成 ZIP 和 DMG，发布作业会再次验证构建目录、ZIP 内和 DMG 内的应用。配置完整 Secrets 时，hook 检测到 Developer ID 身份并直接退出，原签名、公证和票据装订流程保持不变。

ad-hoc 签名无需 Apple Developer 证书，也不会上传应用给 Apple。它只能保证本机 `codesign --verify` 通过，不能建立 Apple 信任链，不能代替 Apple 公证。ZIP 的 SHA256 校验只能确认下载文件完整，不能替代签名验证。

用户下载后仍需要先移除 quarantine，再打开应用：

```sh
xattr -cr /Applications/Chorus.app
```

如果 ZIP 尚未复制到 `/Applications`，对解压后的 `Chorus.app` 执行同一命令。首次打开仍可能显示“已损坏”或无法验证开发者。用户可以在 Finder 中右键 `Chorus.app`，选择“打开”，然后确认。此流程不提供 Apple 公证，无法保证所有 macOS 版本和分发渠道都不显示警告。需要消除 Gatekeeper 警告时，必须使用 Developer ID 证书并完成 Apple 公证。

## GitHub Secrets

在仓库的 **Settings → Secrets and variables → Actions** 中配置以下 Secrets。Secret 值使用 Base64 编码，不要添加换行。未配置完整签名 Secrets 时，发布工作流会使用免费 ad-hoc 签名模式，不会阻塞构建。

| Secret | 内容 |
| --- | --- |
| `MAC_CSC_LINK` | 包含私钥的 Developer ID Application P12 证书，Base64 编码。 |
| `MAC_CSC_KEY_PASSWORD` | 导出 P12 证书时设置的密码。 |
| `MAC_CSC_NAME` | 完整 Developer ID Application 证书身份名称，例如团队名称加证书名称。 |
| `APPLE_API_KEY` | Apple App Store Connect API 的 `.p8` 私钥文件，Base64 编码。 |
| `APPLE_API_KEY_ID` | 上述 API Key 的 Key ID。 |
| `APPLE_API_ISSUER_ID` | 创建 API Key 的账户 Issuer ID，为 UUID 格式。 |
| `WIN_CSC_LINK` | 包含私钥的 Windows Authenticode PFX 证书，Base64 编码。 |
| `WIN_CSC_KEY_PASSWORD` | 导出 PFX 证书时设置的密码。 |

macOS 证书类型必须为 **Developer ID Application**。Apple API Key 需要具备 App Manager 或 Admin 权限，以便使用 `notarytool` 提交公证。Windows 证书必须支持代码签名，并使用有效的时间戳服务；证书过期后需要更新 Secret 并重新签名发布。

GitHub Actions 需要仓库的 **Contents: read and write** 权限。工作流只给发布作业授予写入权限。构建与测试作业仅获得读取权限。

## 证书准备

### macOS

1. 在 Apple Developer 账户中创建 Developer ID Application 证书。
2. 从 Keychain  Access 导出证书和私钥为 `.p12` 文件。
3. 将 P12 文件转换为单行 Base64，并保存为 `MAC_CSC_LINK`。
4. 将 P12 密码保存为 `MAC_CSC_KEY_PASSWORD`。
5. 将 Keychain Access 中显示的完整证书名称保存为 `MAC_CSC_NAME`。
6. 在 App Store Connect 的 Users and Access → Integrations → Keys 中创建 API Key。
7. 下载 `.p8` 文件，转换为单行 Base64，保存为 `APPLE_API_KEY`。
8. 将 Key ID 和 Issuer ID 分别保存为 `APPLE_API_KEY_ID` 与 `APPLE_API_ISSUER_ID`。

`.p8` 私钥只能下载一次。工作流使用临时 Keychain 导入 P12，并在作业结束时删除密钥和临时文件。

### Windows

1. 购买或签发支持代码签名的 Authenticode 证书。
2. 从 Windows 证书存储导出包含私钥的 PFX 文件。
3. 将 PFX 文件转换为单行 Base64，保存为 `WIN_CSC_LINK`。
4. 将 PFX 密码保存为 `WIN_CSC_KEY_PASSWORD`。
5. 确认 electron-builder 的 Windows 签名配置启用安装包签名与可执行文件签名。
6. 在 Windows 构建日志中确认签名成功。工作流会检查发布目录中的 EXE 文件是否具有有效的 Authenticode 签名。

## 发布步骤

1. 合并桌面应用、自动更新和本发布工作流。
2. 更新根目录 `package.json` 的版本号与锁文件，并提交到 `main`。
3. 确认 `package.json` 的版本号与待发布标签一致。例如版本 `0.2.2` 对应标签 `v0.2.2`。
4. 在 `main` 的最新提交上创建并推送标签：

   ```sh
   git switch main
   git pull --ff-only
   git tag -a v0.2.2 -m "Release v0.2.2"
   git push origin v0.2.2
   ```

5. 在 GitHub Actions 中观察 `Desktop Release` 工作流。macOS 和 Windows 作业必须全部成功。
6. 如果 Release 被标记为 Prerelease，说明本次包含 ad-hoc 签名的 macOS 应用或未签名 Windows 桌面包。macOS 用户需要先移除 quarantine，再尝试右键“打开”；Windows 用户可能看到 SmartScreen 警告。优先分发 ZIP 供手动解压运行。
7. 检查 GitHub Release 是否包含以下文件：
   - 全部 macOS 架构的 DMG、ZIP 和 `.blockmap`。
   - Windows EXE、ZIP 和 `.blockmap`。
   - `latest-mac.yml` 与 `latest.yml`，macOS 元数据声明 ZIP，Windows 元数据声明 EXE 或 ZIP。
   - `desktop-SHA256SUMS`。
8. 从 Release 下载 macOS ZIP，确认可以挂载或安装，并检查签名和公证状态。
9. 从 Release 下载 Windows EXE 和 ZIP，确认 EXE 可以安装并检查数字签名选项卡，确认 ZIP 中的应用程序可以运行。
10. 验证更新检查能够读取当前版本的 `latest-mac.yml` 与 `latest.yml`。

已有 Release 会继续保留原有资产。新建 Release 先保存为草稿，全部桌面上传完成后公开发布。同一标签上的 npm 发布工作流可以并行运行，两者保留各自资产。

macOS 公证可能因 Apple 服务队列或网络问题失败。修复凭据或服务问题后，在 GitHub Actions 中重新运行失败作业。不要移动已经推送的版本标签。

## 校验和验证

`desktop-SHA256SUMS` 覆盖 Release 中的全部桌面产物、更新元数据和 blockmap 文件。工作流在本地生成 `SHA256SUMS`，再复制为 `desktop-SHA256SUMS`。Release 只上传 `desktop-SHA256SUMS`，避免与现有 npm 发布工作流的 `SHA256SUMS` 资产争用名称。macOS 上使用以下命令验证：

```sh
shasum -a 256 -c desktop-SHA256SUMS
```

Windows PowerShell 使用以下命令验证：

```powershell
Get-Content desktop-SHA256SUMS | ForEach-Object {
  $expected, $file = $_ -split '  ', 2
  $actual = (Get-FileHash $file -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "校验失败: $file" }
}
```

`latest-mac.yml` 与 `latest.yml` 中的 SHA512 由 electron-builder 生成。macOS 装订公证票据后，工作流会刷新这些值。客户端使用这些元数据验证下载文件。

## 回滚

桌面更新依赖 `latest-mac.yml` 与 `latest.yml`。回滚时优先阻止客户端下载错误版本。

1. 在 GitHub Releases 中将错误版本标记为 Prerelease，使默认稳定版更新通道跳过该版本。
2. 确认前一个稳定版 Release 中仍有完整的安装包、blockmap 和更新元数据。
3. 如果错误版本已经公开了一段时间，在 Release 说明中记录受影响版本、问题和处理状态。
4. 如果错误版本是当前唯一稳定版，暂时删除其 `latest-mac.yml` 与 `latest.yml`，停止自动更新。不要只删除安装包而保留元数据。
5. 修复问题后增加新的补丁版本号，重新发布。不要复用或移动旧标签。
6. 如果签名密钥泄露，立即吊销对应证书，替换 Secrets，并为新版本重新签名。撤销已经安装应用的证书信任需要单独通知用户。

重跑工作流不会修复已经上传的错误文件。需要发布新版本时，必须使用新的版本号和标签。
