# Cindy 社群消费者（默认关闭）

插件入口是 `integrations/cindy/community/ghost.json`。源码包默认关闭消费。离线验收可运行 `node --test test/cindy-community.test.mjs`，使用临时 SQLite 和模拟宿主。真实自动化的运行记录用于上线验收。

## 上线准备

1. 在运行 Cindy Desktop 的电脑核对宿主版本。插件要求 Cindy 0.1.160 或更新版本、支持 `node:sqlite` 的随包 Node worker，以及发布 `maitian.interaction` 的插件事件权限。
2. 在本机私有目录 `~/.config/maitian-community/`（0700）使用 `sources.json` 配置两个绝对文件路径，例如 `{"inbox":"/path/to/cindy/inbox.db","ops":"/path/to/maitian/ops.db"}`。两者指向同一部署的 Cindy inbox 和麦田事件库。worker 以只读方式打开两库，仅读取事件 ID、麦田查阅 ID、类型、平台、来源和时间。独立账本 `outbox.sqlite` 存在这个目录中，记录切换水位和发件状态。保留目录和账本，避免用较早备份覆盖运行状态。
3. 在仓库根目录执行 `node scripts/stage-community-consumer.mjs NEW_DIRECTORY CUTOVER_ISO8601`。第一个参数是尚不存在的输出目录，第二个参数是实际切换时间，须为带时区的 ISO 8601 字符串且不得晚于当前时间，例如 `2026-12-06T14:00:00+08:00`。脚本生成启用标识，只替换暂存副本中 `activation` 和 `cutover` 两行。用 Cindy Forge 打包暂存目录。合并后重装需要另行批准，权限变化会在 Cindy 中弹出确认。
4. 获准后，在 Cindy 新建一条自动化，绑定已有社群主任务。触发方式只选「事件」，唯一来源选「麦田社群消费者」，事件选「麦田新互动」`maitian.interaction`。所有筛选条件留空。新建自动化需要另行批准。社群任务用完整麦田事件 ID 去重，做内部记录或生成回复草稿，外发仍需用户批准。
5. 上线后，先在主日志看到 `STARTED`，再从自动化运行记录核对一条实际互动的完整麦田事件 ID。可用 `sqlite3 -readonly ~/.config/maitian-community/outbox.sqlite 'SELECT status,count(*) FROM outbox GROUP BY status'` 核对账本状态。正常重启沿用当前安装包和账本。

## 投递流程

插件先将 `STARTED` 写入 Node 进度日志，再向 Cindy 报告 `listening` 并读取当前订阅。确认列表为空时，按退避间隔只检查并重试账本里已有的 `unknown` 预留。新事件留在收件箱，水位和游标停在原处。Cindy 推送恢复订阅后，插件取消已安排的退避计时器，在 5 秒内重新安排取件，补投无订阅期间积压的所有合格事件。旧宿主缺少订阅读取接口时，插件继续取件，以发布回执为准。

每轮最多扫描一百条元数据并发布一件。插件用完整麦田事件 ID 发布 `maitian.interaction`。事件时间采用毫秒时间戳，实际发生时间缺失时用入箱时间。事件主题仅包含平台和「新评论」或「新私信」。事件 `data` 字段如下。

| 字段 | 内容 |
| --- | --- |
| `eventId` | 完整麦田事件 ID |
| `eventType`、`platform` | 互动类型和平台 |
| `occurredAt`、`receivedAt` | ISO 格式的发生和入箱时间。发生时间缺失时为空字符串 |
| `subjectId` | 从收件箱读取。评论任务可传给只读麦田 MCP 的 `get_comment_thread({commentId: subjectId})` |
| `conversationId` | 从收件箱读取。私信任务可传给只读麦田 MCP 的 `get_conversation({conversationId})` |

两个查阅 ID 都随事件发送。缺失或超过 200 个 UTF-16 代码单元的值使用空字符串。超长时记录 `LOOKUP_ID_TOO_LONG`，避免用截断的 ID 查错对象。社群任务可用只读 MCP 查全文。正文、用户名、Cindy 任务会话 ID 和文件路径留在来源系统中。

