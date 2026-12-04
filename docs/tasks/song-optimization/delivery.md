# 唱歌后端优化交付记录

目标、范围和分组见[计划](plan.md)，需求见[唱歌需求](../../requirements/singing.md)。本轮原始需求为权威；工作树未提供本次 active plan/validation，故按原始需求建立记录，不沿用其他归档任务的待办。

代码完成，本地回归通过；未部署、未进行真实付费生歌或用户体验验收。未连接测试机41180，未打包、推送或发行。完整慢测试按本轮快车道留给合并后代码层终验；没有规格阻塞。

实现：由模型沿当前人格理解意图；确定性身份、私聊、手动回合、同回合付费幂等、同实例串行、英文style、词谱/改谱校验保留。draft 的 references 供跨轮显式接续，当前句标签必须与参数一致；无参数和标签时不挂旧素材。主人指定词谱冲突须先说明并给出调词、局部改谱、重新作曲选项。

可靠性：requestId 队列共享于同进程客户端，异步操作逐项执行，save 在同步临界段读取磁盘并合并相对 inspect 快照的字段变化，不以旧整条记录覆盖新状态。投递与导出在同一 requestId 队列内重新读取；ClawChat 投递前先保存未知意图，对账只调用 check，不重发音频。项目归档以独立 archivedProjects 字段持久化，任务和音频保留，后续版本完成也不展示或自动投递。

验证命令：

- `npm ci`：补齐工作树缺失的锁定依赖，不升级依赖。
- `npm run check`：语法、文档链接、来源许可检查。
- `node scripts/test.mjs test/song-adapter.test.mjs test/song-client.test.mjs test/song-melody-flow.test.mjs test/song-studio.test.mjs test/song-playback.test.mjs test/song-native.test.mjs test/realtime-native.test.mjs`：45项通过，含原生DSH工具与原生模型请求替身；无真实外部模型或付费生成。

隔离回归覆盖：唱吧/好呀直接受理；显式旋律跨轮、冲突拒绝、无隐式挂载；QQ同回合并发send一次且保留回执；poll与标签/投递并发、download与导出/标签并发；tick/status/list（含并发查询与held状态）只读对账后补完成事件及作品入口；删除在途项目后完成保留磁盘且不投递，曲库/作品页不可见。原有来源护栏、未知不重提和乐谱校验回归保持。

红绿证据：确认句调用先失败后通过；延迟poll先丢失标签/回执后通过；项目删除后版本复现先失败后通过。初次完整歌曲集因缺少node_modules导致原生用例启动失败，补齐依赖后通过；一次旧score并行测试使用双读取屏障，与新串行语义不兼容，已改为验证共享缓存仅一次读取。没有连续三次无法修复的验证失败。

基线和原始日志保存在忽略目录 `.whale-nest/song-optimization/`，验证结构化报告在 `.whale-nest/verification/`；源码恢复使用记录的基线提交，不删除任务或音频。远端、真实账号/付费、打包发行均延后，不作为规格缺口。下一步由工作流执行代码复审与全量源码终验。
