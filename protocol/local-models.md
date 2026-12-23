# 本地文字助手（S462，Windows x64）

设置页用 `window.tellurion.localModels`，接口见 `app/src/shared/localModels.ts`。调用结果是 `{ok:true,data:LocalState}` 或 `{ok:false,code:ModelError}`，事件直接给 LocalState。先订阅 `onChange(cb)`（返回取消函数），再调 `status()`。进度用 downloadedBytes / totalBytes，单位均为字节。

- `download(id)` 接受任务后立即返回。未装时下载，暂停后续传，已装时切换并自检。一次只用一个。只有 ready 才可用，installed 只表示模型已存到磁盘。
- `cancel()` 停止当前下载或启动并保留进度。`remove(id)` 由画面先确认，清除该模型及残片，最后一个模型移除时清理共用引擎缓存。
- `pickDirectory()` 打开本机目录选择器，取消时不变，选择后移动本应用管理的文件。下载中禁用删除、换目录。
- phase 依次可见 idle、downloading、verifying、starting、ready，另有 paused、moving、error。error 用 error 字段区分平台不支持、空间不足、网络、校验、存储、引擎、忙碌或参数错误。
- 下载量含所选引擎，含 GPU 失败时使用的 CPU 后备引擎（约 27 MiB），离线重启不另下载。默认推荐 [Nanbeige4.3-3B Q4_K_M](https://huggingface.co/Nanbeige/Nanbeige4.3-3B-GGUF)（Apache 2.0，随包附 licenses/Nanbeige-LICENSE.txt），另可选 Google 官方 Gemma 4 QAT Q4_0（Apache 2.0）搭配 llama.cpp b13602（MIT）。一次操作同时准备文字模型、引擎和独立的 Whisper small（whisper.cpp b5907，约 497 MB，已计入总量），两个都自检通过才可用。无需 Python。
- `transcribe(wav: ArrayBuffer)` 收 16 kHz 单声道 16 位 PCM WAV（按 RIFF 块读取，支持 44 与 46 字节头，最长 30 秒），返回 `{ok:true,data:string}` 给画面预览，失败格式同上。不会直接执行命令，改动需沿用现有逐次审批。下载是用户主动操作，启动不会自动下载其他模型。

- ready 表示已安装并通过自检。安装时校验 SHA-256、解压并短暂启动自检，然后释放。首次升级旧版缓存需离线验档并解压一次。以后核对文件清单、大小、修改时间等信息，异常时需重新安装核验。
- 中文输入框听写不载入文字模型。CUDA 安装另含官方 whisper.cpp CUDA 12.4 与 turbo Q5（约 1.31 GB）。每次实查空闲显存，至少 2 GiB 才用 Q5，失败退回 CPU small。两者均不加词表，原文由用户确认。中文进度问答只向本机助手补充当前团队名单，不替换原文或修改收件人。文字请求共用一次载入，末次请求结束后闲置 5 分钟释放，仍显示 ready。载入前检测 CUDA 剩余显存，低于权重大小加 2 GiB 或无法确定（含 Vulkan）则用 CPU。
