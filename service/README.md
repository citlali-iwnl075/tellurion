# Tellurion 本机服务 · 第 3 批团队与文字调度

只使用独立的本机开发资料夹。每份资料夹对应单工作区、单用户、单写入进程。SQLite 文件是 `tellurion.sqlite`，同目录有进程锁和 WAL 文件。不要指向 Housemates、网盘目录或日常资料。数据库尚未做静态加密。凭据只预留系统凭据库引用。

## 构建和检查

在仓库根目录的开发者终端运行，需要 Rust 1.89 以上、C 编译器和 Node 22.4 以上。用便携版 MSVC 时，先在同一个终端执行它的环境设置脚本，并把 Cargo 的 bin 放进 PATH。

```text
node protocol/generate.mjs --check
cargo fmt --manifest-path service/Cargo.toml --check
cargo clippy --manifest-path service/Cargo.toml --locked --all-targets -- -D warnings
cargo test --manifest-path service/Cargo.toml --locked
cargo build --manifest-path service/Cargo.toml --locked
node --test service/tests/*.mjs
```

Windows 开发执行档为 `service/target/debug/tellurion-service.exe`。由 [主进程启动器](../protocol/README.md) 启动，直接双击不会创建会话。新库默认只有 home 团队和 general 频道。仅新建测试资料夹时传 demo 才会加四位示例伙伴、lab 团队和五个独立私聊（含 direct）。默认不开调度。传入 providers 后启用真实调度，demo 仅控制测试数据，不阻止外部模型调用。

`node --test service/tests/*.mjs` 默认用 `service/target/debug/tellurion-service.exe`（其他平台为无 `.exe` 的 `tellurion-service`）。要改测别的构建产物，设置 `TELLURION_EXE` 指向那支 exe 即可（PowerShell 先 `$env:TELLURION_EXE = 'D:\...\tellurion-service.exe'`，cmd 用 `set TELLURION_EXE=...`，bash 用 `TELLURION_EXE=/path/to/tellurion-service node --test service/tests/*.mjs`）；所有测试档经共用 helper `service/tests/support/exe.mjs` 取路径，每个档开头会印出实际路径与修改时间，若 exe 比 `service/src` 里任何 `.rs` 档旧，会印出「exe 比原始码旧，结果可能不准」的警告（只警告，不中断）。

## 数据边界

- 迁移见 [001.sql](migrations/001.sql)。先验证 application_id 和 user_version，拒绝其他应用和未来版本。外键、WAL、FULL 同步、单线程写队列，迁移在事务中执行。新迁移追加到 db.rs 的 MIGRATIONS，保持旧编号不变。从已有版本升级前以 VACUUM INTO 留下同目录备份。002.sql 增加 Housemates 文字导入、任务与卡片档案、伙伴间信箱和收据。开发测试只用合成库或指定副本。导入使用单写队列，处理过程中其他数据库请求会排队，进度独立可查。003.sql 补齐每份成员关系的私聊和活动快照。004.sql 增加隐藏成员、建队回执、导入提问回复和运行用量。012.sql 增加运行优先等级。013.sql 给 task 补 description、blocked_by、owner_id、created_at、updated_at 并从 imported_task 回填，读取以 task 为准，imported_task 保留不删。014.sql 给 membership 加可空 nickname（每团队每伙伴的称呼，NULL 表示没有）；旧资料升级后昵称都是 NULL，成员关系保留。目前派工提示词不含团队成员名单或伙伴称呼，本次未改提示词，昵称只通过 Channel.members 读取提供。历史导入不入队。开启调度后保留已配置伙伴并补齐四个标准身份，重启后接续 12 小时内仍有效的排队项，已领取的工作只记中断。
- 消息、请求去重、事件、草稿条件清空同事务提交。通知信号仅用于唤醒，补读走 SQLite。队列上限 128，忙时返回 503。每次从数据库按频道游标取历史，不设时间窗口。
- 表已预留讨论成果、审批与用量、远程、导入、技能和作业。只有协议说明列出的接口已实现。grant 只留审计，不能恢复操作权限。当前只执行文字请求。手机配对、工具调用、移动端事件过滤、通知投递、正式命名管道和打包属于后续批次。
- 直接依赖 axum、tokio、rusqlite、serde、serde_json、uuid、sha2、subtle 的版本和校验值见 Cargo.lock，SQLite 使用 rusqlite bundled。发布前需按发布平台核对完整依赖树和声明文件。
