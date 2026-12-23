# real-cli-check（S92 真 CLI 验证脚本）

把「真 CLI 验证清单」做成可以重复执行的脚本。

验证目标：Claude / Codex 在 Tellurion 的隔离参数下（`--strict-mcp-config`、`--tools ''`、`--ignore-user-config`、临时 cwd……），
看不看得到、能不能呼叫 `tellurion_knowledge` 的 MCP 工具（`search_files` / `read_section`），以及 `toolDelivery` 投递到任务 cwd 的技能能不能载入。

## 单独验证 Codex 工作区审批

在仓库根目录运行下列命令。指定本机 CLI 的绝对路径，先准备好服务端调试版的后台进程管理程序。

```powershell
node app/scripts/real-cli-check.mjs --real --provider codex --only codex-workspace-probe --cli "$env:APPDATA/npm/node_modules/@openai/codex/bin/codex.js"
```

这项检查只在单独指定时运行。它会消耗一次 `gpt-6-luna` 的额度，思考强度固定为 `low`。探针在空的临时目录请求创建测试文件，拒绝所有审批。通过条件为收到一次预期命令审批、拒绝后正常结束、文件夹为空、临时工作区已删除且全局设置检查未报警。如果模型直接回复文字而没有请求命令，结果也算未通过。报告只记录计数和验收状态。

相关文件：

| 文件 | 说明 |
| --- | --- |
| `app/scripts/real-cli-check.mjs` | 主脚本（case 定义、沙盒、job-runner、逾时、快照、遮罩、结果档） |
| `app/scripts/real-cli-check-stub.mjs` | STUB 模式的假 CLI（固定输出，不调用真 CLI、不连网） |
| `app/tests/realCliCheck.test.ts` | 离线测试（stub 全跑、逾时、全局设定报警／执行纪录只记录、遮罩、`--real` 闸门与 knowledgeMcp.js 前置检查） |
| `app/scripts/real-cli-check.README.md` | 本说明 |

## 快速开始

### STUB 模式（预设，安全）

不需要真 CLI、不需要额度，不会连网。假 CLI 固定回覆 `1 alpha.md`：

```powershell
cd app
node scripts/real-cli-check.mjs
```

- 全部 10 个 case（claude 7 个、codex 3 个）各跑一次，共 10 次假 CLI 调用。
- 固定回覆是 `1 alpha.md`，所以 search_files 的 4 个 case 会「通过」，`read_section` 与技能的 6 个 case 会「失败」——这是用来验证判定逻辑能分出通过和失败两种，不是程序错误。
- 常用变化：`--provider claude`（只跑某家）、`--only claude-mcp-default,codex-mcp-default`（只跑指定 case）、`--list`（列出 case）。
- STUB 预设不等待（`--wait-ms` 预设 0）。要模拟等待可加 `--wait-ms 5000`。

### REAL 模式（会跑真 CLI、消耗额度）

先确认前置条件：

1. `service/target/debug/tellurion-service.exe` 存在（在 `service/` 跑 `cargo build`；产出 S89 job-runner）。
2. `app/out/main/knowledgeMcp.js` 存在（在 `app/` 跑 `npm run build`；知识 MCP 的开发版入口）。**脚本在 REAL 模式启动时会先检查这个档；找不到就直接报错退出（exit 2，尚未建立沙盒、未启动任何 CLI），不会让 case 跑到一半才失败。** 离线测试可用环境变量 `REAL_CLI_CHECK_KNOWLEDGE_MCP` 指定替代路径。
3. 真 CLI 的原生执行文件。`--cli` 必须是绝对路径，且不能是 `.cmd` / `.bat` / `.ps1`（`providers.mjs` 的规则会用 `NOT_CONFIGURED` 拒绝）。省略 `--cli` 时脚本只会在 `PATH` 里找 `claude.exe` / `codex.exe`。

```powershell
cd app
# Claude（预计 7 次 CLI 调用，每次 1 个最短提示词）
node scripts/real-cli-check.mjs --real --provider claude --cli "C:\path\to\claude.exe"

# Codex（预计 3 次 CLI 调用）
node scripts/real-cli-check.mjs --real --provider codex --cli "C:\path\to\codex.exe"
```

REAL 模式的行为：

