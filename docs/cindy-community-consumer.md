# Cindy 社群消费者（默认关闭）

独立入口是 `integrations/cindy/community/ghost.json`。默认包的后台逻辑立即结束，不读取数据库、不调用宿主。离线验收运行 `node --test test/cindy-community.test.mjs`。测试只使用临时 SQLite 和模拟目标，不能作为真实接收证明。

## 上线准备

1. 在运行 Cindy Desktop 的电脑核对版本、插件权限、伙伴 `bot_1796470231848_1jq943` 及其主对话的真实 session ID。版本依据为 0.1.160 的作者手册「插件任务 §4.11」及「Node 工作进程 §4.12」。插件通过 `cindy.targets.resolve({session})` 核对伙伴主对话，`targets.send` 指向固定的 bot，宿主在提交时再次解析。仅接受返回同一 taskId 的 queue 回执。权限包括 agent.tasks、agent.targets 和随包 Node worker（须支持 node:sqlite）。本次没有安装、申请权限、切换归属或投递。
2. 在本机私有目录 `~/.config/maitian-community/`（0700）创建 `sources.json`，仅配置两个绝对文件路径。示例为 `{"inbox":"/path/to/cindy/inbox.db","ops":"/path/to/maitian/ops.db"}`。指向同一部署的 Cindy inbox 和麦田事件库，保持来源文件与目录稳定。worker 以只读方式分别打开两个库，只 SELECT events 的 ID、类型、平台、来源和时间；不加载任何 .env。独立 SQLite 文件 `outbox.sqlite` 存在这个私有目录中，包含 epochs 水位与 outbox 发件账。保留目录和账本，勿以较早备份覆盖运行状态。
3. 获准上线后，在独立目录执行 `node scripts/stage-community-consumer.mjs 新的空路径 已核对的主对话ID 固定切换时刻`。切换时刻填已核对的实际业务切换时间，使用带时区的 ISO 8601 格式，例如 `2026-12-06T14:00:00+08:00`，时间不得晚于执行暂存的当下。暂存只写入启用标识、主对话 ID 和切换时刻。用 Cindy Forge 对暂存目录打包，再另行申请重装批准。正常重启沿用当前安装包和发件账。
4. 插件每五秒扫描最多一百条元数据，每轮最多提交一件。通过后仅报告给伙伴做内部记录。未安装平台写入工具或授权是部署侧对后续伙伴行为的约束，插件自身没有平台连接或写入接口。若需禁止伙伴后续自主外发，先核对该伙伴现有权限、自动化与授权边界，再启用。
5. 只读查看 `sqlite3 -readonly ~/.config/maitian-community/outbox.sqlite 'SELECT status,count(*) FROM outbox GROUP BY status'`。accepted 表示 Cindy 接受该输入，不能据此声称伙伴已处理。unknown 表示宿主可能已接收，或进程在实际发送前已中断。它会阻止任何后续自动发送。保留该记录，人工在 Cindy 核对原目标和原请求后再单独处置。排查后重启同一插件，未知状态仍会阻止发送。
6. 回滚时仅在 Cindy 停用此插件。停用不会撤销已经交给宿主的输入；保留该目录、水位、账本及已有接收端、定时任务、launchd 设置。重新启用已有账本时必须沿用该账本的固定切换时刻。此变更未部署，也未对真实宿主验证回执。

## 固定切换时刻

首次成功扫描时，将包内的切换时刻和入箱水位写入发件账。入箱时间在切换时刻及以前、或入箱时间无效的存量事件，其 ID 哈希写入排除表。水位保留所有切换后才入箱的事件，即使它们与切换前的条目交错。后续仅处理推送的 `comment.created` 和 `dm.received`。创建和入箱时间须严格晚于切换且不晚于扫描时间。若事件发生时间有值，也须符合这个区间。来源事件未写入，或有效时间超前不超过 10 分钟时，当前行保留在水位之后，下一轮重查。入箱超过 10 分钟仍未满足条件，或任一时间戳超前超过 10 分钟时，跳过该行并记录 `EVENT_SKIPPED`。保留原账本升级时，包内时间必须和已有 epoch 一致，否则永久停并记录 `CUTOVER_MISMATCH`。已有旧版账本使用的 cutoff 是当时首次成功扫描的时刻。

