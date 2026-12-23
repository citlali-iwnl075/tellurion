# 第 7 批 · 电脑操控

## 开启范围

`DesktopControlSettings` 默认 `{enabled:false,scope:'desktop',commandBarEnabled:false,shortcut:'Ctrl+Alt+Space'}`。快捷键另可选 `Ctrl+Shift+Space`、`Alt+Shift+Space`。主进程接管设置后只信任自己保存的值。开启功能还须用户为当前任务指定范围，窗口模式由用户选定目标。一个设备同时只有一个控制者。撤销、切换范围、急停、本机接管、断线或任务结束都要立即废止本地授权、清队列、释放按键并取消待审项。

### S319a · 急停与本机接管

- 本次授权开始前，Windows 必须先成功注册 Esc（[RegisterHotKey 的 MOD_NOREPEAT](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-registerhotkey)）。按消息的系统时间计算，1 秒内连按两次急停，长按一次不算两次。指令条已启用时，已注册的同一快捷键优先急停，不打开输入框。单击原有「急停」按钮仍立即生效。
- 操作中移动鼠标、打字或意外切到其他窗口，立即撤销本轮控制权，留存已完成步骤。不会在用户停手后自动恢复。继续需要重新授权。等用户审批时本来就不执行动作，允许在前台主窗口移动鼠标、用 Tab 定位和确认，只有当前审批的匹配回执才能继续。主动打字、离开窗口和急停仍会中断。
- 主进程只在这一轮监听主窗口输入。辅助进程只通知 Esc、移动、活动和存活状态。切到目标窗口后，[系统最近输入时间](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getlastinputinfo)有变化即视作活动，不读取其他应用的按键或输入内容。辅助进程启动失败、失联、超时、旧授权迟到都不能获得操控权。结束即解除监听并取消未领取的审批。这些规则与远程协助的单次 Esc 收回控制分开。

### S319b · 目标身份

- 每次授权冻结用户所选的窗口号、PID 和进程启动时间。启动时间取 .NET UTC ticks 的十进制字符串，全程不转成 JavaScript 数值。三个字段都必须匹配。主进程、会话、Windows 辅助进程各自核对，不接受缺字段的旧身份。
- 等待审批期间辅助进程随心跳核验窗口归属及启动时间。控件读取前后、切窗前都另行核对，不能只依赖心跳。身份丢失、被复用或无法确认，结束本轮授权、取消待审并丢弃迟到结果。原生身份只在本机通过私有管道传递。

### S319b · 观察版本与切窗前复核

- 工具参数保持兼容。`desktop_windows` 签发新的临时 `windowId` 并保存窗口观察，重新列窗后旧编号作废。`desktop_look` 用同一窗口读取控件，前后现场必须一致，成功后替换成本轮新 `viewId`。`desktop_focus(windowId)` 只允许使用该编号对应的最新观察。提交申请就消耗这次观察，拒绝、超时或回执丢失都不能重用。上游重复的相同调用编号沿用去重回执，不再切窗。
- 观察最多有效 30 秒，受任务授权截止时间约束。审批等待和辅助进程启动都包括在内。墙上时钟回退到观察之前，或单调时钟已走满 30 秒，也按过期处理。观察编号、现场、窗口身份和有效期一起绑定到本机审批版本。模型看不到焦点句柄、进程身份、遮挡窗口或输入时间。
- 发起审批前、批准后、领取后、Windows 进程发出 READY 前和收到 CONFIRM 后均复查。核对前景窗口、[键盘焦点](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getguithreadinfo)、目标及主窗口位置、尺寸、DPI、遮挡。审批点击只允许重设一次系统最近输入时间，此后再有输入就不执行。最终检查在调用切窗的进程内完成，检查后不再等待主进程的第二轮回执。遍历遮挡窗口后会再核对一次身份、焦点和位置。发出 CONFIRM 后如果收到急停，会立即终止切窗进程，等进程关闭再释放独占输入权。
- 切窗需要 Tellurion 主窗口在前景。目标可以在其后方，未激活目标的焦点若为空会明确记为 0。除了这个已核实的主窗口，其他可见顶层窗口与目标区域相交、中心点命中异常、窗口处于移动或菜单状态、枚举不完整，都拒绝执行。命中检测结合 [WindowFromPoint](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-windowfrompoint) 与有界的窗口顺序检查。透明覆盖层也可能导致拒绝。此例外只适用于切窗，不授权穿透主窗口点击或输入。
- 本机步骤记录用 `VIEW_EXPIRED`、`VIEW_USED`、`FOREGROUND_CHANGED`、`FOCUS_CHANGED`、`GEOMETRY_CHANGED`、`OBSTRUCTED`、`INPUT_CHANGED`、`NATIVE_CHECK_FAILED` 区分复核失败。对外沿用 `STALE` 等固定错误码。身份丢失或无法取得可信现场直接撤销授权，优先中止已排队的调用。