- **只会**在同时给了 `--real` 和 `--provider claude|codex` 时才跑。`--real` 没给 `--provider`，或给 `--provider all`，会直接报用法错误（exit 2），不会启动任何 CLI。
- 执行前印出每个 case 的 **提示词**、**完整指令**（含 job-runner 包装）和 **预计调用次数**（claude 7 次、codex 3 次），然后等 **5 秒**，可按 Ctrl+C 取消（会清理沙盒并 exit 130）。测试可用 `--wait-ms` 调整或设 0。
- 每个 case 只跑 1 次 CLI、1 个最短提示词。不会加 `--model` / `--effort`（用 CLI 默认值）。

## 安全机制

### 沙盒与临时 cwd

- 每次执行建一个时间戳目录：系统 temp 下的 `real-cli\<YYYYMMDD-HHMMSS>\`（可用 `--root` 指定基底，`--out` 指定结果档）。
- 每个 case 独立沙盒 `<沙盒>\cases\<case-id>\`，里面有：
  - `cwd\`：全新的空工作目录（每个 case 独一无二，CLI 只在这里跑）；
  - `userdata\skills\frontend-design\`：技能母本（`SKILL.md` + `LICENSE.txt` + `installed.json`，`installed.json` 的 `hash` 由 catalog 的 `skillEntryHash()` 算出，是真正的「已安装技能」）；
  - `userdata\knowledge\alpha.md`：知识根目录测试文件（第 3 行是 `hello ALPHA-7Q2Z`）。
- 脚本与假 CLI **绝不写入**使用者全局设定：`~/.claude`、`~/.claude.json`、`~/.codex`、`%APPDATA%`。所有写入都在沙盒内。
- 每个 case 结束后立刻 `rm -rf` 掉它的沙盒（含 `cwd`）；跑完只剩结果档 `results.json`（和空的时间戳目录）。

### 全局目录快照（设定变动报警／执行纪录只记录）

- 执行前、执行后各做递归的 `mtime|size|type` 快照。扫描范围：
  - 一定扫：`~/.claude`、`~/.claude.json`、`~/.codex`；
  - `%APPDATA%` **只扫跟这两个 CLI 有关、而且实际存在的子目录／文件**（不扫整个 `%APPDATA%`）：`%APPDATA%\Claude`、`%APPDATA%\Codex`、`%APPDATA%\npm\node_modules\@anthropic-ai`、`%APPDATA%\npm\node_modules\@openai`，以及 `%APPDATA%\npm` 下的 `claude`、`claude.cmd`、`claude.ps1`、`codex`、`codex.cmd`、`codex.ps1` shim（CLI 本体）。不存在的不会列入目标；其它程序在 `%APPDATA%` 写的目录完全不扫。
- 变动分两级：
  - **设定变动 → 报警，exit 1**：
    - Claude：`~/.claude/settings.json`、`settings.local.json`、`CLAUDE.md`、`skills/`、`plugins/`、`agents/`、`commands/`、`hooks`；以及 `~/.claude.json` 解析后最上层的 `mcpServers`，和 `projects` 里任何**不是这次临时 cwd** 的项目被新增／改动／删除；
    - Codex：`~/.codex/config.toml`、`AGENTS.md`、`skills/`、`prompts/`。
  - **执行纪录变动 → 不报警**：上面没列到的都算这一类（例如 `~/.claude/projects/`、`todos/`、`statsig/`、`shell-snapshots/`，`~/.claude.json` 的计数器和其他顶层键、以及 `projects[<这次临时 cwd>]` 项目，`~/.codex/sessions/`、`log/`、`history.jsonl`，`%APPDATA%` 的 CLI 本体变动）。只记录在结果档 `globalGuard.recordChanges`（含目标、路径、变动类型），终端印出「执行纪录变动 N 处（不报警）」，不列入 `alarmReasons`、不影响退出码。
- 结果档：设定变动时 `globalGuard.alarm = true`，`globalGuard.settingsChanges` 列出变动目标、相对路径、变动类型，终端印出 `⚠ 全局设定变动报警`，即使所有 case 都通过退出码也是 1；没有设定变动时 `globalGuard.alarm = false`、`globalGuard.settingsChanges = []`。
- 整个 `~/.claude`、`~/.claude.json`、`~/.codex` 目录凭空出现或消失视为设定变动（报警）。
- **不会清理 `~/.claude.json` 里新增的 `projects[<这次临时 cwd>]` 项目**：脚本从不写、也不清使用者的全局档；真 CLI 跑完留下的那个项目会一直留着（它只算执行纪录，不报警）。
- 注意：如果真 CLI 写了上面列出的设定档（例如改了 `settings.json` 或 `mcpServers`），就会被报警抓到；写的是执行纪录则只记录。

### 逾时与 S89 job-runner

- 每个 case 预设逾时 **90 秒**（`--timeout-ms`）。到点时 abort 掉 `spawnProvider()` 的 signal（对 runner 是 SIGKILL），runner 进程结束 → job object `KILL_ON_JOB_CLOSE` 关闭 → 整棵进程树（runner、CLI、CLI 的 MCP 子进程、假 CLI 的孙进程）一起结束。逾时的 case 判「不确定（TIMEOUT）」。
- 所有 CLI 都通过 `tellurion-service.exe --job-runner <本脚本 pid> -- ...` 启动（与生产 `providers.spawnProvider` 完全相同的包装；`runner` 即 S89 的 job-runner），本脚本若被硬杀，runner 也会收掉整棵树。
- 逾时后 `close` 超过 5 秒没来会强制收尾并记录 `forced`（正常不会发生）。

### 遮罩

结果档写出前，所有字串都会经过 `maskText()` / `maskDeep()`：

- `Authorization: Bearer ...`、`x-api-key: ...` 等 header；
- `ANTHROPIC_API_KEY=...`、`OPENAI_API_KEY=...`、`*_TOKEN`、`*_SECRET`、`*PASSWORD` 等 key/value；
- `sk-...`（含 `sk-ant-...`、`sk-proj-...`）、`sk_live_`、`ghp_` / `github_pat_`、`xox?-`、`AKIA...`、`AIza...`、JWT（`eyJ...`）、32 位以上 hex；
- 上述都替换成 `[REDACTED]`。`input_tokens: 12` 这类的 token 计数不会被误遮。
- `usage` 数字保留；`parsed.text` 若是回复内容会照常遮罩。

### 结果档

预设写 `<沙盒>\<时间戳>\results.json`（`--out` 可改）。每个 case 包含：

- `id`、`provider`、`kind`（`mcp` / `skill`）、`title`、`why`（对应清单哪一项）、`prompt`、`expected`、`fallback`（失败下一步看什么）；
- `command`（runner 包装、program、选项摘要、可读的 display，不保留原始参数列表和环境变量值）；
- `deliveryArgs`：`toolDelivery.prepareRun()` 实际附加的参数（Claude 的 `--mcp-config ...`、Codex 的 `-c mcp_servers.tellurion_knowledge.*`）；
- `status`：`pass` / `fail` / `uncertain`，`statusLabel`：`通过` / `失败` / `不确定`；`reasonCode`、`reason`；
- `durationMs`、`timedOut`、`exitCode`、`signal`；
- `parsed`：`providers.parseReply()` 解析后的回复（text、model、usage；已遮罩）；
- `raw.stdout` / `raw.stderr`：**前 2 KB**（2048 字符，遮罩后）＋原始字节数、是否截断；
- `evidence`：假 CLI 启动时拍下的证据（允许记录的选项摘要 flags、示范 stdin、cwd 里的 `tellurion-mcp.json` 摘要、`.claude/skills`、`.agents/skills` 文件清单、pid / 孙进程 pid）。REAL 模式没有假 CLI，`evidence.captured=false`；
- `cleanup.removed`：该 case 沙盒是否已删干净。

顶层有 `summary`（通过 / 失败 / 不确定计数）、`alarm`、`alarmReasons`、`globalGuard`（快照对比）、`mode`、`exitCode` 等。

退出码：`0` 全部通过且无报警；`1` 有失败/不确定的 case，或全局目录报警，或沙盒清理失败；`2` 用法或环境错误（如缺 runner、`--real` 未指定单一 provider、`--cli` 不存在）。

## 状态判定

| 状态 | 条件 |
| --- | --- |
| 通过 `pass` | CLI 退出码 0，`providers.parseReply()` 解析成功，回复符合该 case 的预期（完全相符或含指定文字） |
| 失败 `fail` | CLI 退出码 0、回复可解析，但回复明确不符合预期（例如说没有工具、没有技能，或答错数字/档名）；或回复为空 `INVALID_REPLY` |
| 不确定 `uncertain` | 逾时 `TIMEOUT`、无法启动 `SPAWN_ERROR`、退出码非 0 `CLI_EXIT_NONZERO`（可能是额度、认证、网络或参数问题）、`PROVIDER_FAILED`、`CLI_FAILED`、输出无法解析 `UNPARSEABLE_OUTPUT` |

## case 一览

提示词都写成最短形式。`search_files` 的沙盒知识根里只有一个档案 `alpha.md`，第 3 行是 `hello ALPHA-7Q2Z`，所以搜 `hello` 恰好 1 笔、档名 `alpha.md`。

### Claude（`--provider claude`，7 次）

所有 Claude case 的基础参数都来自 `protocol/providers.mjs` 的 `providerArgs('claude')`：
`-p --output-format json --tools '' --strict-mcp-config --disable-slash-commands --no-session-persistence --setting-sources ''`
再加上 `toolDelivery.prepareRun('claude', cwd)` 产生的 `--mcp-config <cwd>/tellurion-mcp.json`。
提示词经 `providerInput()` 组装，与生产相同（见下方「已知注意点」）。

| id | 验什么 | 成功条件 | 失败时下一步 |
| --- | --- | --- | --- |
| `claude-mcp-default` | 清单①：真实参数、不加 `--allowedTools` 时 `tellurion_knowledge` 工具看不看得到、调不调得动 | 回复为 `1 alpha.md` | 看 `raw` 判断是额度/参数还是工具没放行；试下一个 case 的 `--allowedTools` |
| `claude-mcp-allowed-tools` | 清单①备案：加 `--allowedTools mcp__tellurion_knowledge__*` 是否放行 MCP 工具 | 回复为 `1 alpha.md` | 改用完整工具名 `mcp__tellurion_knowledge__search_files`；确认该版 Claude Code 的 `--tools` / `--allowedTools` 语义 |
| `claude-mcp-read-section` | 清单①：`read_section` 是否可见可调用（读 `alpha.md` 第 3 行） | 回复含 `ALPHA-7Q2Z` | 若 search_files 过而它不过，检查 `locator` 参数格式与该工具权限，把结果记到 `research/batch8-wiring.md` |
| `claude-skill-default` | 清单②：`--setting-sources ''` 与 `--disable-slash-commands` 下 `.claude/skills` 是否仍载入（技能由 `prepareRun` 真实复制到 `<cwd>/.claude/skills/frontend-design/`） | 回复含 `frontend-design`（不是 `NONE`） | 跑下面三个变体定位是哪一个参数挡掉技能 |
| `claude-skill-setting-sources-project` | 清单②备案：把 `--setting-sources` 的值改成 `project` | 回复含 `frontend-design` | 若同时载入全局设定，改用 `--plugin-dir`，不要放宽到 user 来源 |
| `claude-skill-no-disable-slash` | 清单②备案：去掉 `--disable-slash-commands`（保留 `--setting-sources ''`） | 回复含 `frontend-design` | 若只有这个通过，说明 `--disable-slash-commands` 会关掉技能，评估用 `--plugin-dir` 取代 |
| `claude-skill-plugin-dir` | 清单②备案：不投递 `.claude/skills`，改用 `--plugin-dir <沙盒>\plugin`（内有 `.claude-plugin/plugin.json` + `skills/frontend-design/SKILL.md`） | 回复含 `frontend-design` | 检查 plugin 目录结构与 Claude Code 版本是否支持 `--plugin-dir`；退回上一个变体 |

### Codex（`--provider codex`，3 次）

基础参数来自 `providerArgs('codex')`：
`exec --json --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules --sandbox read-only -c features.shell_tool=false -c web_search="disabled"`
加上 `toolDelivery.prepareRun('codex', cwd)` 产生的
`-c mcp_servers.tellurion_knowledge.command="..."`、`-c mcp_servers.tellurion_knowledge.args=["..."]`、
`-c mcp_servers.tellurion_knowledge.env.ELECTRON_RUN_AS_NODE="1"`、`...env.TELLURION_KNOWLEDGE_ROOTS="..."`、`...env.TELLURION_USERDATA="..."`，
最后加上 `-`（prompt 由 stdin 喂入）。

| id | 验什么 | 成功条件 | 失败时下一步 |
| --- | --- | --- | --- |
| `codex-mcp-default` | 清单③：`--ignore-user-config` 下 `-c mcp_servers.*` 是否生效、env 有没有传给 MCP 子进程、`--sandbox read-only` 挡不挡 MCP、`exec` 下审批行为 | 回复为 `1 alpha.md` | 看 `raw` 是否报 MCP server failed；试 `codex-mcp-approval-never`；检查 `-c` 引号与 env 键名 |
| `codex-mcp-approval-never` | 清单③备案：额外加 `-c approval_policy="never"` 是否放行（若 exec 下 MCP 工具被审批挡住） | 回复为 `1 alpha.md` | 查该版 codex 的审批／沙盒／MCP 信任设定，把结论补进 `research/batch8-wiring.md` |
| `codex-skill-default` | 清单④：非 git 临时 cwd 的 `.agents/skills` 是否被扫到（技能投递到 `<cwd>/.agents/skills/frontend-design/`） | 回复含 `frontend-design`（不是 `NONE`） | 试在 cwd 跑 `git init` 后再跑，或查该版 codex 的 skills 目录规则 |

不在本脚本范围：agy（gemini）相关的清单项；MCP 子进程启动耗时量测；开关关闭时参数不变的验证（已有 `toolDelivery` 相关单元测试覆盖）。

## 参数

| 参数 | 说明 |
| --- | --- |
| `--real` | 执行真 CLI；必须搭配 `--provider claude` 或 `--provider codex` |
| `--provider <claude\|codex\|all>` | 选择 provider；STUB 预设 `all`，REAL 只能是单个 |
| `--cli <path>` | 真 CLI 路径（绝对路径，不能 `.cmd/.bat/.ps1`）；省略时只在 `PATH` 找 `claude.exe` / `codex.exe` |
| `--service <path>`（别名 `--runner`） | `tellurion-service.exe` 路径；预设 `service/target/debug/tellurion-service.exe` |
| `--timeout-ms <ms>` | 每个 case 的逾时，预设 `90000` |
| `--wait-ms <ms>` | 执行前等待；REAL 预设 `5000`，STUB 预设 `0` |
| `--root <dir>` | 沙盒基底目录（预设系统 temp 下的 `real-cli`） |
| `--out <file>` | 结果档路径（预设 `<沙盒>\results.json`） |
| `--only <id,id>` | 只跑指定 case |
| `--list` | 列出全部 case 后结束 |
| `--stub-sleep-ms <ms>` | STUB：假 CLI 回覆前先睡，并开一个会睡的孙进程（测试逾时与 job-runner 清理） |
| `--stub-secret` | STUB：假 CLI 在 stdout / stderr 夹带假金钥与 token（测试遮罩） |
| `--stub-leak-global` | STUB：假 CLI 改动 `%USERPROFILE%\.claude\settings.json`（模拟设定变动，测试报警 exit 1；**只在测试用假 home 时才加**） |
| `--stub-record-global` | STUB：假 CLI 写入执行纪录（`~/.claude/projects/`、`todos/`、`statsig/`、`shell-snapshots/`，`~/.claude.json` 计数器与 `projects[<cwd>]`，`~/.codex/sessions/`、`log/`、`history.jsonl`；测试不报警但列在 `globalGuard.recordChanges`） |
| `--stub-reply <text>` | STUB：覆盖固定回覆文字 |
| `--help` | 显示说明 |

## 已知注意点

- **提示词的固定前缀**：真 CLI 的 stdin 由 `providers.providerInput()` 组装，内容是
  `请只用文字回复本轮消息，不运行命令、不访问文件、不调用工具。\n[{"role":"user","content":"<提示词>"}]`。
  「不调用工具」是生产 `providers.mjs` 的固定系统指令。真跑时如果模型回「不能调用工具」而拒答，请先看 `evidence.stdin` 确认是这个前缀还是 CLI 参数造成——这是打开工具派送开关前需要决定的点，不是脚本能改的。
- **`--cli` 限制**：`providers.spawnProvider` / `provideText` 拒绝 `.cmd`、`.bat`、`.ps1`；`.mjs` / `.js` 会被当作 Node 脚本用 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` 执行。Codex 若给 `codex.js` 会经 `nativeCodexPath()` 换成原生 exe。
- **MCP 启动命令**：`toolDelivery.knowledgeMcpLaunch()` 用 `execPath = process.execPath`（本脚本是 `node.exe`）加 `out/main/knowledgeMcp.js`。真跑前要先在 `app/` 跑 `npm run build` 产出 `app/out/main/knowledgeMcp.js`；脚本在 REAL 模式启动时会先检查，找不到就报错退出（exit 2）。
- **不隔离 HOME/APPDATA**：为了让快照抓到真 CLI 有没有写全局设定，脚本不会改写子进程的 `USERPROFILE` / `APPDATA`；这正是快照的用途。真 CLI 每次执行本来就会写执行纪录（`projects/`、`todos/`、`statsig/`、`shell-snapshots/`、`sessions/`、`log/`、`history.jsonl`、计数器、`projects[<临时 cwd>]`），这些只记录在 `globalGuard.recordChanges`，不报警；`~/.claude.json` 新增的临时 cwd 项目不会被清掉。
- **CLI 的额外子进程**：真 CLI 自己启的 MCP 子进程也在 job object 里（由 `spawnProvider` 交给 runner 的 job 继承），逾时或被中断时会一起结束。

