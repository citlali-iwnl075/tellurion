# Windows x64 免安装试用版

普通自测和常规截图用 `guide=off` 隐藏设置助手，不会把引导记为完成。开发版的 `TELLURION_SMOKE=shots` 还会在 `TELLURION_SHOTS` 指定的目录输出 `real-guide.png` 和 `real-guide-models.png`，分别展示第 1 步和第 3 步。

打包版可在 `TELLURION_SMOKE=package` 时另设 `TELLURION_CHECK_GUIDE=1`。每次请给 `TELLURION_USERDATA` 指定全新的测试目录。这个检查会拍下首次引导，模拟 Esc 关闭，验证重新加载后保持关闭、设置页可重新打开，并拍下模型与强度。两张图保存在测试目录中，成功会输出 `"setupGuide":true`。

主窗口和桌宠共用 `resources/brand/app.ico`。脚本只复制核过 SHA-256 的 ICO，再用打包工具已有的 resedit 嵌入程序，回读每种分辨率的图像和原有 ASAR 完整性记录。更换图标时请先检查来源和图像内容，再更新脚本里的哈希。

构建时会把 `docs/使用说明.md` 作为独立文件放在程序旁边。检查试用版画面时，在全新简中沙盒的 `TELLURION_SMOKE=package` 模式下设置 `TELLURION_CHECK_PAGES=1`。自测会检查每位伙伴的模型选单和思考强度选中状态、实际设备页的只读连接、配对列表与写入授权默认状态和 Gallery 入口，在沙盒里生成伙伴区截图 `settings.png` 和设备页截图 `devices.png`，不会覆盖已有截图。截图仅限本机验收，分享前检查是否包含本机路径。

想走一遍首次试用流程，可在 `TELLURION_SMOKE=package` 下加 `TELLURION_CHECK_FLOWS=1`。请在全新临时目录里创建同级的 `trial-profile` 和空的 `trial-workspace`，把前者的绝对路径设为 `TELLURION_USERDATA`。在前者的 `workspace.json` 写入 `{"version":1,"root":"D:/示例临时目录/trial-workspace"}`，用实际路径替换示例。检查只适用于简体中文的空白环境。程序会核对初始消息、调用和手机授权，查看额度卡，创建测试团队，展开和收起团队额度，点名一位伙伴并确认不会送出消息，检查已找到的语音模型或打开下载提示后取消，保存再暂停定时简报，停用和重新启用伙伴，取消移除，再移除所有伙伴，从空大厅加回一位并核对没有自动入队。成功会输出 `"trialFlows":true`。请保留隔离，勿使用自己的工作目录或既有用户资料。

需要核对真实额度时，在下文的 `TELLURION_SMOKE=package` 测试中额外设置 `TELLURION_CHECK_QUOTA=1`。使用全新的沙盒资料目录和已登录、能报告 5 小时或 7 天额度的 Codex CLI。离屏窗口会等候最多 18 秒，核对默认昵称「Codex」卡片的百分比和进度条与主进程回报一致，输出 `"codexQuotaMatches":true` 并将单张卡片存为沙盒内的 `quota-card.png`。不会覆盖同名截图。截图含个人额度，仅供本机核对，勿随包分发。

在有 MSVC、Windows SDK、Rust、Node 和已安装依赖的 Windows x64 环境中，从 `app/` 运行 `npm run package:win`。Rust 必须已缓存 `service/Cargo.lock` 的依赖，使用默认的 `service/target`。设置 `ELECTRON_CACHE` 指向包含各个哈希子目录的缓存根目录，或用 `TELLURION_ELECTRON_ZIP` 指定和 `package.json` 版本一致的 Windows x64 Electron ZIP 绝对路径。脚本先核对 SHA-256，再离线构建服务、检查类型、构建前端并打包，不签章、不发布。

只有看到最后的 `Verified` 才交付。每次构建在仓库的 `dist/` 下创建独立目录，分发其中完整的 `win-unpacked/`，可将它改名后整体压缩。解压后运行 `Tellurion.exe`。保持 `resources/` 和运行库的相对位置，勿附带构建日志、用户配置、头像缓存或资料库。

打包版沿用 Electron 的用户资料目录和已有的 `TELLURION_USERDATA` 覆盖方式。首次启动默认关闭伙伴调用，开启后要完整退出再启动。打包版忽略开发用的 TELLURION_DISPATCH，冒烟检查始终禁用模型调用。需要隔离测试时，在单独的终端设置 `TELLURION_USERDATA` 为新的绝对目录，并设置 `TELLURION_SMOKE=package` 后启动成品，等待进程退出。此模式用隐藏窗口检查首页、preload、IPC、协议版本、频道和伙伴，不发消息。退出码应为 0，标准输出应包含 `"rendererAndService":true`。同一资料目录下改用 `TELLURION_SMOKE=1` 可核对重启后的服务统计。测试结束后关闭该终端，避免测试环境变量影响正常启动。

真 CLI 验证（Claude、Codex 的隔离参数、工具与技能载入）见 `real-cli-check.README.md`。平时用 stub 模式验证脚本流程；只有明确加上 `--real --provider claude` 或 `--provider codex` 才会调用真实 CLI，执行前会印出指令与次数并等待 5 秒。
