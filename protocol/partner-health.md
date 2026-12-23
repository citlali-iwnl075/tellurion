# S468 伙伴连接与主动回报

主窗口 host()?.partnerHealth，类型见 app/src/shared/notify/partnerHealth.ts。check() 读取本机已有证据，返回 {checkedAt, rows} 或 null（服务不可用）。时间戳均为毫秒。onChange 订阅刷新，onReport 仅在前景收到即时回报，两个方法都返回取消函数。界面显示 report.text，可用 items 做详情，按 id 去重，不写进聊天。后台由主进程使用现有通知，沿用 notify.get / notify.patch 的进度通知开关，不额外做一个开关。

状态 ok 最近一轮成功，signedOut 明确未登录，missing 找不到程序，exhausted 额度用完，failed 最近一轮失败，unknown 无可靠证据。程序存在、填过密钥、没报错都不算成功。状态变化和任务结束、卡住的回报短时合并，用户按停不算失败。只读本地服务，不发试探性请求，不加载模型。

主窗口进入、离开聊天时调用 viewing?(channelId | null)。回报发出前按前台正在看的频道过滤 finished、stuck，worse、recovered 仍保留。带频道的条目包含 channelId 和可选 channelName，显示名优先取该队昵称，每件一行。伙伴有任何一轮运行中时不提醒排队。成功证据保留 24 小时，失败和明确未登录不因闲置消失，后续成功回执可确认恢复。额度用原有时效。
