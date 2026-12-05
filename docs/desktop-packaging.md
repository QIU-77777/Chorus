# 桌面应用打包

`electron-builder.yml` 生成 CodeBridge 桌面应用。打包前需要合并桌面入口与 Electron 依赖变更，并确认仓库中存在 `desktop/` 入口。配置通过 `extraMetadata.main` 将打包入口设为 `desktop/main.js`，无需修改 `package.json` 的 `main` 字段。

## 构建

安装依赖：

```sh
npm ci
```

重新生成应用图标：

```sh
node scripts/build-desktop-icons.mjs
```

脚本使用 macOS 自带的 `sips` 和 `iconutil`，从 `admin/public/logo.png` 生成 `build/icon.png`、`build/icon.icns` 和 `build/icon.ico`。非 macOS 环境可以直接使用仓库中已提交的图标。

构建 macOS 的 arm64 与 x64 应用：

```sh
npx electron-builder --mac --arm64 --x64
```

构建 Windows 的 x64 应用：

```sh
npx electron-builder --win --x64
```

Windows 配置同时生成 NSIS 安装程序与 ZIP 压缩包。Windows 安装包需要在 Windows 上构建，或在 macOS、Linux 构建环境中安装并配置 Wine。

发布工作流会分别构建 macOS 的 arm64、x64 产物和 Windows 的 x64 产物，再从 `dist/desktop/` 上传到 GitHub Release。

## 产物

产物写入 `dist/desktop/`：

| 平台 | 产物 | 文件名 |
| --- | --- | --- |
| macOS arm64 | DMG、ZIP | `CodeBridge-<version>-mac-arm64.dmg`、`.zip` |
| macOS x64 | DMG、ZIP | `CodeBridge-<version>-mac-x64.dmg`、`.zip` |
| Windows x64 | NSIS 安装程序、ZIP | `CodeBridge-<version>-win-x64.exe`、`.zip` |

应用内容使用 ASAR 打包。配置只包含 `desktop/`、`bin/`、`src/`、`admin/public/`、`prompts.json`、`package.json` 和生产依赖。测试、文档、Markdown 文件和 source map 不进入应用包。

## 签名与公证

签名凭据通过环境变量提供。不要将证书、私钥、密码或公证凭据写入配置文件。

### macOS

签名证书可以从钥匙串自动发现，也可以通过环境变量指定：

```sh
export CSC_NAME='Developer ID Application: <Team Name> (<Team ID>)'
```

如果证书以文件提供：

```sh
export CSC_LINK='/path/to/certificate.p12'
export CSC_KEY_PASSWORD='<certificate-password>'
```

公证支持以下任意一种凭据方式。

Apple API 密钥：

```sh
export APPLE_API_KEY='/path/to/AuthKey_<Key ID>.p8'
export APPLE_API_KEY_ID='<Key ID>'
export APPLE_API_ISSUER='<issuer UUID>'
```

Apple ID 与应用专用密码：

```sh
export APPLE_ID='<apple-id>'
export APPLE_APP_SPECIFIC_PASSWORD='<app-specific-password>'
export APPLE_TEAM_ID='<Team ID>'
```

钥匙串中保存的公证配置：

```sh
export APPLE_KEYCHAIN='/path/to/login.keychain-db'
export APPLE_KEYCHAIN_PROFILE='<notarytool-profile>'
```

配置启用 hardened runtime，并使用 `build/entitlements.mac.plist` 为应用和子组件提供 Electron 所需的 JIT 权限。签名后的 macOS 产物会通过 Apple 公证服务检查。

本地未签名构建可以关闭证书自动发现：

```sh
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac --arm64 --x64 --config.mac.notarize=false
```

未设置签名身份和公证凭据时，不会生成经过签名或公证的发行版本。

### Windows

签名证书可以通过以下环境变量提供：

```sh
export CSC_LINK='C:\path\to\certificate.pfx'
export CSC_KEY_PASSWORD='<certificate-password>'
```

CI 可以将证书内容进行 Base64 编码后存入密钥，并在构建时解码为临时文件。Windows 代码签名需要有效的代码签名证书。
