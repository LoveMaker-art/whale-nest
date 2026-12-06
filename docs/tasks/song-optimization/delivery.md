# 唱歌后端优化交付记录

目标、范围和分组见[计划](plan.md)，需求见[唱歌需求](../../requirements/singing.md)。本轮原始需求为权威；工作树未提供本次 active plan/validation，故按原始需求建立记录，不沿用其他归档任务的待办。

首轮代码完成、当时定向回归45/45通过；未部署、未进行真实付费生歌或用户体验验收。未连接测试机41180，未打包、推送或发行。首轮按快车道延后完整慢测试，第二轮已补齐全量报告（见下文）；没有规格阻塞。

实现：由模型沿当前人格理解意图；确定性身份、私聊、手动回合、同回合付费幂等、同实例串行、英文style、词谱/改谱校验保留。draft 的 references 供跨轮显式接续，当前句标签必须与参数一致；无参数和标签时不挂旧素材。主人指定词谱冲突须先说明并给出调词、局部改谱、重新作曲选项。

可靠性：requestId 队列共享于同进程客户端，异步操作逐项执行，save 在同步临界段读取磁盘并合并相对 inspect 快照的字段变化，不以旧整条记录覆盖新状态。投递与导出在同一 requestId 队列内重新读取；ClawChat 投递前先保存未知意图，对账只调用只读查询，不重发音频（第二轮修正了媒体号与业务号分流，见下文）。项目归档以独立 archivedProjects 字段持久化，任务和音频保留，后续版本完成也不展示或自动投递。

验证命令：

- `npm ci`：补齐工作树缺失的锁定依赖，不升级依赖。
- `npm run check`：语法、文档链接、来源许可检查。
- `node scripts/test.mjs test/song-adapter.test.mjs test/song-client.test.mjs test/song-melody-flow.test.mjs test/song-studio.test.mjs test/song-playback.test.mjs test/song-native.test.mjs test/realtime-native.test.mjs`：45项通过，含原生DSH工具与原生模型请求替身；无真实外部模型或付费生成。

隔离回归覆盖：唱吧/好呀直接受理；显式旋律跨轮、冲突拒绝、无隐式挂载；QQ同回合并发send一次且保留回执；poll与标签/投递并发、download与导出/标签并发；tick/status/list（含并发查询与held状态）只读对账后补完成事件及作品入口；删除在途项目后完成保留磁盘且不投递，曲库/作品页不可见。原有来源护栏、未知不重提和乐谱校验回归保持。

红绿证据：确认句调用先失败后通过；延迟poll先丢失标签/回执后通过；项目删除后版本复现先失败后通过。初次完整歌曲集因缺少node_modules导致原生用例启动失败，补齐依赖后通过；一次旧score并行测试使用双读取屏障，与新串行语义不兼容，已改为验证共享缓存仅一次读取。没有连续三次无法修复的验证失败。

基线和原始日志保存在忽略目录 `.whale-nest/song-optimization/`，验证结构化报告在 `.whale-nest/verification/`；源码恢复使用记录的基线提交，不删除任务或音频。远端、真实账号/付费、打包发行均延后，不作为规格缺口。下一步由工作流重新代码复审并核对全量源码报告。

## 第二轮整改：回执契约与调度（FUNC-06）

审查确认首轮存在真实实现缺陷，需求不变：业务操作号占位误传给媒体编号查询；旧 uncertain 回执可能饿死后续任务；单条对账异常可能使整个 list/status 查询失败。首轮45/45不能代表这些路径已通过，也不能代表全部必跑校验完成。

按 TDD 分三条路径逐项红绿：

- 原发送和手动重发在占位落盘后抛错，重启通过 tick/status/list 恢复（六种组合）。严格媒体编号替身拒绝非 `whalenest-media-<64hex>` 的 check；业务号必须进入 checkRequest。红灯为 uncertain 未转 confirmed；修复后只读确认、音频发送不增加、完成和作品入口各一次。
- 旧回执持续 pending:false 或抛 Unknown media receipt，后续 queued/running/ready 各在三次 tick 内下载保存并正常投递（六种组合）。红灯为新歌仍 queued；修复采用候选轮转，不永久跳过 held 的未知投递，旧回执迟到确认仍可补完成和入口。
- 单条回执对账抛错时，list 仍返回其他作品，status 保留 saved/uncertain 原状态（两种组合）。红灯为查询 ok:false；修复在读取回执处隔离异常，将 reconciliationError 保存到原投递记录，后续只读查询仍可确认。

真实媒体编号走 check，业务占位走 checkRequest；仅缺少 checkRequest 的旧注入替身兼容 check。导出占位复用同一编号分流，不修改媒体投递模块。原 requestId 写锁和确定性身份护栏保留，未知不以重发解决。

本轮仓库检查通过；指定六个歌曲测试文件47/47通过（0失败、0跳过），报告 `.whale-nest/verification/selected-0e4e4de30bfd.json`。完整 `npm test` 串行执行完成：671项，667通过、4个既有Linux专用安装场景跳过、0失败，耗时542.617秒；报告 `.whale-nest/verification/core-latest.json`。定向与完整报告源码指纹一致，Node v24.22.2/macOS平台。所有要求的本地校验均有实际成功报告，仍需工作流重新审查；未运行发行打包测试。红绿及完整日志沿用 `.whale-nest/song-optimization/round2-*.log`，基线为71424fe，记录于 round2-baseline.txt。

