# 第 6 批 · 设备配对 v1（S14 草案）

先做身份，随后才接画面和触控板。与 CLI、键鼠开放无依赖。沿用 [架构短文](../research/arch-batch5-7.md) 的分层。本文是前端模拟和 Rust 实作的共同约定。

## 设备页

时间为 UTC Unix 毫秒。ID 为小写带连字符的 UUID，绑定设备用 `device-<uuid>`。枚举与 JSON 字段如下。

```ts
type Platform = 'android' | 'ios' | 'ipados'
type Invitation = { inviteId: string, code: string, expiresAt: number }
type Candidate = { name: string, platform: Platform, fingerprint: string }
type Pending = Candidate & { inviteId: string, expiresAt: number }
type Device = Candidate & { id: string, generation: number, pairedAt: number }
type DevicePage = {
  now: number, items: Device[], pending: Pending | null,
  invitation: { inviteId: string, expiresAt: number } | null
}
```

以下接口仅电脑主进程可用，沿用本机会话。首版不用新事件。打开设备页时读一次，等待配对时每 2 秒重读，决定、撤销、冲突后立即重读。用 now 校正倒计时。列表按 pairedAt 降序、id 升序排列，只有生效中的远程绑定，不能由此推断在线状态。

| 电脑端接口 | 请求体 | 成功回传 |
| --- | --- | --- |
| GET /v1/devices | 无 | DevicePage |
| POST /v1/pairings | {} | Invitation，只有这次回传有明码 |
| POST /v1/pairings/{inviteId}/decision | {allow:true,fingerprint} 或 {allow:false,fingerprint:null} | {device:Device} 或 {device:null} |
| POST /v1/devices/{id}/revoke | {expectedGeneration} | {id,generation,revokedAt}，返回新代次 |

- 一次只留一份邀请，用户明确点“生成新码”立即取代旧码和旧候选。有效期 120 秒，进入待确认后不续期。取消与拒绝走同一个 allow=false。页面离开或配对结束清除明码，重载不恢复，丢回包只刷新状态，所有变更请求都不自动重试。
- 配对码是含前导零的 8 位十进制字符串，展示为 4 + 4，扫码内容为 UTF-8 紧凑 JSON `{"v":1,"inviteId":"…","code":"…","expiresAt":0}`（填实际值）。本机生成二维码，禁用第三方生成网址、日志、URL 参数、剪贴板自动复制与持久缓存。扫码解析后仍需核对邀请、地址和截止时间。
- 确认卡显示设备名、平台、完整公钥指纹与倒计时。两端都显示指纹前 16 个十六进制字符，每 4 位一组，提示本人核对一致后再确认。确认发送完整指纹。设备名只作纯文字展示。配对成功后另有“撤销这台设备”，二次确认指明设备和指纹。
- 错误沿用 400 INVALID、401 UNAUTHORIZED、404 NOT_FOUND、409 REVISION_CONFLICT、413 TOO_LARGE、503 BUSY。过期、错代次或候选变更都要让用户重读和重新选择，不能悄悄改用新代次。

## 手机端与信任边界

S14 用同一回环服务模拟两端。以下四个接口是独立白名单，仍在现有 Host、Origin 和本机鉴权之内，由测试端模拟未来的可信传输层。只允许下列方法和路径，严禁通用 HTTP 代理。本机令牌、管理接口、内部领取、事件流永远不下发给手机。此批不增加监听地址、不部署中继。后续先验证 Tailscale 对端和端到端加密通道，绑定电脑身份后才允许手机提交短码。仅扫码不能证明电脑身份。

| 设备侧接口 | 请求体 | 成功回传 |
| --- | --- | --- |
| GET /v1/device/invitation | 无 | {inviteId,expiresAt}，无邀请码时 404 |
| POST /v1/device/pair | {inviteId,code,name,platform,publicKey,signature} | {status:"pending",fingerprint,expiresAt} |
| POST /v1/device/challenge | {fingerprint} | {deviceId,generation,nonce,expiresAt} |
| POST /v1/device/prove | {deviceId,generation,nonce,signature} | {deviceId,generation}，只证明本次请求的身份 |

1. 手机生成专用 P-256 签名密钥，私钥留在本机。公钥为 SEC1 非压缩 65 字节（首字节 04），签名为 ECDSA P-256/SHA-256 固定宽度 r‖s 共 64 字节。二进制均用小写十六进制，fingerprint 为原始公钥的 SHA-256 十六进制。用 [ring 固定长度验签](https://docs.rs/ring/0.17.14/ring/signature/index.html) 的 ECDSA_P256_SHA256_FIXED。名称为 1～96 UTF-8 字节，不允许首尾空白、控制符或双向覆盖字符。
2. 扫码或手输后查询当前公开邀请。用 LF 连接下列字段，UTF-8 编码，末尾无 LF。签名绑定邀请和申请内容，短码单独核对，避免在签名中留下可离线猜测的短码摘要。
   - pair 签名原文为 `Tellurion/pair/v1\n{inviteId}\n{publicKey}\n{platform}\n{name}`。
   - prove 签名原文为 `Tellurion/prove/v1\n{deviceId}\n{generation}\n{nonce}`，代次为无前导零的十进制。
3. 邀请 ID 使用随机 UUID v4。短码用系统安全随机数均匀抽样。服务只在内存保留带随机秘密盐的摘要，恒时比较。每份邀请最多 5 次失败，失败计数不能因请求返回错误而回滚。失败统一 401，正确码且签名通过时原子消耗，只有一个待确认者。已消费、错误或过期不可再申请。短码限次与有效期参考 [RFC 8628 §5.1](https://www.rfc-editor.org/rfc/rfc8628.html#section-5.1)。
4. 电脑确认同时核对候选、完整指纹和时限，事务写入 device 和 pairing。首绑 generation=1。同一活跃密钥不能重复登记。撤销在同一事务里标记 revoked_at、代次加一、结束该设备全部未结束的 remote_session 并撤销关联授权。保留设备记录和审计历史。重新绑定同一把钥匙要重新走完整流程，沿用设备 ID、更新名称和平台、代次再加一。旧请求永远不能撤销新绑定。
5. 手机用指纹查询挑战。未确认、未知或已撤销均回 401。每台只留一份 32 字节随机 nonce，30 秒到期，再申请即替换。匹配的挑战先消耗再验签，验签失败也不能重放。验证成功前再核对当前代次和未撤销状态。时限以服务端为准，使用单调时钟防系统回拨。重启清空邀请、候选、挑战及活跃权限，保留绑定。挑战使用参考 [RFC 9449 §8](https://www.rfc-editor.org/rfc/rfc9449.html#section-8)。
6. 用配对表确定设备身份，不能接受客户端自报的操作人。prove 的结果不能用作后续请求凭证。后续传输接入时，设备身份须与经验证的会话绑定，逐次检查代次，撤销立即断流。配对不自动开放聊天、审批、看屏或控制。

## 审批身份

S14 将本机认证结果显式传给审批决定事务，沿用本机会话对应的 desktop。审批卡的 device_id 表示操作发生的电脑，decision.device_id 表示决定者。不得用请求正文、路径、标题或手机传来的 deviceId 替代认证结果。旧回执与 desktop-only 领取规则保持兼容。

后续单独验收远程审批权限。开启之前，任何配对设备均不能代批。开启时需把决定者的设备代次、会话、审批编号、resourceVersion 和决定绑定在同一次验权操作中。在决定与领取两处复核撤销，决定后撤销也必须阻止领取。审批只允许一次，不能把 SQL 中的 desktop 条件直接删掉。
