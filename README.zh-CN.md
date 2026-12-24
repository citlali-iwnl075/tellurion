<p align="center"><img src="docs/images/hero-zh.jpg" alt="Tellurion：几位 AI，一个团队。电脑和手机显示同一个团队。" width="100%"></p>

<p align="center"><a href="README.md">English</a> · 简体中文 · <a href="README.ja.md">日本語</a></p>

<p align="center"><b><a href="https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.3/Tellurion-0.1.3-win-x64.zip">下载 Windows 版</a></b> &nbsp;·&nbsp; <b><a href="https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.3/Tellurion-0.1.3-android.apk">下载 Android 版</a></b> &nbsp;·&nbsp; <a href="https://github.com/citlali-iwnl075/tellurion/releases">所有版本</a></p>

Tellurion 把你已经在用的 AI 工具编成一个团队。Claude Code、Codex、Antigravity CLI 和 DeepSeek 在同一个频道里说话，看同一份任务看板，改同一个项目文件夹。它装在你的 Windows 电脑上，手机可以连过来。

## 一个频道，几位伙伴

<p align="center"><img src="docs/images/team-zh.jpg" alt="团队频道里有四位 AI 伙伴，右边是任务看板" width="100%"></p>

消息可以发给全队，也可以 @ 其中一位。每条回复下面都能展开，看它做了哪些步骤。伙伴正在忙时，消息可以先放进草稿箱，等它忙完再送出，也可以立刻送出。你能停下其中一位，也能让全队停下。

伙伴需要你决定时会发来提问。做完的成果会放进「提交」，由你验收，或写明理由退回。

## 出门用手机接着看

<p align="center"><img src="docs/images/phones-zh.jpg" alt="手机端：审批请求、团队频道和任务看板" width="100%"></p>

在手机上看频道、回答提问、批准某一步，或者派新任务。手机通过你自己的 Tailscale 网络直接连到电脑，中间没有 Tellurion 的服务器。

## Token 花在哪里

<p align="center"><img src="docs/images/usage-zh.jpg" alt="用量页：每位 AI 的 token、订阅等值和 API 花费" width="100%"></p>

Claude Code、Codex、Antigravity 和 DeepSeek 的用量放在同一页，可以按日期、项目或 AI 来看。填上每个订阅付了多少钱，它会算出同样的 token 走 API 要花多少。金额是按公开价格估算的。本页图片用的都是示例数据。

## 还有这些

- **团队记忆。** 伙伴提议要记住什么，你同意了才会留下。
- **文件历史。** 伙伴改过的文件会留快照，可以逐行比对和还原。
- **其他 AI 服务。** 兼容 OpenAI 接口的服务都能加成伙伴。
- **知识库（实验中）。** 搜索你自己文件夹里的文字，包括 PDF 和 Office 文件，伙伴也能查。
- **定时消息和每日简报（实验中）。** 电脑开着时才会运行。
- **本地助手（选装，实验中）。** 在你电脑上运行的小模型，能总结对话、听语音指令，不花伙伴的额度。推荐的模型约 3.3 GB，有 NVIDIA 显卡时约 5.3 GB。

## 适合谁

适合你，如果你已经在用两家以上的 AI 写程序或做文件，想让它们互相检查、自己只看结果，也想把对话和文件留在自己的电脑上。

先等等，如果你用的是 Mac 或 Linux，还没有任何一家 AI 的订阅或 API Key，或者要的是多人一起用的云端服务。

## 安装

| | |
|---|---|
| **Windows x64** | 下载 [zip](https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.3/Tellurion-0.1.3-win-x64.zip)，解压后运行 `Tellurion.exe`，其他文件要留在同一个文件夹里。App 还没有代码签名，Windows 可能显示「未知发行者」；选「更多信息」，再选「仍要运行」。 |
| **Android** | 安装 [APK](https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.3/Tellurion-0.1.3-android.apk)（测试版）。可以填 API Key 单独使用，也可以连自己电脑上的 Tellurion；要连电脑的话，两边都要有 Tailscale。 |
| **iOS** | 下载 `ios-unsigned.ipa`。安装包不带签名，安装时**要用你自己的 Apple ID 签名**，例如用 Sideloadly。免费的 Apple 帐号大约每 7 天要重签一次。连接电脑需要 iOS 或 iPadOS 17 以上。有 Mac 的话，也能从源码构建，见 [`mobile/README.md`](mobile/README.md)。 |
| **macOS** | 正在做测试版，还没有下载。 |

