# 应用更新

默认安装包无需更新服务。带更新源和公开验签密钥的安装包会在启动时检查更新，并在进程运行期间（包括隐藏到托盘时）每小时检查。用户也可以在设置里手动检查。发现新版后自动下载并验签，界面提示版本已下载，由用户点击「安装更新」才安装。已验签的安装包在当前进程内保留，只有更高版本验签通过才会替换。退出后需要重新下载。Windows 安装程序接管退出和重启，macOS 安装完成后可点击重新启动。

## 从 GitHub Releases 分发

1. 在项目目录运行 `npm run tauri -- signer generate -w ~/.tauri/stock-fund.key`，备份私钥并保留密码。所有后续版本沿用这套密钥，已安装的客户端用内置公钥验证更新。
2. 在公开 GitHub 仓库的 **Settings → Secrets and variables → Actions** 中，将 `.pub` 的完整内容写入变量 `TAURI_UPDATER_PUBLIC_KEY`，将私钥内容和密码写入 Secrets `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。
3. 要发布新版本，提升 `src-tauri/tauri.conf.json` 的稳定版本号后合并到 `main`。**Desktop build** 会并行运行完整界面回归、发布规则单测和双平台构建。只有这些任务全部通过，且版本高于已公开的稳定版，才会签名构建两个平台并上传到同一份 Release 草稿。
4. 自动发布任务以客户端使用的公钥验证两份更新包，确认签名绑定目标版本，再生成 `latest.json`。两平台齐备、验签通过才公开并设为 Latest。相同或更低的版本只跑 CI。手动运行 **Build signed updates** 会保留已验证的 Release 草稿。
5. 客户端通过 `releases/latest/download/latest.json` 检查更新。已有离线安装需先手动安装一次带更新源的构建。

当前工作流使用 Tauri 更新签名。macOS 构建使用临时签名，公开发行所用的 Developer ID 签名和公证，以及 Windows 发布者签名，需分别配置。

## 正式构建配置

将以下内容写入发布环境的 Tauri 配置覆盖文件，再以 `npm run tauri -- build --config <配置文件>` 构建。端点和公钥使用发布环境实际值。公钥是 `.pub` 文件内容。发布流水线用 `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 提供签名材料。

```json
{
  "bundle": {
    "createUpdaterArtifacts": true
  },
  "plugins": {
    "updater": {
      "endpoints": ["https://releases.example.invalid/latest.json"],
      "pubkey": "<更新公钥>",
      "requireSignedVersion": true
    }
  }
}
```

- Windows x64 使用 NSIS 安装程序，macOS Apple Silicon 使用更新用的 `.app.tar.gz`。DMG 用于手动安装。
- 清单中的 `platforms` 以 `windows-x86_64`、`darwin-aarch64` 等平台名区分。每个平台的 `url` 指向对应的更新产物，`signature` 填该产物的 `.sig` 内容。先上传全部产物，再更新清单。
- 更新器在安装前校验产物签名、清单版本与签名内的版本。只接受高于当前应用版本的更新。构建时由 Tauri CLI 绑定版本，手工签名用 `signer sign --app-version <版本>`。
- 更新验签和操作系统代码签名各自配置。正式 macOS 分发还需要代码签名与公证。
- 旧 Electron 版本使用不同更新格式。用户首次迁移通过安装 Tauri 版本，之后进入 Tauri 更新渠道。

[Tauri 更新插件文档](https://v2.tauri.app/plugin/updater/)

## 本地签名验收

在临时工作目录用本地测试密钥和隔离应用标识操作。Debug 构建允许显式配置回环 HTTP，仅接受 `127.0.0.1` 或 `[::1]` 的清单和产物地址。正式构建要求 HTTPS。

1. 运行 `npm run tauri -- signer generate --ci --write-keys /绝对路径/fixture.key`。将生成的公钥写入 Debug 配置覆盖文件，配置唯一 `identifier`、`plugins.updater.requireSignedVersion: true`、`plugins.updater.dangerousInsecureTransportProtocol: true` 及回环端点。调试密钥仅用于本地样本。
2. 使用同一应用标识和更新配置构建两份 Debug 应用，版本为 `0.1.0` 和 `0.1.1`。在 macOS 选择 `--bundles app` 并将应用复制到临时安装路径。Windows 选择 `--bundles nsis` 并使用隔离的测试安装。
3. 在 macOS 用 `COPYFILE_DISABLE=1 tar -czf fixture.app.tar.gz -C <新版应用目录> <应用名>.app` 生成更新包。Windows 直接使用新版 NSIS 安装程序。运行 `npm run tauri -- signer sign --private-key-path /绝对路径/fixture.key --app-version 0.1.1 <更新包>`。
4. 在临时目录写入清单，提供 `version`、`notes`、`platforms`。以 `python3 -m http.server 18754 --bind 127.0.0.1 --directory <临时更新目录>` 启动更新源。清单和产物都使用 `http://127.0.0.1:18754/`。
5. 首先发布测试用的错误签名、篡改产物或把清单版本填为 `0.1.2`，从 `0.1.0` 启动或手动检查。确认验签错误在设置中可见、没有安装入口，且运行中的版本和安装目录版本仍为 `0.1.0`。恢复原始文件与匹配的签名和版本，确认自动下载后仍为 `0.1.0`。点击「安装更新」，在 macOS 点击「重新启动」，在 Windows 等待安装程序重新启动应用，验证运行版本升级到 `0.1.1` 且保留设置。
6. 用无更新配置的默认构建重新启动，确认设置页显示更新源未配置，启动时不请求清单。