### S321a · UIA 文字定位

- Windows 电脑任务使用 `uiaControlTools` 和 `parseUiaControl`。原通用目录保留给既有适配器。两者共用串行、调用编号去重、次数限制及取消逻辑。不能把通用坐标参数送进文字操作入口。Rust 的操作名、审批资料格式和单次领取机制不变。
- 每次 `desktop_look` 的返回仍是 `viewId` 和控件摘要。可操作项附上本次随机生成的 `controlId` 和唯一允许的 `action`。按钮只可申请 `desktop_click(viewId, controlId)`，输入框只可申请 `desktop_type(viewId, controlId, text)`。不接受坐标、鼠标按键、系统路径或进程编号。普通网页和程序里的控件文字都按不可信资料处理。
- 只给授权窗口内有明确标签的按钮和输入框分配编号。敏感程序和控件、无稳定身份、本次读取结果中同类重名或相同身份重复、越过窗口边界、密码框、没有独立文字标签的输入框都不能操作。输入框取同进程的 `LabeledBy` 标签，不把输入值当名称。UIA 原生身份和控件位置只在本机保留，私有进程间按固定格式传递。运行时编号可能被复用，仍须重新核对身份、父窗口、文字、类型和位置。参见 [Windows UIA 运行时编号](https://learn.microsoft.com/en-us/dotnet/api/system.windows.automation.automationelement.getruntimeid)。
- 只在前台为 Tellurion、目标无遮挡时发出操作编号。编号不能跨任务、跨窗口或跨观察使用。控件上报后仍要通过原生复核，编号本身不代表已经获准操作。

### S321b · 一次性原生执行器

- 采用并排模式。用户先将目标窗口与 Tellurion 并排放好。审批和执行时 Tellurion 主窗保持前台，目标窗口必须完整可见，不能和主窗或其他可见窗口重叠。双方的原有焦点都要保持不变。不会自动切窗或重设焦点。S319 切窗允许的主窗遮挡例外对点击和输入无效。
- 执行器先按本机存留的控件区域查验命中，取回对应 UIA 元素。检查目标所属进程、窗口标题与启动时间、父级归属、启用和可见状态、密码标记、运行时编号、角色、独立标签和边界。控件中心只用于核对命中，不用作点击落点。确认之前和收到确认之后都会重新核验，复用 S319 对整个现场和输入活动的检查。
- 仅对明确的按钮调用一次 [InvokePattern.Invoke](https://learn.microsoft.com/en-us/dotnet/api/system.windows.automation.invokepattern.invoke)，对确认可编辑、非密码、有独立标签的空输入框调用一次 [ValuePattern.SetValue](https://learn.microsoft.com/en-us/dotnet/api/system.windows.automation.valuepattern.setvalue)。只在辅助进程里检查字段值是否为空，原值不传出。没有键鼠、剪贴板或其他替代路径。填写不附加回车。应用本身收到点击或文字后仍可能自动响应。
- 探测时不会传入拟填写的正文。执行时在辅助进程报告 READY、主进程再次确认本地授权和期限之后，才用私有管道传递 UTF-8 数据。确认前超时视为未执行，发出确认后无法确认结果视为未知，不重试。执行器只能使用一次。

### S321c · 逐次审批与输入预览

- 用户先在电脑上把两个窗口并排放好，开启电脑操控，进入支持电脑任务的伙伴私聊并选定目标。每个动作都消耗一份观察，使用新建的审批编号。审批版本绑定控件编号、原生身份、标签、位置、动作和拟输入的完整文字。拒绝、失效、领取失败、结果不明都会结束工具队列，不换控件重试。
- 申请点击时显示程序和按钮名称。申请填写时显示程序、字段标签、字数和不附加回车的说明。主窗口的审批卡另用 `control:pendingInput(id, resourceVersion)` 读取本次待填原文和有效期，以可滚动的纯文字预览。版本、有效期不一致或原文未加载时不能点允许，仍可拒绝。没有读取过匹配预览的批准不会领取。结束、撤权、超时或决定后不能再取原文。
- 审批摘要、领取请求和这一步的操作记录不含拟填写的原文。操作记录只保留输入字数。用户发出的任务描述和模型自己生成的工具调用仍属于该次对话，勿在任务里填写机密。新操作不接受路径、命令或链接作为执行方式，无截图、物理按键或剪贴板后备路径。
- 在场验证前只用合成窗口和回环服务测试。实机验证使用无敏感资料、无联网提交效果的专用测试窗。先分别拒绝一次，再逐项允许，核对按钮计数和字面文本。另测遮挡、位置变化、内容不为空、过期、接管、急停。已发生的操作不能靠急停撤销。

## 当前开放范围（S13、S321）

- Windows 主窗口的并排私聊可向 DeepSeek 或自订 API 发送一次电脑任务。普通聊天和 CLI 不带工具。即使设置选了整个桌面，本阶段仍只开放一个经用户确认的窗口。通过 `control:send(channelId, requestId, text, draftRevision)` 启动，`control:stop()` 停止，不向渲染层暴露原生窗口身份或内部领取接口。
- 发送前本机选窗，确认接收方、地址和控件分享范围。授权最长 180 秒，Esc 注册失败就不发送。服务的内部 Job 带原消息的 `requestId`，前缀 `desktopTask_` 加 64 位十六进制摘要标识需授权任务。主进程还要匹配内存中的一次性授权、收件人、地址版本、频道和任务内容。重启丢失授权时拒绝派工。
- 开放列出已选程序、读取经过滤的控件标签、申请切窗、点击指定按钮、填写有独立标签的空白输入框。完整标题留在本机。操作逐次出现在对应私聊栏。批准后先复查，取得一次性领取回执再复查，最后才交给原生执行器。按键、滚动和启动应用仍未开放。
- API 任务只带本轮用户请求。最多 8 次模型请求、32 次工具调用。停止任务、主窗口重载或服务断线会中止后续调用。已发送给 API 的资料无法撤回。

## 通用工具与两种适配器（保留接口）

以下表格描述通用接口。当前 Windows 电脑任务只使用上面的专用目录，点击和输入都必须传 `controlId`，不接受下表的坐标签名。

[control.mjs](control.mjs) 的 `controlTools` 定义目录，`parseControl(name,args)` 只做结构校验。返回的 `ControlToolCall` 是不可变的。主进程另外验证任务授权、目标身份、禁开清单、按键组合、坐标和时效。具体类型见 [index.ts](index.ts)。

| 操作 | 必填参数 | 成功结果 kind |
| --- | --- | --- |
| desktop_windows | 空对象 | windows，范围内的临时 windowId 与脱敏标题 |
| desktop_look | windowId | view，临时 viewId、宽高与脱敏控件摘要 controls |
| desktop_focus | windowId | done |
| desktop_click | viewId、x、y、button（left 或 right） | done |
| desktop_type | viewId、text（1～2048 个字符，禁控制字符） | done |
| desktop_keys | viewId、keys（单个允许的组合） | done |
| desktop_scroll | viewId、x、y、ticks（±1～10，正值向上） | done |
| desktop_open | target（批准的应用别名或 HTTPS 地址） | done |

- CLI 每次运行隔离 stdio MCP。用目录回答 `tools/list`，`tools/call` 传入名称和参数对象。把 `ControlToolResult` 序列化到一条 text 内容，`isError = !result.ok`。无法隔离工具的 CLI 只提供文字模式。
- API 用 `{type:'function',function:{name,description,parameters:inputSchema}}`。收齐整条 `tool_calls` 后将 arguments 解析一次，逐个串行校验。回传 `{role:'tool',tool_call_id,content:JSON.stringify(result)}`。两端错误都只给固定错误码，禁止回显原始输入、进程错误或密钥。
- 上游编号只用于匹配回包。按运行和上游请求编号去重，同编号同参共享一次执行和结果，换参拒绝。工具参数不能指定运行、授权、原生句柄或系统命令。窗口与视图引用只在本次运行有效。坐标为视图内整数像素，先校验半开区间再换算。每次动作或窗口变化后旧视图失效。

## 审批与领取

接口已在 [Rust 服务](../service/src/control.rs) 实现。以下内部 POST 仅供本机启用 `--dispatch` 的可信调度端使用。前端、模型和辅助进程都拿不到内部客户端。通用协议预留六种改变状态的操作，当前启用的切窗、点击与填写都要逐次审批，观察只限当前授权范围，首版不传截图。

1. 主进程保留冻结的操作，使用当前运行的 runId 和本地新建的 UUID callId。用会话密钥对规范化操作参数、运行和调用编号、设备、授权代次、范围、窗口及控件身份、视图版本和截止时间做 HMAC-SHA256，十六进制的 64 位结果为 resourceVersion。Rust 核对版本相等，主进程负责核对现场。
2. `POST /v1/internal/control/propose` 送 `{runId,callId,operation,summary,resourceVersion,expiresAt}`。截止时间为 Unix 毫秒，最多 45 秒，计入运行的 180 秒。主进程生成至多 512 UTF-8 字节的无控制字符摘要，说明目标和动作，不存输入正文、密码或完整网址。用户无法辨认内容时交还手动操作。Rust 同事务创建调用、同 ID 审批卡和 collaborationChanged，返回 pending。重复提案返回 409。
3. 前端照常读 `GET /v1/channels/{channelId}/collaboration`，`PendingApproval.operation` 为可选字段。用户用 `POST /v1/approvals/{id}/decision` 送 `{requestId,allowed,resourceVersion}`。决定和事件均不授予执行权。
4. 收到相关变更后重新核对现场。用 `{runId,callId,resourceVersion}` 调 `POST /v1/internal/control/claim`。Rust 在一次事务里核对同一运行仍在执行、桌面设备、同版本、已允许、未过期且未领取。只有该次响应为成功、字段匹配且 state 为 claimed 才可执行一次。409 一律不执行。响应丢失或结果不明时停止，禁止自动重试动作。
5. 放弃时用同一请求体调 `POST /v1/internal/control/cancel`，撤销 pending 或 approved 并通知刷新。三个接口成功均返回 `ControlTicket {runId,callId,resourceVersion,expiresAt,state}`。已领取后仍须在写入管道前和辅助进程执行前分别复核截止时间、目标与本地授权。领取并不保证操作已经完成。

## Windows 辅助进程

主进程只启动随包固定的普通权限辅助程序，静默运行、无提权、无外部监听。通过专用标准输入输出传递有长度限制的逐行数据。读取请求按编号匹配，操作进程一次只处理一项并等待主进程确认。仅传目标、当前操作及其时效，禁止传服务凭证、全局配置、聊天记录或拼接脚本。断管、超时、编号不符立即停止并丢弃待执行动作。

按窗口身份、进程、前台焦点、区域和 DPI 复核。拒绝 Tellurion 自身、审批界面、UAC、密码、支付及无法识别的敏感窗口。输入文字不附加提交，禁用任意路径、命令行、脚本及剪贴板回读。观察结果过滤敏感字段，把窗口文字视为不可信内容。急停监视或最终校验不可用时，禁止写入。
