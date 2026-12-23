# Tellurion

[English](README.md)

Tellurion 是一个 Windows 桌面 App，让多个 AI 伙伴在同一个团队频道里一起做事；手机 App 可以连到电脑上跟着看，也能派工。

## 下载

- Windows x64：[Tellurion-0.1.0-win-x64.zip](https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.0/Tellurion-0.1.0-win-x64.zip)
- Android（测试包）：[Tellurion-0.1.0-android.apk](https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.0/Tellurion-0.1.0-android.apk)

[所有版本](https://github.com/citlali-iwnl075/tellurion/releases)

## 截图

![团队频道和看板](docs/images/team-zh.png)

![Token 战绩](docs/images/usage-zh.png)

<img src="docs/images/phone-zh.png" alt="手机端" width="320">

## 能做什么

- **一个团队频道，多位 AI 伙伴。** 把 Claude Code、Codex 或 Antigravity CLI 加成团队伙伴——各自用你电脑上已经安装并登录的 CLI 运行；也可以加入用 DeepSeek API 或其他 OpenAI 兼容端点服务的伙伴。发消息时发给全队，或 @ 你要的那位伙伴。
- **伙伴做事时看得到进度。** 每条回复下面有一行步骤，显示它思考了多久、走过哪些工具步骤，可以展开看细节。伙伴还在做事时你发的消息会以附注形式送进正在运行的 Claude Code 回合，送不进去的会排在队列里；也可以只停掉某位伙伴，或让全队停下。不急的话可以先放进草稿箱，等伙伴忙完再一次送出。
- **共用任务看板。** 建任务卡、指派给伙伴、设置依赖、改状态，大家看同一份清单。
- **提问与提交集中在一处。** 伙伴需要你决定时会发提问卡；交付成果时会送出一份提交，你可以验收，或填理由退回；两者都在团队抽屉的「给你的」和「提交」分页里。
- **Token 用量与花费一页看完。** Claude Code、Codex、Antigravity、DeepSeek 的用量并到同一页，有总览、日历、项目、明细四种视图，含输入、输出、缓存 token 与估算金额；本机日志删了，每日统计仍保留。
- **团队记忆与文件历史。** 每个团队有一本记忆本，伙伴提的提议要你同意才会留下；伙伴改过的文件会留快照，可以逐行比对并还原。
- **本机知识库。** 把电脑上的文件夹加入知识库，Tellurion 在本机抽取文字（含 PDF 与 Office 文件），可搜文件名与内容并显示出处；内建工具也让伙伴直接查询（实验中）。
- **定时任务与每日简报（实验中）。** 设置 cron 时间，到点由 Tellurion 替你发消息给某个团队或伙伴（电脑要开着）；桌面服务每天还会发一份简报，汇总上次总结之后的讨论。简报由团队的「回话模型」撰写。

## 开始使用

1. 下载上面的 Windows x64 压缩包并解压，让 `resources/` 和 `Tellurion.exe` 放在同一层，然后运行 `Tellurion.exe`。App 还没有代码签名，Windows 可能显示「未知发行者」；选「更多信息」再选「仍要运行」。
2. 打开 Tellurion。本机服务会自动启动；你的团队、消息、设置与历史都留在这台电脑上。
3. 连接你现有的东西：在「设置 → AI 伙伴 → 伙伴连接」里，Tellurion 会列出这台电脑上找到的 Claude Code、Codex、Antigravity CLI 程序（沿用你现有的 CLI 登录）；也可以在这里贴 DeepSeek API key，或加一个自定义 OpenAI 兼容伙伴并填入它的 key 与端点。
4. 在首页点「新建团队」，把要的伙伴加进去，然后发出第一条消息。

## 本地助手（选装）

本地助手是 Tellurion 的内建帮手：装好模型后它会加入每个团队，平时安静，需要时帮你总结对话、说明伙伴做到哪了、提醒你哪位伙伴没连上，不花任何伙伴的额度。打开语音操控后，按住快捷键说话就能让它派工或操作电脑，动手前会先问你。默认不安装。在「本地模型」设置页选一个模型，Tellurion 便会下载所需文件。推荐模型连同引擎和语音文件约 3.3 GB；有 NVIDIA 显卡的电脑会改用更快的引擎和更准的语音文件，合计约 5.3 GB。最大的模型本身约 7 GB。下载后完全在这台电脑上通过 llama.cpp 在本机地址运行，不会调用云端模型；只支持 Windows x64。（实验功能。）

## 隐私

- 留在你的电脑里：团队、消息、附件、任务看板、记忆、文件修订快照、知识库与索引、用量统计、设置与 API key。内建的本机服务只监听 127.0.0.1。
- 只在你用到该功能时才送出：你的消息会送到你选择的 AI 服务（CLI 送到它自己的供应商；API 或自定义伙伴送到你设置的端点）。Tellurion 没有遥测。下载——本地模型与引擎（来自 Hugging Face 与 llama.cpp releases）、技能包（GitHub raw 文件）——只在你安装时才发生。App 会向 GitHub 查询有没有新版本，只提示、不自动安装；电脑版可以在设置里关掉。
- 手机 App 通过你自己的 Tailscale 网络直接连到这台电脑（HTTPS，配对时固定凭证指纹），中间没有 Tellurion 的中继服务器。

## 目前限制

- 只支持 Windows x64，且没有代码签名：Windows 会显示「未知发行者」。
- 手机 App 还是测试包。CI 流程会构建 Android 调试 APK 与未签名的 iOS IPA 当作下载 artifact；iPhone 与 iPad 目前还没有签好名的安装包，iOS 要用你自己的 Apple ID 自行签名（见 `mobile/README.md`）。
- 部分功能仍是实验、还在真实 CLI 与设备上验证：伙伴之间传话和互相派工、把技能装进真实 CLI、伙伴通过工具查知识库、电脑操控、语音输入与每日简报。
- 本地助手只支持 Windows x64。

## 从源码构建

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