> **跳过后不会补投。** 入箱超过 10 分钟仍缺少 ops 记录，或时间戳超前超过 10 分钟时，会跳过事件并记录 `EVENT_SKIPPED`。同一 epoch 的后续轮询沿用已推进的水位，即使 ops 后来补到也不会再投递。

固定切换时刻到首次成功扫描之间的合格事件会排队通知社群。发生时间为 NULL 时，`createdAt` 是本次采集时间（由 `src/ops/engage/store.mjs` 的 `emit` 写入 `ctx.at`），`receivedAt` 是入箱时间。即使两者都晚于切换时刻，评论仍可能在切换前已经发生、直到切换后才首次采到。这类评论也可能收到通知。缺失实际发生时间的事件约占核查样本的四成，允许按采集和入箱时间判断能保留这些事件。社群按事件 ID 去重、只出草稿。这些通知仅包含元数据，插件无平台外发能力。保留来源库的追加写入特性。更换、还原或重建来源库前，先核对现有水位。

## 日志和重试

在 Cindy 主日志搜 `[maitian-community]`，这些行由 Node worker 写入 stderr，在主日志归为 `ghost node stderr`。页面故障上报包括类别码、阶段、连续失败次数、下一次重试延迟（毫秒）和是否永久停止。永久停止的延迟为 `null`。如果 Node 上报接口失败或超过 5 秒，页面只在自身控制台记录类别和阶段，消费循环继续按原结果处理。

| 类别码 | 处理 |
| --- | --- |
| `MISSING_CAPABILITY`、`RESOLVE_FAILED` | 宿主能力未就绪或归属查询失败，退避重试 |
| `RESOLVE_TIMEOUT` | 归属查询 15 秒未返回，退避重试 |
| `SEND_TIMEOUT` | 发送 30 秒未返回，保留 `unknown`，不释放预留。下一轮检查发件账，若仍为 `unknown` 则永久停止 |
| `LEDGER_TIMEOUT` | `phase=claim/accept/release` 指对应操作 15 秒未返回，退避后重查发件账。收到明确的 `DELIVERY_REJECTED` 后，释放超时会直接永久停止。`accept` 或 `release` 结果不明时不假定该操作已完成，若下一轮仍为 `unknown` 则永久停止。claim 超时也可能已创建 `unknown` 预留，此时尚未发送，下一轮同样永久停止。`phase=report` 指日志调用超时，仅出现在页面控制台 |
| `LEDGER_UNAVAILABLE`、`UNEXPECTED_FAILURE` | 账本接口或其他运行错误，退避重试 |
| `PERMISSION_DENIED`、`TARGET_REQUEST_REJECTED` | 权限被拒绝、撤销或目标请求不可重试，永久停止。`DELIVERY_REJECTED` 明确未入队，尝试释放本地预留后永久停止 |
| `OWNER_MISMATCH`、`ACCEPTANCE_UNVERIFIED` | 目标归属或排队回执核对失败，永久停止 |
| `SEND_FAILED` | `TASK_BUSY` 释放本地预留后按原 `requestKey` 退避重试。宿主按键保存持久回执，避免重复入队。若已有待确认回执，重试会得到 `DELIVERY_UNCERTAIN`，账本保留 `unknown` 并永久停止。发送结果不明时保留 `unknown`，退避后只重查账本并永久停止 |
| `PREVIOUS_DELIVERY_UNKNOWN` | 发件账有未知投递，永久停止，等待人工核对 |
| `EVENT_SKIPPED` | 任一时间超前超过 10 分钟，或入箱超过 10 分钟仍缺来源记录或时间仍超前，跳过该行并继续轮询 |
| `LEDGER_INVALID` | 发件账文件校验、来源别名校验或回执落账校验失败，永久停止 |
| `GENERATION_REUSED` | 旧 generation 在更新后的 epoch 之后被重新启用，永久停止 |
| `CUTOVER_INVALID`、`CUTOVER_MISMATCH` | 包内切换时间无效、在未来或与账本不一致，永久停止 |

