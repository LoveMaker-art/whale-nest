# 陪伴体验修复连续记录

对应[规格](../../specs/active/companion-experience-fixes/prd.md)、[实施计划](../../specs/active/companion-experience-fixes/plan.md)和[验收合同](../../specs/active/companion-experience-fixes/validation.md)。本记录沿六阶段接续；Stage 1–2 保留原检查点，本次仅实施 Stage 3 / R3。

## Stage 1：通话正文投影（2026-12-03）

基线为本地规划提交 `9c6528c5213ed036429966470b665df099338a88`，包含全部未发布前序；功能分支 `t3/companion-stage-one-fixes`，初始工作区干净。沿用现有产品与架构文档，未创建缺失的 CONTEXT 或规格地基，未读取历史规格归档。恢复方式为在本功能分支撤回阶段检查点；没有运行配置、用户数据或部署需要回退。

### 实现与红绿证据

- 真实通话桥／Python 网关的首个失败探针证明：Issue #1 的完整内部标签原样进入字幕。复用原有表情帧过滤器后，同一探针的字幕、实际 TTS 输入、生成正文及播放记录一致且无标签。
- 逐字符累计快照探针捕获空格丢失和相近代码标签被误吞；改为精确识别自有标记、保留正文空白并在完成时收尾。工具前后探针捕获普通 `<` 被推迟到下一消息之后；消息／工具边界现在按顺序收尾。
- 过滤状态在原回合内按原消息隔离，独立于表情开关或抽取结果；不改官方 Core、私库、SDK 或协议，不增加模型调用。原有 2,000 字通话上限保持，标签体缓冲最多 80 字，分隔符仅保留待辨识前缀，决策最多保留两个以识别重复结果。取消后不释放待辨识内容。
- 网关回归覆盖逐字符快照、未闭合／10 万字标签体、仅标签无语音、首句提前播放、工具边界、正常比较符与无关代码。桥事件回归覆盖所有两块拆分位置、重复快照、历史输出排除、delta/done 一致、游标重连及同请求去重。
- 原生 DSH 回归用跨两个真实文本块的拆分标签，覆盖表情开启、关闭、未抽中及无普通表情回合；保留原共享线程、工具取消、冷启动、换会话和语音配置回归。已有网关场景同时覆盖 SSE、HTTPS 降级、未知上传回执复用及播放打断，新增断言检查字幕／TTS／播放前缀无内部内容。

原始记录集中于忽略目录 `.whale-nest/verification/companion-experience-fixes/`，环境事实见 `environment.json`。三个先红后绿的探针分别为 `stage1-{red,green}-full.log`、`stage1-{red,green}-split.log`、`stage1-{red,green}-tools.log`。首次完整标签探针用串行 Node 测试入口；后续定向探针显式设 V8 堆 384 MiB，组回归沿仓库脚本限制执行。

首次 V1：38/39 通过。新增三轮原生场景占用了官方固定历史窗口，原断言读不到最早文字；已把新增场景移至原历史恢复验收之后，保留全部原断言，未改产品历史逻辑。随后原生单文件回归 1/1 通过，见 `stage1-native-final.log`。此项是测试场景安排修正，没有连续三次修复失败。

### 验收状态

环境：macOS arm64、Node v24.22.2、Python 3.15.2（含 SQLite）；`npm ci --ignore-scripts` 按锁文件安装依赖，依赖文件未变。所有测试单机串行；模型、ASR、TTS 为本地夹具，DSH、存储、通话桥、网关、断句及播放确认走真实实现。没有平台付费或账号调用。

本阶段没有 `typecheck` 脚本，使用变更 JS 的 `node --check` 补充语法校验。功能回归以验收合同 V1 及全部源码集合为准，不用语法检查替代功能测试。

最终 V1 命令 `node scripts/test.mjs test/stickers.test.mjs test/realtime-call.test.mjs test/realtime-native.test.mjs test/voice-chat-native.test.mjs test/shared-call.test.mjs test/runtime-serial.test.mjs`：6 个文件、39/39 通过，无跳过，见 `stage1-v1-final.log` 与 `stage1-v1-report.json`。源码指纹为 `44c914e382fc5b8533a1814ebf686ef0d0d5201ee155e61e90690058cf6ba267`。

全量 `npm test -- --reuse`：119 个源码文件、618 项中 614 通过、4 跳过、0 失败，约 529.6 秒，资源停止为 false，指纹与最终 V1 相同。没有匹配的全量成功报告，因此实际执行集合，没有复用旧成功；未选择发行／distribution 集合。4 个跳过均为 `native-install-recovery.test.mjs` 原有 Linux 专用场景，不计作 Linux 验收通过。原始输出及报告为 `stage1-source-full.log`、`stage1-source-report.json`。

`node --check` 对 5 个变更 JS 文件通过；`npm run check`、`npm run check:vendor`、`git diff --check` 通过。三件套独立链接检查：44 个本地链接／锚点有效，见 `stage1-spec-links.log`。最终文档与提交范围复核见 `stage1-checks.log`。

