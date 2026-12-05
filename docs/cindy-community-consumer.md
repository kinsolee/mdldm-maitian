# Cindy 社群消费者（默认关闭）

独立入口是 `integrations/cindy/community/ghost.json`。默认包的后台逻辑立即结束，不读取数据库、不调用宿主。离线验收运行 `node --test test/cindy-community.test.mjs`。测试只使用临时 SQLite 和模拟目标，不能作为真实接收证明。

## 上线准备

1. 在运行 Cindy Desktop 的电脑核对版本、插件权限、伙伴 `bot_1796470231848_1jq943` 及其主对话的真实 session ID。版本依据为 0.1.160 的作者手册「插件任务 §4.11」及「Node 工作进程 §4.12」。插件通过 `cindy.targets.resolve({session})` 核对伙伴主对话，`targets.send` 指向固定的 bot，宿主在提交时再次解析。仅接受返回同一 taskId 的 queue 回执。权限包括 agent.tasks、agent.targets 和随包 Node worker（须支持 node:sqlite）。本次没有安装、申请权限、切换归属或投递。
2. 在本机私有目录 `~/.config/maitian-community/`（0700）创建 `sources.json`，仅配置两个绝对文件路径。示例为 `{"inbox":"/path/to/cindy/inbox.db","ops":"/path/to/maitian/ops.db"}`。指向同一部署的 Cindy inbox 和麦田事件库，保持来源文件与目录稳定。worker 以只读方式分别打开两个库，只 SELECT events 的 ID、类型、平台、来源和时间；不加载任何 .env。独立 SQLite 文件 `outbox.sqlite` 存在这个私有目录中，包含 epochs 水位与 outbox 发件账。保留目录和账本，勿以较早备份覆盖运行状态。
3. 获准上线后，在独立目录执行 `node scripts/stage-community-consumer.mjs 新的空路径 已核对的主对话ID`。用 Cindy Forge 对该目录打包、安装并启用此插件。这个命令只准备源文件，不连接宿主。每次切换都重新生成一份，离线归档旧包，不重新启用旧包。正常重启沿用当前安装包。首次轮询从同一只读快照取得现有 inbox 最大 rowid 与全部事件 ID，并在独立账本的一次事务中保存水位、切换时间及存量 ID 的 SHA-256。后续每轮按哈希排除历次切换时的存量，即使源库重建后行号和时间发生变化也不重放；服务中断重启沿用原水位。启用前完成的所有入箱均排除，迟到的补漏来源全部跳过。推送事件须同时满足发生、建事件、入箱三个时间严格晚于切换且均不在未来，缺失时间的行跳过。收件箱应保持追加写入；更换、还原或重建来源库后须重新切换。
4. 插件每五秒扫描最多一百条元数据，每轮最多提交一件。通过后仅报告给伙伴做内部记录。未安装平台写入工具或授权是部署侧对后续伙伴行为的约束，插件自身没有平台连接或写入接口。若需禁止伙伴后续自主外发，先核对该伙伴现有权限、自动化与授权边界，再启用。
5. 只读查看 `sqlite3 -readonly ~/.config/maitian-community/outbox.sqlite 'SELECT status,count(*) FROM outbox GROUP BY status'`。accepted 表示 Cindy 接受该输入，不能据此声称伙伴已处理。unknown 表示宿主可能已接收，或进程在实际发送前已中断。它会阻止任何后续自动发送。保留该记录，人工在 Cindy 核对原目标和原请求后再单独处置。来源断开、任务归属失效或收据不符时后台停止轮询并记录固定错误。排查后重启同一插件，未知状态仍会阻止发送。
6. 回滚时仅在 Cindy 停用此插件。停用不会撤销已经交给宿主的输入；保留该目录、水位、账本及已有接收端、定时任务、launchd 设置。重新启用按第 3 步生成新切换标识。此变更未部署，也未对真实宿主验证回执。

公开接口文档：[Cindy 插件任务与目标](https://github.com/makecindy/cindy/blob/v0.1.160/apps/desktop/resources/system-skills/cindy-plugin-creator/references/plugin-agent-tasks.md)，[Node worker](https://github.com/makecindy/cindy/blob/v0.1.160/apps/desktop/resources/system-skills/cindy-plugin-creator/references/plugin-node-worker.md)。