- 只有宿主返回 `ok:true` 且 `accepted >= 1` 时，插件才自动将预留核销为 `accepted`。这表示至少有一条自动化已入队。社群的实际处理情况以自动化运行记录为准。
- 宿主返回 `duplicate:true` 且当前回执没有确认入队时，记为终态 `duplicate_unconfirmed`，记录 `DUPLICATE_UNCONFIRMED` 后继续取件。自动化忽略事件时也可能生成收据，重复回执本身无法证明入队。
- 宿主返回 `ok:true`、`accepted:0` 和 `duplicate:false` 时，将事件记为终态 `not_accepted`，记录 `NOT_ACCEPTED` 后继续取件。自动化暂停、熔断、达到运行次数上限或筛选排除时都可能返回零入队。这两种终态均不自动重发。同一预留并发落账时，账本优先保留证据更强的结果，顺序为 `accepted`、`duplicate_unconfirmed`、`not_accepted`。
- 完整事件 ID 超过 256 个 UTF-16 代码单元时，将事件记为终态 `unpublishable`，在账本保留完整 ID，日志仅记 `EVENT_ID_TOO_LONG`，继续取件。该上限来自 Cindy 0.1.160 宿主的 `parseRoutineEvent` 校验，按 JavaScript 字符串的 `.length` 计数，公开手册未注明。
- 发布失败、抛错或超时时，保留 `unknown` 预留，下一轮用同一事件 ID 重发。预留超过 20 小时则停止自动消费，等待人工核对。升级旧账本时，缺少可信创建时间的未知预留也交由人工核对。

Cindy 的去重依赖宿主收据。Cindy 0.1.160 宿主的 `pruneReceipts` 实现为每条自动化最多保留最近 2,000 条收据。公开手册说明的 24 小时是单条收据保留时间的上限。单独使用本插件作为事件来源可避免其他来源挤占收据。若原收据已被清理，重发可能让社群收到同一条事件两次，社群须按完整麦田事件 ID 去重。

## 麦田侧回执（ack_event）

插件只记录 Cindy 的入队结果。入队回执表示自动化收到触发事件。麦田的业务回执 `ack_event` 由处理结果决定，只有实际处理方知道该回执是 `replied`、`skipped`、`pending_human` 还是 `ignored`。本插件在发布成功时也只核销本地发件账，始终不调用 `ack_event`。社群沿用只读 MCP 权限，业务回执安排另议。

## 固定切换时刻

首次成功扫描时，将包内的切换时刻和入箱水位写入发件账。入箱时间在切换时刻及以前、或入箱时间无效的存量事件，其 ID 哈希写入排除表。水位保留所有切换后才入箱的事件，即使它们与切换前的条目交错。后续仅处理推送的 `comment.created` 和 `dm.received`。创建和入箱时间须严格晚于切换且不晚于扫描时间。若事件发生时间有值，也须符合这个区间。来源事件未写入，或有效时间超前不超过 10 分钟时，当前行保留在水位之后，下一轮重查。入箱超过 10 分钟仍未满足条件，或任一时间戳超前超过 10 分钟时，跳过该行并记录 `EVENT_SKIPPED`。保留原账本升级时，包内时间必须和已有 epoch 一致，否则永久停并记录 `CUTOVER_MISMATCH`。已有旧版账本使用的 cutoff 是当时首次成功扫描的时刻。

> **跳过后不会补投。** 入箱超过 10 分钟仍缺少 ops 记录，或时间戳超前超过 10 分钟时，会跳过事件并记录 `EVENT_SKIPPED`。同一 epoch 的后续轮询沿用已推进的水位，即使 ops 后来补到也不会再投递。

固定切换时刻到首次成功扫描之间的合格事件会排队通知社群。发生时间为 NULL 时，`createdAt` 是本次采集时间（由 `src/ops/engage/store.mjs` 的 `emit` 写入 `ctx.at`），`receivedAt` 是入箱时间。即使两者都晚于切换时刻，评论仍可能在切换前已经发生、直到切换后才首次采到。这类评论也可能收到通知。缺失实际发生时间的事件约占核查样本的四成，允许按采集和入箱时间判断能保留这些事件。社群按事件 ID 去重、只出草稿。这些通知仅包含元数据，插件无平台外发能力。保留来源库的追加写入特性。更换、还原或重建来源库前，先核对现有水位。