交付层级：Stage 1 代码完成、本地回归通过；未部署、未做远端／用户体验验收。检查点仅提交本功能分支（关联 R1 / Issue #1），无推送或合并。

Stage 2–6、真实浏览器布局、Linux 源码部署、指定测试机、真实模型／TTS、手机听感及用户体验仍待各阶段执行。本次未推送、合并、重启服务、打包、公开发行或操作 Issue #1；未用旧端口或旧报告冒称实机通过。

## Stage 2：长字幕独立滚动（2026-12-03）

接续 Stage 1 检查点 `ff8b1e177f60b0abbd51b66dc88f7bc601a7801f`，在原功能分支 `t3/companion-stage-one-fixes` 完成 R2。初始工作区干净，规划提交 `9c6528c5213ed036429966470b665df099338a88` 及完整未发布前序均为祖先；没有从旧远端重建基线。Stage 1 源码保持，没有实施 Stage 3–6。恢复路径为撤回本阶段功能分支检查点；没有运行配置、用户数据或部署需要回退。

### 实现与红绿证据

- 使用真实产品 HTML/CSS/JS，通过浏览器麦克风输入和原 WebSocket 事件进入真实字幕、历史与控制流程，只替代外部网关、profile 和麦克风，不调用页面私有函数或复制简化样式。首个320×568探针在原页面失败：长字幕 `clientHeight=scrollHeight=21`，没有纵向滚动；头像及按钮横坐标被长文本挤到约4,900px。原始红／绿结果为 `stage2-{red,green}-layout.log`。
- 网格列改为可收缩列，底部始终预留三行高度；字幕按原文换行、长串可折行，区域内纵向滚动。只有字幕文本更新时跟随末尾，手动向上阅读不会被80ms界面刷新拉回；字幕更新后继续跟随。
- 第二个多行探针先红后绿：原页面只剩“最后一行主人。”；现在非正在播放的正文保留全部已显示句子及换行，正在播放句子的原同步选择继续保留。没有截短模型回复或新增全文状态，既有“查看字幕”及历史面板保留完整正文。证据为 `stage2-{red,green}-multiline.log`。探针初次等待尾部跨越换行而超时，缩窄等待条件后以明确正文断言捕获失败，再进行产品修复。
- 产品改动仅为 `page.css` 与 `page.js`，两者均已在 `vendor/platform-liveware/SOURCE.json` 的 `clawnest_voice.adapted` 中登记；固定来源、版本与许可没有变。锁定 Playwright 1.65.2 为开发依赖，配套 Chromium Headless Shell 159.0.8154.6（revision 1255）；浏览器准备方法已补入 DEVELOPMENT。

### 验收状态

环境为 macOS arm64、Node v24.22.2、Python 3.15.2（含SQLite），详见忽略目录 `.whale-nest/verification/companion-experience-fixes/environment-stage2.json`。浏览器与其他源码测试单机串行，沿原入口的并发1和V8堆384MiB；没有发行／distribution测试。本仓库没有typecheck脚本，变更JS使用`node --check`补充语法检查。

V2命令 `node scripts/test.mjs test/realtime-layout.test.mjs`：6/6通过，无跳过，约6.0秒。四种视口320×568、390×844、844×390和1280×800分别覆盖空、1行、3行、长中文、多行、无空格长串及URL；可见区最多3行、头像及静音／挂断矩形各边误差≤1 CSS px、无横向溢出，字幕与按钮不重叠。真实滚轮可读旧字幕，更新跟随末尾，全文历史可滚动，开关保留文字，真实点击静音／解除静音和挂断执行原动作；另测旋转后的响应布局及多句换行保留。首次矩阵布局和滚动断言均通过，但最终挂断断言硬编码中文、与默认英语locale不符；已固定中文locale并按原控件状态及实际`end_session`验证，最终全绿，没有修改挂断逻辑。初次输出保留在 `stage2-v2-initial.log`，最终为 `stage2-v2.log` 和 `stage2-v2-report.json`。

Stage 1对应V1原命令串行回归：6文件、39/39通过，无跳过，约35.1秒；原共享会话、内部标签过滤、流式TTS／播放回执、取消及普通表情行为保持。证据为 `stage2-v1.log` 和 `stage2-v1-report.json`。V1与V2源码指纹相同：`b174b2e201919719c4045fb65154732e64adf58b6c87678a39a0317cfeb2280c`。

全部源码 `npm test -- --reuse`：120个源码文件、624项中620通过、4跳过、0失败，约533.6秒，资源停止为false，源码指纹与V1／V2一致。新指纹没有匹配的全量成功报告，本次实际执行完整集合，没有复用旧成功；未选择发行／distribution集合。4个跳过仍为原有Linux专用安装恢复场景，不计作Linux通过。证据为 `stage2-source-full.log`、`stage2-source-report.json` 和 `stage2-verification-summary.json`。

变更JS的`node --check`、`npm run check`、`npm run check:vendor`及`git diff --check`通过，见 `stage2-checks.log`。独立三件套检查46个本地链接／锚点有效，页面适配登记核对通过，见 `stage2-spec-links.log`。Stage 2三项及R1／R2复现准备已勾选；后续阶段、远端条件和未执行收尾继续未勾选。