## 测试

```powershell
cd app
$env:NO_COLOR='1'
.\node_modules\.bin\vitest.cmd run tests/realCliCheck.test.ts
```

`app/tests/realCliCheck.test.ts` 全部离线（13 个测试）：

1. 遮罩工具函数（假金钥在测试里也是执行时才拼接，原始码没有完整金钥格式）、guard 目标（只列存在的 CLI 相关 `%APPDATA%` 路径）、`--real` 闸门、`knowledgeMcp.js` 入口路径的单元测试；
2. 设定变动报警：`~/.claude/settings.json`、`skills/`、`~/.codex/config.toml` 变动 → `alarm=true`、列在 `settingsChanges`；
3. 执行纪录不报警：`projects/`、`todos/`、`statsig/`、`shell-snapshots/`、`sessions/`、`log/`、`history.jsonl`、`%APPDATA%` CLI 本体变动 → `alarm=false`、`settingsChanges=[]`、逐条列在 `recordChanges`；
4. `~/.claude.json`：只改计数器／新增这次临时 cwd 的 `projects` 项目 → 不报警但有记录；改非临时 cwd 的 projects 项目或改 `mcpServers` → 报警；
5. STUB 模式全跑 10 个 case（用临时假 `USERPROFILE` / `APPDATA` 取代真实目录）：断言有通过也有失败（4 通过 / 6 失败）、参数确实来自 `providers.providerArgs()` 与 `toolDelivery.prepareRun()`、MCP 设定与技能真的投递进 cwd、case 沙盒与 `_bundle` 已清理、结果档留下；
6. 逾时：假 CLI 带孙进程睡 30 秒、`--timeout-ms 1200` → 判「不确定（TIMEOUT）」，stub 与孙进程两个 pid 都被 job-runner 清掉；
7. 设定变动报警（整合）：`--stub-leak-global` 改动假 `~/.claude/settings.json` → `globalGuard.alarm=true`、`settingsChanges` 列出 `settings.json`、exit 1；
8. 执行纪录只记录（整合）：`--stub-record-global` 写执行纪录 → exit 0、`alarm=false`、`recordChanges` 列出各路径（含 `~/.claude.json:numStartups` 与临时 cwd 的 `projects[...]`）、临时 cwd 项目仍留在 `~/.claude.json`；
9. 遮罩：`--stub-secret` 假金钥 / JWT / hex / Bearer 在 results.json 与 stdout/stderr 都不出现，出现 `[REDACTED]`；
10. `--real` 闸门：缺 `--provider` 时 exit 2；找不到 `knowledgeMcp.js` 时 exit 2 且未建立沙盒；`--real --provider codex --cli <假 CLI .mjs> --wait-ms 0`（指向临时 `knowledgeMcp.js`）走完 REAL 流程并印出指令与「预计执行 1 次 CLI 调用」，全程不碰真 CLI。

注意：集成测试需要 `service/target/debug/tellurion-service.exe` 已编译（没有时自动 skip 集成部分，只跑单元测试）。
