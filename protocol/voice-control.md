# S465 本地语音操控

共享类型见 app/src/shared/control/voiceControl.ts。host()?.voiceControl 可选，预览环境不提供。后端负责 preload 和 host.ts。

Windows 沿用指令条快捷键。轻按照旧，长按约 350 ms 后开始。用现有 Windows PowerShell 辅助启动方式，只在快捷键触发后用 GetAsyncKeyState 高位检查设定组合的三个键，任一放开结束，不装键盘钩子。急停优先。未就绪时不录音。最长 30 秒，超时丢弃。

## 指令条
订阅 onState，按 id 隔离每次说话。recording 开始本机录音，released 立即停，交 audio(id, wav)，格式同 monoWav（16 kHz 单声道 PCM16，最多 30 秒）。失败或用户取消调 cancel(id)，隐藏或 cancelled 停录丢弃，禁止回退到其他听写或云端。transcribing 等待。heard 先展示 text 原文，渲染后调用 heard(id) 才继续。停止类直接 stopped，不等回执。thinking 判断中。draft 只填原文等用户手动确认发送，clarify 请说清单个动作与准确控件名，disabled 提示去设置打开电脑操控，unavailable 提示本地模型或录音不可用。handoff 后主进程收起指令条并显示主窗口，禁止再提交。布尔返回仅表示接收成功，不代表执行成功。

## 主窗口
复用现有窗口授权、输入守卫、单次审批和 UIA 复验。本地任务没有云端 run，不创建聊天。请在主窗口订阅 onApproval，非空按现有电脑审批卡呈现 summary，desktop_type 必须通过 desktopControl.pendingInput(id, resourceVersion) 取到并显示完整原文才允许确认，过期或 null 收起。按钮调 decide(id, resourceVersion, allow)，每张一次。不用 svc 的云端审批接口。onOutcome 表示本次结束，done 完成、cancelled 未执行、clarify 找不到唯一安全控件请说清楚、unknown 结果不确定请核对，不要自动重试。