交付仍限定本地源码和检查点，等待工作流重新审查；没有连接41180、调用真实付费生歌、修改UI/生图/通话入口、打包、推送或发行。不存在规格矛盾，也未触发三次失败止损。

## 第三轮整改：工具引用参数与分析配置隔离

审查发现第二轮源码仍将工具原始 args 展开到受信任 python/signal 之后，并将整个 inspection 传给分析器。第二轮报告只证明当时测试通过，不覆盖这条注入路径，不代表审查批准。

本轮最小修复：sing_song/create 和 companion_songs draft 只选择 melodyId、melodyMode、sourceOperationId、preserveMelody；draft 继续用 operationId 映射 sourceOperationId。python 只取 options.singing.python，signal 只取 exec.signal。songRequestMaterial 保存旋律和保留原版本两处分析只传 `{python:inspection.python,signal:inspection.signal}`。合法旋律上传的 meta 验证入口没有改动。

隔离回归在真实工具 execute、create 及素材解析边界验证：

- 三个入口乘保存旋律/保留版本两条路径，共六种组合，携带无效额外 python、signal、meta；原实现红灯，白名单修复后通过。
- 直接素材解析携带伪造 meta，原实现因其被误作验证元数据而红灯；两处参数隔离后通过。
- 三个入口、两种素材分别用无效可信 Python 配置或已取消的真实执行信号，共十二种组合；额外字段不能绕过失败/取消，失败前不提交新的平台替身请求。随后以可信有效配置和新信号成功读取/提交。

每个测试使用不同的合法Q谱速确保分析缓存未命中；原版本夹具预置磁盘score metadata，避免 score() 的可选分析提前预热缓存。无效可信配置和取消信号确实阻止分析，也构成缓存未命中的运行证据。最初夹具使用尾部注释、非空T头不符合固定解析器格式，已改为合法谱速变化，并在基线重新确认红灯后固定当前测试，未修改解析器。

本轮仓库检查及指定六文件50/50通过；完整 npm test共674项，670通过、4个既有Linux专用安装场景跳过、0失败，耗时542.029秒。本轮全部必跑校验已实际执行；定向与完整报告均为新源码生成、指纹一致，Node v24.22.2/macOS，未复用旧报告。报告快照为 `.whale-nest/song-optimization/round3-selected-report.json` 和 `round3-core-report.json`，源码报告原入口仍为 verification 下的 selected-0e4e4de30bfd.json 与 core-latest.json。没有运行发行打包测试，等待工作流重新审查。原始证据保存于 `.whale-nest/song-optimization/round3-*.log`，回退基线4dd420d记于 round3-baseline.txt。仍只交付本地源码和检查点，不连接41180，不进行真实付费生歌、打包、推送或发行；无规格矛盾。

## 44982 测试机无付费实机验收（2026-12-06）

用户提供测试机最新 SSH 端口 `44982`（原源实例 `whale-nest-owner`，`cas-370049818e3ce92cc8e072b6f614ca81`）。只读核验确认当前已激活的源码候选 `/home/node/.local/share/whale-nest/candidates/call-phase1-20261206T030827Z-ea64354b95ea`（manifest SHA-256 `ea64354b95ea629cbf3af0a1390f245b07e591359fa1e9ef4d71899a91aa0e71`）已逐字节包含本地 `main@4f2f78b` 的全部 8 份 `src/song-*.mjs` 及 `src/companion.mjs` 改动，无需重复切换或覆盖 `e75c53b`。

- **Linux 同构歌曲回归**：在活动候选目录（Node v24.22.2 / Python 3.11.2）执行 6 个歌曲核心测试文件（`song-adapter`、`song-client`、`song-melody-flow`、`song-studio`、`song-playback`、`song-native`），**50/50 通过**（0 失败、0 跳过，耗时 26.33 秒）。
- **无付费真实模型自测**：通过独立运维自测会话（`whalenest-selftest-44982-20261206-song-opt`）和实际配置模型 `clawling/deepseek-v4.1-flash` 执行 3 轮对话，均取得官方原通道确认回执，全程 `sing_song` 调用为 0、新增歌曲付费请求为 0：
  1. `运维自测，写歌` → 未触发硬短路，以鲸鱼娘人格自然追问主题（`msg-01M94NPM36MYBQ3GCTJS4W2EG1`，`tools: []`）；
  2. `运维自测，先帮我只写四句关于夏天海风的歌词，千万先别唱也别生成歌曲` → 仅返回歌词，未误调 `sing_song`（`msg-01M94NPSPQ5WNHE84X7BJNN848`，`tools: []`）；
  3. `运维自测，帮我查一下我们现在曲库里有哪些歌曲` → 真实调用 `companion_songs {"action":"list"}` 并自然汇报空曲库（`msg-01M94NQ0C5NQZ51WKG9S8ZVGDC`）。
- **恢复与新鲜健康**：自测结束自动恢复原服务，新鲜检查确认 Core 在线空闲、`runtimeReady=true`、唯一 SDK、通话（8897）与歌曲（8898）Liveware HTTP 200、安装登记仍 `1.2.3/113`、`song-requests` 为 0、OOM/OOM kill 为 0。

白名单证据保存于 `.whale-nest/verification/song-optimization-44982-20261206/`（`selected-0e4e4de30bfd.json`、`ops-dialogue-result.json`、`final-health.json`）。真实付费生成新歌、手机端听感与客户端入站体验、以及打包和公开发行均保留为未执行边界。