装好后建第一个团队：

1. 打开「设置 → AI 伙伴 → 伙伴连接」。Tellurion 会列出电脑上找到的 Claude Code、Codex 和 Antigravity CLI，沿用它们现有的登录。DeepSeek API key 和自定义端点也在这里填。
2. 在「大厅」点「新建团队」，选好伙伴，发出第一条消息。
3. 要连手机，就在电脑上打开「设备」，用手机 App 扫配对码。

## 隐私

- 留在你的电脑里：团队、消息、附件、任务看板、记忆、文件修订快照、知识库与索引、用量统计、设置与 API key。内建的本机服务只监听 127.0.0.1。
- 只在你用到该功能时才送出：你的消息会送到你选择的 AI 服务（CLI 送到它自己的供应商；API 或自定义伙伴送到你设置的端点）。Tellurion 没有遥测。下载——本地模型与引擎（来自 Hugging Face 与 llama.cpp releases）、技能包（GitHub raw 文件）——只在你安装时才发生。App 会向 GitHub 查询有没有新版本，只提示、不自动安装；电脑版可以在设置里关掉。
- 手机 App 通过你自己的 Tailscale 网络直接连到这台电脑（HTTPS，配对时固定凭证指纹），中间没有 Tellurion 的中继服务器。

## 目前限制

- 只支持 Windows x64，且没有代码签名：Windows 会显示「未知发行者」。
- 手机 App 还是测试包。CI 流程会构建 Android 调试 APK 与未签名的 iOS IPA 当作下载 artifact；iOS 没有签好名的安装包，要用你自己的 Apple ID 自行签名（见 `mobile/README.md`）。
- 部分功能仍是实验、还在真实 CLI 与设备上验证：伙伴之间传话和互相派工、把技能装进真实 CLI、伙伴通过工具查知识库、电脑操控、语音输入与每日简报。
- 本地助手只支持 Windows x64。

## 从源码构建

<details>
<summary>需要的工具和指令</summary>

需要：Node.js（含 npm）、Rust 工具链（cargo），在 Windows x64 上。打包桌面 App 还需要 MSVC 与 Windows SDK（见 `app/scripts/README.md`）。

在仓库根目录（协议与服务）：

    node protocol/generate.mjs --check
    cargo fmt --manifest-path service/Cargo.toml --check
    cargo clippy --manifest-path service/Cargo.toml --locked --all-targets -- -D warnings
    cargo test --manifest-path service/Cargo.toml --locked
    cargo build --manifest-path service/Cargo.toml --locked
    node --test service/tests/*.mjs

桌面 App（测试和打包会读手机端套件的授权，所以 `mobile` 里也要先跑一次 `npm install`）：

    cd app
    npm install
    npm run typecheck
    npm test
    npm run build
    npm run dev
    npm run package:win

`npm run package:win` 会做锁定依赖的离线 release 构建（Rust 服务），再用 electron-builder 在 `dist/` 下产出未打包成安装包的 Windows 文件夹（`win-unpacked/Tellurion.exe`）；它不会产生安装包。它需要缓存的 Electron runtime zip（设 `TELLURION_ELECTRON_ZIP` 指向 `electron-v<version>-win32-x64.zip`，见 `app/scripts/package-win.cjs`）。`npm run dev` 不需要打包步骤。

手机壳（Capacitor）：

    cd mobile
    npm install
    npm test
    npm run build

`npm run build` 会把桌面版前端打包进 `mobile/www`；接着用 Capacitor CLI 加 Android 或 iOS 平台，再用 Android Studio 或 Xcode 构建（见 `mobile/README.md`）。

</details>

## 共创者

Tellurion 由一个人和一队 AI 伙伴一起做出来。

| 谁 | 做了什么 |
|---|---|
| [@citlali-iwnl075](https://github.com/citlali-iwnl075) | 想法、产品决定、每一版的试用 |
| Claude（Claude Code） | 规划、界面和文案 |
| Codex | 本机服务、测试、审查和打包 |
| Gemini（Antigravity） | 画面验收 |
| DeepSeek | 资料整理、清理和初稿 |

## 授权

[MIT](LICENSE)。第三方标志和套件沿用各自的授权，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