## 日志和重试

在 Cindy 主日志搜索 `[maitian-community]`，Node worker 写入 stderr 的行归为 `ghost node stderr`。故障报告包含类别码、阶段、连续失败次数、下次重试延迟（毫秒）和是否永久停止。永久停止的延迟为 `null`，插件向宿主报告 `error`。恢复运行时，插件重新报告 `listening`。日志请求超过 5 秒或无法写入时，页面控制台记录类别和阶段，主循环按原结果继续。

表中标为「进度」的类别经 `progress` 输出，仅记录类别码。它们没有 `attempt` 或 `phase` 字段。

| 类别码 | 处理 |
| --- | --- |
| `MISSING_CAPABILITY` | 宿主能力未就绪，退避重试 |
| `NO_SUBSCRIPTION` | 进度。首次确认没有订阅时记录进度。此时只重试已有未知预留。订阅恢复后，按原游标补投积压的合格事件 |
| `PUBLISH_FAILED`、`PUBLISH_TIMEOUT` | 发布未取得有效回执或 30 秒超时，保留预留，退避后用同一事件 ID 重试 |
| `NOT_ACCEPTED` | 进度。宿主本次收下零条且未标记重复，记为终态 `not_accepted`，继续取件 |
| `DUPLICATE_UNCONFIRMED` | 进度。宿主标记重复但本次未确认入队，记为终态 `duplicate_unconfirmed`，继续取件 |
| `EVENT_ID_TOO_LONG` | 进度。事件 ID 超过宿主长度上限，记为终态 `unpublishable`，继续取件 |
| `LEDGER_TIMEOUT` | `phase=claim/pending/accept/finish` 表示相应账本操作 15 秒未返回，退避后以账本状态为准。`phase=report` 的日志调用超时只出现在页面控制台 |
| `LEDGER_UNAVAILABLE`、`UNEXPECTED_FAILURE` | 账本接口或其他运行错误，退避重试 |
| `PREVIOUS_DELIVERY_STALE` | 未知预留超过 20 小时，或缺少可信创建时间，永久停止并等待人工核对 |
| `EVENT_SKIPPED` | 任一时间超前超过 10 分钟，或入箱超过 10 分钟且仍缺来源记录或时间仍超前，跳过该行并继续轮询 |
| `LEDGER_INVALID` | 发件账文件校验、来源别名校验或回执落账校验失败，永久停止 |
| `GENERATION_REUSED` | 旧启用标识在更新的 epoch 之后被重新启用，永久停止 |
| `CUTOVER_INVALID`、`CUTOVER_MISMATCH` | 包内切换时间无效、在未来或与账本不一致，永久停止 |

| 预期进度 | 定位方式 |
| --- | --- |
| `STARTED`，版本 `0.2.0` | 任一插件事件请求之前写入。若只在页面控制台看见 `STARTED progress` 或 `LEDGER_TIMEOUT report`，检查页面到 Node 的桥和主日志收集 |
| `CLAIMED`，状态为 `baseline`、`idle` 或 `selected` | 核对 `phase=claim`。连续的 `idle` 只记录一次 |
| `LOOKUP_ID_TOO_LONG` | 查阅 ID 超长。该字段置空，其余元数据照常发布 |
| `PUBLISHED` | 发布回执确认入队后出现，失败时查看 `phase=publish` |
| `OUTCOME_UPGRADED` | 同一预留收到更强的证据，已更新原有终态 |
| `ACCEPTED` | 发件账已成功核销。若仅见 `PUBLISHED`，查 `phase=accept` 和发件账 |

退避从 5 秒开始，每次翻倍，最长 5 分钟。恢复正常后每 5 秒扫描一次。Cindy 对单插件的发布限额是每 60 秒 60 次，状态和订阅读取共用另一个同等额度。Worker 还记录固定类别 `SOURCES_UNAVAILABLE`、`SQLITE_ERROR`、`INVALID_REQUEST` 和 `INVALID_REPORT`。故障和进度日志仅含固定类别与状态等诊断信息。

## 暂停、回滚与人工处置