用本次启动和对应轮次的进度定位卡点。

| 预期日志 | 缺失时检查 |
| --- | --- |
| `STARTED`，带版本 `0.1.2` | 先确认暂存包已启用且页面进入启动逻辑。这一行在首次归属查询前发到 Node worker。若页面控制台已记录 `STARTED progress` 或 `LEDGER_TIMEOUT report`，检查页面到 Node 的桥或主日志收集 |
| `RESOLVED` | 启动或轮询失败后的首次核对成功时记录。若这一行迟迟未出现，看 `phase=resolve` |
| `CLAIMED`，状态为 `baseline`、`idle`、`selected` | 看 `phase=claim`。连续 `idle` 只记录一次 |
| `SENT` | 仅在 `CLAIMED selected` 后预期出现。看 `phase=send` 和宿主回执核对结果 |
| `ACCEPTED` | `SENT` 后仍未落账，看 `phase=accept`。先确认账本和宿主回执 |

Cindy 0.1.160 的目标桥主要依靠 `error.code`，页面收不到宿主的 `retryable` 字段。发送过程中报告权限拒绝时仍保留预留，因为权限也可能在主机排队后变化。宿主若返回 `DELIVERY_UNCERTAIN`，或者错误码缺失或无法识别，也保留 `unknown`。

`TASK_BUSY` 且预留已释放时，轮询按 5 秒到 5 分钟的间隔用原键重试同一事件，后面的事件在它之后等待。若释放超时但已落账，下一轮仍用原键；若仍是 `unknown`，下一轮永久停止。

`DELIVERY_REJECTED` 会尝试释放本地预留，无论释放成功、失败或超时，本轮都永久停止。释放失败或超时时，日志保留对应的 `phase=release` 类别。重启无法清除宿主已留下的回执，使用同键重发通常会得到 `DELIVERY_UNCERTAIN`，随后停在 `PREVIOUS_DELIVERY_UNKNOWN`。先人工核对宿主状态再决定如何处置。

遇到 `PREVIOUS_DELIVERY_UNKNOWN`，先只读查看独立发件账中的 `unknown` 条目，然后在宿主按同一 `requestKey` 查排队回执，并核对固定伙伴的主对话。若前一条是 `LEDGER_TIMEOUT phase=claim`，此次调用即使已写入预留也未进入发送。确认宿主从未收到该 `requestKey` 后，由维护者获批删除这一条 `unknown` 预留，再重启同一安装包继续扫描。如果此前卡在发送或接收确认阶段，确认已接收时由维护者获批后将对应账目核销为 `accepted`。确认未接收时，由维护者先决定是否补发并记录处理结果，再获批处置该账目。无法确认时保留 `unknown`，避免再次投递。账目处置完成后重启同一安装包，扫描从保存的水位继续。

退避从 5 秒开始，每次翻倍，最长 5 分钟。一轮成功后恢复每 5 秒扫描。Worker 还会记录固定的 `SOURCES_UNAVAILABLE`（来源配置或文件访问失败）、`SQLITE_ERROR`（数据库操作失败）、`INVALID_REQUEST` 或 `INVALID_REPORT`，便于定位对应阶段。日志字段不包含事件内容、平台用户文字、会话 ID、请求键、路径或异常原文。

公开接口文档：[Cindy 插件任务与目标](https://github.com/makecindy/cindy/blob/v0.1.160/apps/desktop/resources/system-skills/cindy-plugin-creator/references/plugin-agent-tasks.md)，[Node worker](https://github.com/makecindy/cindy/blob/v0.1.160/apps/desktop/resources/system-skills/cindy-plugin-creator/references/plugin-node-worker.md)。
