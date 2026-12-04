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