- 暂停自动化可以停止新的任务触发。停用插件可以停止新的事件发布。已经交给 Cindy 的输入仍需在自动化队列和运行记录中核对。保留切换水位、发件账和切换时刻，恢复运行时继续沿用同一账本。
- 持续出现 `NOT_ACCEPTED` 时，核对自动化是否启用、是否遇到熔断或运行次数上限，以及是否只选择该插件的 `maitian.interaction` 并清空所有筛选条件。订阅恢复后，从原游标继续投递积压事件。账本里已有的 `not_accepted` 保持终态。

- 连续出现 `PUBLISH_FAILED` 时，先核对宿主是否接受插件清单声明的 `maitian.interaction`，并确认宿主版本达到清单中的 `minCindyVersion`。

### 核对并处置单条预留

1. 遇到 `PREVIOUS_DELIVERY_STALE` 或其他未知投递需要人工核销时，在插件所在电脑用只读命令找出 `requestKey`、完整 `eventId` 和预留创建时间。旧预留没有可信创建时间时，时间列为空。

   ```sh
   ledger="$HOME/.config/maitian-community/outbox.sqlite"
   sqlite3 -readonly -header -column "$ledger" "
     SELECT requestKey, eventId, status, createdAtMs,
            datetime(createdAtMs / 1000.0, 'unixepoch') AS createdAtUtc
     FROM outbox
     WHERE status IN ('unknown', 'duplicate_unconfirmed', 'not_accepted')
     ORDER BY status <> 'unknown', createdAtMs, requestKey;
   "
   ```

2. 用完整 `eventId` 在 Cindy 自动化的队列、运行记录和社群主任务中核对。旧版插件留下的预留还要对照旧投递渠道。无订阅期间重发未知预留时，暂停的自动化可能返回零入队，即使第一次发布已入队，账本也可能记为 `not_accepted`。若宿主仅确认重复，账本会记为 `duplicate_unconfirmed`。这次落账只更新本地记录，是否已收到以社群运行记录为准。证据不足时保留记录。
3. 需要人工写账时，先取得维护者批准，再停用插件，等工作进程退出。用上面的只读查询重新核对目标行，随后备份发件账。备份成功后才执行下方两种写操作之一。数据库内的事件 ID 和备份路径仅供本机维护。

   ```sh
   (
     cd "$HOME/.config/maitian-community" &&
     umask 077 &&
     backup=$(mktemp outbox.sqlite.bak.XXXXXXXX) &&
     sqlite3 -readonly -bail outbox.sqlite ".backup '$backup'" &&
     printf '%s\n' "$PWD/$backup"
   )
   ```

4. **确认未入队，获批重发仍为 `unknown` 的记录。** 从查询结果复制该条 64 位小写十六进制 `requestKey`，按提示输入。删除这一条预留后，同一个安装包会从保存的游标重新扫描，并按原规则领取仍合格且仍在收件箱内的事件。宿主仍可能保留原收据，重新发布也可能只得到 `duplicate_unconfirmed`。已是终态的事件须另行安排人工补处理。游标越过后，删除账本行也无法重发。

   ```sh
   printf '%s' 'requestKey: '
   IFS= read -r request_key &&
   printf '%s\n' "$request_key" | grep -Eq '^[0-9a-f]{64}$' &&
   sqlite3 -bail "$ledger" "
     DELETE FROM outbox WHERE requestKey = '$request_key' AND status = 'unknown';
     SELECT changes();
   "
   ```

5. **确认已入队，获批核销为 `accepted`。** 输入同一条记录的 `requestKey`。此命令也适用于已核对的 `duplicate_unconfirmed` 或 `not_accepted`。

   ```sh
   printf '%s' 'requestKey: '
   IFS= read -r request_key &&
   printf '%s\n' "$request_key" | grep -Eq '^[0-9a-f]{64}$' &&
   sqlite3 -bail "$ledger" "
     UPDATE outbox SET status = 'accepted'
     WHERE requestKey = '$request_key'
       AND status IN ('unknown', 'duplicate_unconfirmed', 'not_accepted');
     SELECT changes();
   "
   ```

每次写操作应输出 `1`。若输出 `0` 或命令报错，保持插件停用，重新核对所选记录和当前状态。操作成功后重新启用同一安装包，核对 `STARTED`、后续消费日志和社群运行记录。