交付层级：R2代码完成、本地必要回归通过，在功能分支提交阶段检查点；未部署、未做手机实际体验或远端验收。Stage 3–6、Linux、真实模型／TTS与用户体验待后续阶段；本次未推送、合并、重启服务、打包、公开发行或更改Issue #1状态，没有扩大账号或付费调用范围。未发现规格缺口，也没有连续三次修复失败。

## Stage 3：日记使用实际已读素材（2026-12-03）

接续 Stage 2 检查点 `13d3f1feb5f8f73f30bb4747bfde297cc9e28991`，功能分支仍为`t3/companion-stage-one-fixes`；初始工作区干净，规划提交及完整未发布前序均保留。没有读取`specs/archive/`或创建缺失地基；Stage 1–2源码不变，Stage 4–6未实施。恢复路径为撤回本阶段源码检查点；生产未变，新增素材字段与既有经历、日记及发布记录兼容，不删除用户数据或回执。

### 实现与红绿证据

- 首个跨经历保存→日记compose探针捕获原输入只有标题、URL与coverage，缺少实际字幕。最小素材Interface接通后，compose收到唯一辨识的字幕、具名评论、资料摘要、简介和已记录感想。原始红绿证据为忽略目录`.whale-nest/verification/companion-experience-fixes/stage3-{red,green}-content.log`。
- 第二个探针捕获101段字幕的第101段未经返回却被当作已读。现在仅按原摘要的首个有界页和`readSubtitle`实际返回过的页投影，保留快照、选择、时间范围及部分段标记；续读后素材增加，重启仍保留。完整轨道与完整阅读分别记录，旧快照没有阅读记录时不作全文推定。证据为`stage3-{red,green}-range.log`。
- 新展示探针先捕获程序固定来源页脚，再验证仅显示日期、原生成正文与明确补充感想；模型自然说明局限不被删除。结构化来源、coverage、素材版本摘要及字幕范围仍由原查询入口返回。证据为`stage3-{red,green}-footer.log`。
- 原生DSH的原compose探针先捕获缺少评论归属与范围说明的提示，再验证当前人格、真实字幕/评论、评论者观点、已读片段与快照区别及不拼固定技术页脚的指引。会话仍无工具，不读私聊或长期记忆，不增加分类模型或联网补抓。提示改动在固定上游兼容构建器及其生成文件同步，未改vendor、官方Core、私库、协议或SDK。证据为`stage3-{red,green}-native-prompt.log`。
- 追加核对主人/日期/完成状态、旧摘要与缺正文、20项及8页上限、素材读取失败保留旧档且不预留新生成、旧正文逐字保留、显式修订、并发/重启/删除/未知请求，以及两平台公开草稿不包含新增私人素材。既有发布受众和确认/未知回执保持。

### 验收状态

日记定向入口`node scripts/test.mjs test/diary.test.mjs`为14/14通过，无跳过，见`stage3-diary-final.log`。V3初轮57项中56通过，唯一失败为新增QQ预览测试替身缺少`connected`方法；补齐替身后定向全绿，未改产品发布逻辑。初轮输出及报告保留为`stage3-v3-initial.log`、`stage3-v3-initial-report.json`；没有连续三次修复失败。

最终V3按验证清单原命令运行9个文件，58/58通过，无跳过，约148.5秒；见`stage3-v3.log`和`stage3-v3-report.json`。源码指纹为`30034f1afa33f0a4e66afca571c6858ebe8b6dd9b3943eaf1ea1caaa8660427c`。模型和外部平台响应使用本地夹具，DSH、原compose、活动保存、档案及发布状态走真实实现；没有真实模型、账号或付费调用。

环境为macOS arm64、Node v24.22.2，沿既有并发1和V8堆384MiB限制；环境采集见`environment-stage3.json`。本项目没有typecheck脚本，6个变更JS的`node --check`作为语法补充，功能以V3及源码集合为准。文档、固定来源、差异及46个规格链接/锚点检查通过；证据为`stage3-checks.log`、`stage3-spec-links.log`和`stage3-scope-review.log`。

全部源码`npm test -- --reuse`：120个源码文件、631项中627通过、4跳过、0失败，约559.2秒，资源停止为false。新指纹没有匹配的全量成功报告，本次实际执行完整集合，没有复用旧成功；源码指纹与V3相同，未选择发行／distribution集合。4个跳过均为原有Linux专用安装恢复场景，不计作Linux通过；实际通话测试解释器为Python 3.15.2（含SQLite）。证据为`stage3-source-full.log`、`stage3-source-report.json`和`stage3-verification-summary.json`。全量同时通过Stage 1通话正文及Stage 2真实Chromium布局回归。

交付层级：Stage 3代码完成、本地V3及完整源码回归通过，4项计划任务已勾选；检查点仅提交本功能分支，关联R3 / Issue #1。尚未部署、打包、推送、合并、发行或更改Issue状态，生产运行不变。真实模型表达、Linux及测试机验收仍属Stage 6，不用本地夹具代替；Stage 4–6保持未实施，用户体验仍待核对。未发现规格缺口，也没有连续三次修复失败。
