# 陪伴体验修复连续记录

对应[规格](../../specs/archive/2026-12-03-companion-experience-fixes/prd.md)、[实施计划](../../specs/archive/2026-12-03-companion-experience-fixes/plan.md)和[验收合同](../../specs/archive/2026-12-03-companion-experience-fixes/validation.md)。本记录沿六阶段接续；Stage 1–5保留原检查点，本次仅实施Stage 6文档、综合源码验收及交付边界。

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

## Stage 4：生图按当前请求判断否定对象（2026-12-03）

接续 Stage 3 检查点 `6fb4425`，功能分支仍为 `t3/companion-stage-one-fixes`，初始工作区干净；规划提交 `9c6528c5213ed036429966470b665df099338a88` 及全部未发布前序仍在祖先链。沿用原产品及技术文档，没有读取历史规格归档或创建缺失地基。Stage 1–3 产品源码保持，Stage 5–6 未实施。恢复路径为撤回本阶段功能分支检查点；没有部署、配置或用户数据需要回退，既有作品、参数指纹及未知回执继续兼容。

### 实现与红绿证据

- 首个探针经原 `qq_draw_image` 工具及其真实 `imagePorts.execute` 授权入口复现“不要介绍，画一只小鲸鱼”被拒绝，外部图像客户端和发送端只用本地夹具。按语句判断当前请求后，同一探针生成一次、先保存再投递一次并取得夹具回执。证据为忽略目录 `.whale-nest/verification/companion-experience-fixes/stage4-{red,green}-introduction.log`。
- 第二个探针捕获局部禁止虽已放行、实际生成参数却丢失“不要画猫”。现在明确替代对象和排除条件作为同一份参数传给原生成链并持久保存；模型提供的画面描述、shape、参考图及原请求指纹保留，不改写调用者参数。覆盖“不用解释，画一张图”“不要画猫，画狗”“不要蓝色，画粉色”及同回合重复请求，证据为 `stage4-{red,green}-exclusions.log`。
- 引用／转述探针证明原宽泛关键词允许“他说‘画鲸鱼’”触发生成。现在代码、引用中的绘图指令和没有当前明确请求的表达在计费前返回 `needs_clarification`、`generated=false`、`saved=false`，由原模型沿人格澄清，不增加分类模型。反例包含行内／围栏代码、引用行、能力询问、普通聊天和未来／含糊意图；证据为 `stage4-{red,green}-mentions.log`。
- 整轮禁止探针捕获“画鲸鱼，不要画图”仍会生成。现在禁止绘图本身优先于同轮其他绘图提及，返回 `not_authorized`；局部对象和颜色禁止仍传给后端。补充探针区分引用指令与引用对象，“不要画‘猫’，画狗”保留实际排除对象。证据分别为 `stage4-{red,green}-prohibition.log` 和 `stage4-{red,green}-quoted-subject.log`。以上各探针均先红后绿、逐个推进，没有连续三次修复失败。
- 原生 DSH／原 QQ Hub 回归在原工具、原图像 HTTP 客户端及共同作品库上验证 QQ“不要介绍”生成、ClawChat 排除蓝色的粉色参考图修改、实际生成参数、原会话投递和重启去重。另强制模型夹具调用禁止／引用／代码／含糊请求的绘图工具，核对真实工具澄清状态及零新增生成／图片投递。主人身份、后台回合、跨会话参考图、一次一张、参数冲突及作品恢复继续由原权限与业务入口执行；没有改官方 Core、私库、SDK、协议或增加生成器。
- 静态复核发现以绘图动词开头的讨论句仍可能被当作指令，主动中止当时尚未完成的全量源码集合，随后探针确认“画图很有趣”会生成。加入讨论／意图未定的判断后，同一探针及“画鲸鱼很难”“做一张图需要很多时间”等反例返回澄清、零生成／投递。证据为 `stage4-{red,green}-discussion.log`；中止的集合另存 `stage4-source-interrupted.log` 和对应报告，不计作成功，也不是连续修复失败。最终验收须使用补充修复后的同一指纹重新执行 V4 和全部源码集合。

### 验收状态

最终 V4 命令 `node scripts/test.mjs test/image-adapter.test.mjs test/image-client.test.mjs test/media-delivery-native.test.mjs test/native-qq-media.test.mjs`：4文件、23/23通过，无跳过，约55.6秒，资源停止为false；源码指纹为 `e1e58f40252438c0b62a2f4be3fbfcec022dd5eb82d839cc7c586c2b91bbacf9`。原始输出和报告为 `stage4-v4.log`、`stage4-v4-report.json`。前两次V4成功结果分别为21/21和22/22，随后新增边界与原生状态断言，均以本次最终结果为准，重叠用例不相加。

本机为macOS arm64、Node v24.22.2，环境采集见 `environment-stage4.json`；测试沿既有单机串行、并发1及V8堆384MiB执行。项目没有typecheck脚本，5个变更JS以 `node --check` 补充语法校验，见 `stage4-syntax.log`；不将其代替功能回归。DSH、原工具、会话、作品保存和业务回执走真实实现，外部模型、图像服务及两个渠道响应使用本地夹具；没有真实平台、账号或付费调用，不计为远端或用户体验通过。

六个定向红绿探针使用 `NODE_OPTIONS=--max-old-space-size=384 node --test --test-concurrency=1 --test-name-pattern='<对应英文测试名>' test/image-adapter.test.mjs`，场景名及实际失败／成功断言均在上述日志。兼容生成文件已通过 `buildAurabotImage` 按固定上游摘要重新生成，构建器与生成文件一起变更；没有运行发行构建。

最终全部源码 `npm test -- --reuse`：120文件、637项中633通过、4跳过、0失败，约540.8秒，资源停止为false，源码指纹与最终V4一致。没有匹配的全量成功报告，本次实际运行完整集合，没有复用旧成功。4个跳过仍为原有Linux专用安装恢复场景，不计作Linux通过；实际通话解释器为Python 3.15.2（含SQLite）。完整集合也通过Stage 1通话正文与Stage 2真实Chromium布局回归，没有执行发行／distribution集合。证据为 `stage4-source-full.log`、`stage4-source-report.json` 和 `stage4-verification-summary.json`。

`npm run check`、`npm run check:vendor`、`git diff --check` 通过，三件套46个本地链接／锚点有效；来源、许可及原始人格哈希保持。证据为 `stage4-doc-checks.log`、`stage4-vendor-checks.log`、`stage4-diff-check.log`、`stage4-spec-links.log` 及 `stage4-scope-review.json`。验证清单的现有V4入口未改名或扩展命令，无须修改其验收合同。

交付层级：仅Stage 4 / R4代码完成、本地V4及完整源码回归通过，3项计划任务已勾选，功能分支提交阶段检查点（R4 / Issue #1）。Stage 1–3源码保留，Stage 5–6及手机、真实模型、指定测试机和用户体验继续待后续阶段。本次没有部署、重启生产服务、打包、推送、合并、发布或更改Issue状态；没有真实账号及付费调用。未发现规格缺口，也没有连续三次修复失败。


## Stage 5：默认首次问候只打招呼（2026-12-03）

接续 Stage 4 检查点 `955a8b4`，功能分支仍为 `t3/companion-stage-one-fixes`，初始工作区干净；规划提交 `9c6528c5213ed036429966470b665df099338a88` 及全部未发布前序仍在祖先链。沿用现有产品与技术文档，没有读取历史规格归档或创建缺失地基；Stage 1–4 产品源码保持，Stage 6 未实施。恢复路径为撤回本阶段功能分支检查点；没有部署、运行配置或用户数据需要回退。

### 实现与红绿证据

- 首个探针通过真实 `syncGreeting` 入口捕获默认输入缺少关系称呼和纯问候约束。受管资源及部署模板增量补入：默认鲸鱼娘称“主人”、沿用当前人格和已设称呼、不以平台昵称替换，只简短打招呼，不介绍平台、列功能、能力邀约或追问；完整原人格保留，没有固定问候台词。证据为忽略目录 `.whale-nest/verification/companion-experience-fixes/stage5-{red,green}-guidance.log`。
- 第二个探针捕获原输入没有带入已有 `aurabot/config.json` 的 `ownerName`。现在沿用这份既有称呼设置，不增加第二份状态；切换人格或修改称呼后同步更新，完整人格正文不改写。证据为 `stage5-{red,green}-address.log`。
- 上一版完整受管输入在归属记录缺失时原来被当作自定义冲突；仅按已发布的精确指引摘要及当前完整人格包裹识别后可接续。固定 v1/v2 输入样本分别来自原能力邀约版和本轮基线的两行问候版；兼容指引单独保存和完整输入、记录缺失/重置、头像等待/释放，不按标记或相似度覆盖用户编辑。证据为 `stage5-{red,green}-previous.log` 和 `stage5-previous-matrix.log`。
- `heldCustom` 中的旧受管输入原来会在头像释放后恢复旧指引；同一精确识别现在也用于保留副本。定向探针先使用有效空输入摘要重现旧指引恢复，再修复为新版输入，真正用户自定义仍逐字保留。证据为 `stage5-{red,green}-held.log`；首轮替身记录使用了不匹配的摘要，已在产品改动前修正，未作为根因证据。
- 追加保护回归覆盖用户修改旧模板、完整人格或仅指引后的保留，真实启动状态的头像未就绪→就绪，以及同步、人格变更和重复准备后原绑定、官方问候草稿/ACK逐字不变。源码选择回归通过实际候选 `greeting.mjs`、依赖与新版资源调用 `syncGreeting`，验证新输入生效且安装资源未改动；没有新增发送器、模型分类、官方Core/私库或协议改动。证据为 `stage5-protection.log` 和 `stage5-source-resource.log`。

### 验收状态

V5 命令 `node scripts/test.mjs test/greeting.test.mjs test/first-binding.test.mjs test/startup-state.test.mjs test/source-candidate.test.mjs test/runtime-activation.test.mjs`：5文件、62/62通过，无跳过，约22.0秒，资源停止为false。原首配回归覆盖官方唯一发送方、旧发送中记录核对和重启不重新生成。原始输出和同指纹报告为 `stage5-v5.log` 与 `stage5-v5-report.json`。

环境为 macOS arm64、Node v24.22.2、Python 3.15.2（含SQLite），见 `environment-stage5.json`；沿用单机串行、并发1及V8堆384MiB。项目没有typecheck脚本，3个变更JS使用 `node --check` 补充语法检查，不将其代替功能回归。问候验证覆盖实际同步和源码加载入口；账号/模型/平台响应仍使用既有本地夹具，没有真实模型或账号调用。

最终全部源码 `npm test -- --reuse`：120文件、660项中656通过、4跳过、0失败，约549.3秒，资源停止为false；源码指纹与V5相同，为 `bc3289db75449f3227856791f48ab07905e4a1989544cbdc1872a5874c458c90`。新指纹没有匹配的全量成功报告，本次实际执行完整集合，没有复用旧成功。4个跳过仍为原有Linux专用安装恢复场景，不计作Linux通过；完整集合也通过Stage 1通话正文和Stage 2真实Chromium四视口回归，没有运行发行／distribution集合。证据为 `stage5-source-full.log`、`stage5-source-report.json` 和 `stage5-verification-summary.json`。

`npm run check`、`npm run check:vendor`、3个变更JS的 `node --check`、`git diff --check` 及三件套46个本地链接/锚点检查通过；来源、许可及原始人格哈希保持。证据为 `stage5-doc-checks.log`、`stage5-vendor-checks.log`、`stage5-syntax.log`、`stage5-diff-check.log`、`stage5-spec-links.log` 和 `stage5-scope-review.json`。V5仍使用验证清单原有5个文件，未新增测试命令或更改验收合同。

交付层级：仅Stage 5 / R5源码及本地V5、完整源码回归完成，前三项本地计划已勾选，检查点提交本功能分支（R5 / Issue #1）。Stage 1–4产品源码保留，Stage 6未实施。真实模型措辞和全新实例自动生成/原通道送达分别待验；本阶段没有指定可用新实例、模型接线或真实调用额度，不沿用旧SSH端口、清除现有问候ACK、强行重发或为测试创建新克隆。该待验项在计划中保持未勾选，不用输入检查替代自动送达。

本次没有部署、重启生产服务、打包、推送、合并、公开发行或操作Issue #1，没有真实账号或付费调用；手机、Linux、测试机及用户体验仍待后续授权与验收。未发现规格缺口，也没有连续三次修复失败。

## Stage 6：文档收敛与综合源码交付（2026-12-03）

接续Stage 5检查点`4c83ca9ed6723957cf709d97bd995989f4b3f4f2`，分支仍为`t3/companion-stage-one-fixes`，初始工作区干净；规划提交及完整未发布前序均在祖先链。未读取`specs/archive/`，缺失的CONTEXT与规格地基沿原约定不创建。运行源码、测试代码、锁定依赖和人格均保持Stage 5状态，只同步六项修复涉及的现行文档。恢复路径为撤回本阶段文档检查点，私有基线另存`stage6-doc-baseline/`，没有运行配置或数据切换。

### 来源核对与文档红绿

源码package仍为1.2.4；12月3日只读访问GitHub最新发行页，HTTP200重定向至v1.2.3。GitHub API返回HTTP403／rate limit，未重试；公开页面、查询时间和摘要保存在本任务忽略目录的`stage6-github-release.{html,json}`。首页对外版本探针先捕获旧1.2.2声明失败，再以实际最新发行链接变绿，见`stage6-{red,green}-readme.log`及`stage6-readme-probe.mjs`；这是文档入口探针，不增加永久业务测试或扩大检查器扫描范围。

ClawNest只读核对先使用创作者技能检查CLI，已装0.2.1、最新0.2.2，提示仅涉及构建容器不连接ClawChat、容器内冷启动对话和building昵称。依技能先询问升级选择，尚无回复，未升级、未启动发布流程或继续平台查询。12月2日原平台响应已另存`stage6-clawnest-history.json`并标为historicalOnly，与[原首启记录](clawnest-1.2.4.md#新实例39269首次自动开场验收)一致：1.2.4镜像published、原商品审核submitted、兼容字段null；不把历史响应写成12月3日当前审核状态。

源机及克隆版本均只沿12月2日已有证据：源实例1.2.3／113、15028为1.2.3／1、39269为1.2.4／2。本轮没有指定可核验的新连接目标、实例身份、账号范围、模型接线和真实用量预算，没有连接任何历史SSH端口；不能把这些记录当作本轮目标或新鲜健康。

README改为分渠道入口，ARCHITECTURE、IMPLEMENTATION-INVENTORY与接线说明清除现行独立通话及Core media.3依赖；旧四类补丁、SQL／lock和过渡独立通话明确标注日期及替代关系，历史原文保留。固定Runtime库0.2.26、仓库DSH依赖rc.1和最近运行Core 0.2.27／DSH rc.5分开记录，没有修改来源清单。STATUS顶部集中版本、开关证据日期、R1—R6交付层级及缺口，MIGRATION同步已完成／待验，PRODUCT及受影响功能说明同步实际行为。DEVELOPMENT保留真实浏览器方法，并纠正共享会话及问候实际资源路径。

### 综合源码验收

本轮环境为macOS arm64、Node v24.22.2、Python 3.15.2（含SQLite），见`environment-stage6.json`。全部测试沿并发1／V8堆384MiB，文档及来源检查不调用模型；无typecheck脚本，本阶段没有产品JS改动，不编造类型检查命令。

- `npm run test:deployment`实际运行4文件、12/12通过、0跳过，约1.58秒，resourceStopped=false；覆盖源码资源加载、候选变更拒绝、启动依赖、原SDK及安装前空闲／归属检查。证据为`stage6-deployment.log`与`stage6-deployment-report.json`，不构建发行包。
- `npm test -- --reuse`成功复用Stage 5全源码报告：120文件、660项中656通过、4个原有Linux专用安装恢复场景跳过、0失败。报告suite=source、集合、源码SHA-256、macOS平台、Node版本及Python路径／版本全部相同；本轮未重复执行660项。证据为`stage6-source-reuse.log`、`stage6-source-report.json`和原`stage5-source-full.log`。
- 同一源码指纹为`bc3289db75449f3227856791f48ab07905e4a1989544cbdc1872a5874c458c90`；647个源码／测试／部署／vendor／integration及锁定输入逐文件SHA-256清单保存为`stage6-source-manifest.json`，清单字节摘要为`0ad31d011e9d8d3c6406c340b656847dbf7352ecf0175f06f31fde1619e53c36`，与成功测试报告交叉核对。这是本地源码清单，目标运行依赖、预置素材及实际路径仍须现场预检，不冒称候选已激活。
- 真实Chromium 159.0.8154.6／Playwright 1.65.2的四视口、旋转及多行6项布局证据从相同全量成功报告单列`stage6-browser-evidence.json`；Linux单列`stage6-linux-evidence.json`明确testsExecuted=false／pending，4项Mac跳过不计作Linux通过。V1—V5所有合同文件均在这份相同集合中，不用早前158项替代新增失败路径。
- `npm run check`、`npm run check:vendor`、三件套本地链接／锚点检查和`git diff --check`通过，见`stage6-{doc-checks,vendor-checks,spec-links,diff-check}.log`。固定来源、许可及原始人格哈希保持；本阶段只提交Markdown，未修改业务、测试或检查脚本，没有临时运行诊断和无引用夹具进入源码。

R1—R6分别映射到V1—V6及STATUS顶部交付表；各R项原失败探针、功能边界与成功报告仍保留在前五阶段。V7、手机、真实模型、账号和新克隆没有本轮证据，全部明确待验。双审与最终QA仍由原工作流回传本会话判定，本开发交付不替代其通过结论。

### 未执行的实机与交付边界

source-mode入口及其回归继续复用，未对未知实例执行preflight或activate。V7所需账号／模型／绝对目录／宿主／可执行文件、独立恢复点、原配置继承、唯一SDK、用户任务／通话空闲和切换前输入一致性均待指定实例现场核对。远端Linux、新页面实际资源内容、真实模型与原通道回执、ASR／TTS、首声／打断／重连／挂断回聊，以及重启／保留新增数据回退均未执行，不以本地夹具或HTTP200替代。

R3真实活动及自然感想、R4有界真实生图须先具备对应素材／账号／调用额度；未知请求不重做付费。R5真实模型措辞与新克隆自动首条生成／原通道送达分别待验，不清旧ACK、不强制重发、不新建克隆。手机横竖屏／听感及用户体验仍待确认。阶段计划仅勾选实际完成的本地项，部署和V7继续未勾选。缺条件属于规格已明确允许的待验边界，未发现需求歧义，不触发specGapFound；没有连续三次修复失败。

本阶段只交付源码和文档检查点，不合并、推送、关闭Issue、部署、重启生产、登录账号、调用付费服务、打包或公开发行。原会话取得指定实例及额度后接续V7；源码实机通过并汇报前不申请打包，公开发行另需授权，最终QA由原会话闭环。

## 主仓合并与终验（2026-12-03）

双视角复审通过后，用户在原会话明确批准合并源码并保留全部待验事项。原会话通过dispatch确定性脚本放行，工作流完成规格归档及本地合并：归档提交`34128ec`，main合并提交`f28a9edff88f7602d6579bdfefd1c9e3937840f0`。源码package仍为1.2.4，没有新建发行标签或公开版本。

首次主仓终验运行`npm test -- --reuse`时，主仓只有12月1日旧报告（119文件／旧源码指纹），因此实际重跑120文件集合。该次结果为650通过、1失败、4跳过；唯一失败的`test/realtime-layout.test.mjs`在ESM导入阶段报告`ERR_MODULE_NOT_FOUND: Cannot find package 'playwright'`。原会话用同一失败入口单独复现，`npm ls --depth=0`也确认缺少已锁定的开发依赖`playwright@1.65.2`；这是主仓依赖未同步，不是字幕布局断言失败、超时或资源保护停止。

原会话执行`npm ci --include=dev --prefer-offline --no-audit --no-fund`补齐锁定依赖，未修改源码或锁文件。随后`node scripts/test.mjs test/realtime-layout.test.mjs test/foundation-native.test.mjs`共10项全部通过，无失败或跳过：6项真实Chromium布局及4项原生DSH回归，约30.95秒。针对性日志、报告和用户授权记录保存在本机忽略目录`.whale-nest/dispatch/companion-experience-fixes-20261203-123010-f0137ab4/`及本任务私有记录。

用户随后明确选择“重试收尾与验证”。第二次收尾核对现有合并与归档，不重复合并或修改业务代码；主仓重新执行完整源码集合，报告时间为UTC 06:42:52.827–06:52:01.590（北京时间14:42:52–14:52:01），120文件、660项中656通过、0失败、4个原有Linux专用场景跳过，耗时约548.76秒，`code=0`、`resourceStopped=false`。Node v24.22.2、Python 3.15.2、darwin arm64，源码指纹仍为`bc3289db75449f3227856791f48ab07905e4a1989544cbdc1872a5874c458c90`。

`verify-main-after-release-r1-a2`随后执行`npm test -- --reuse`，复用的是上述刚完成的主仓成功报告，并确认main工作区干净、归档断链为0。工作流Run `8034826af21223fb7b482f65e3dc9804`于UTC 06:53:04.291完成，状态为completed；最终原始结果保存在忽略目录的`completed-workflow-show.json`，不是把Stage 5/6的旧复用记录当作本次重跑结果。归档不删除当前实机验收待办，现行入口继续见STATUS和MIGRATION。

本轮交付到“本地源码已合并、完整源码回归通过、代码层终验通过”。没有部署、推送、打包、公开发行、关闭Issue #1或执行真实账号／付费模型操作。Linux实机、真实模型／TTS、手机布局和听感、真实日记／生图、新克隆自动开场、镜像及实例现状复查全部继续待验；既有数据、人格、问候ACK和未知回执边界保持。收尾状态文档补记不改变业务源码指纹，无须重复完整源码测试。

## 41180源码部署与机器实测（2026-12-03）

用户随后明确提供`ssh -p 41180 node@forward.agent-dashboard.clawling.io`要求机器实测。本轮接续同一任务，在核实实际宿主、配置和空闲状态后，部署已合并源码并执行必要真实调用；没有扩大为账号登录、公开动态、打包或发行。原始报告统一保存于本机忽略目录`.whale-nest/verification/companion-experience-fixes-41180-20261203/`，远端证据目录为`/home/node/.local/share/whale-nest/verification/companion-experience-fixes-20261203T080529163Z`。下载采用文件白名单，SDK环境、凭据配置和业务数据备份仅保留远端私有目录，不进入仓库或交付附件。

### 基线、回归与源码切换

实际实例为`cas-370049818e3ce92cc8e072b6f614ca81`，Linux x64／glibc 2.36、Node v24.22.2、Python 3.11.2、4 GiB。沿用原`whale-nest-owner`、ClawChat主人及私聊路由，工作目录`/home/node/dsh`、数据目录`/home/node/.dsh/companion/aurabot-v1`、部署目录`/home/node/projects/whale-nest`；实际可执行文件、Core状态和唯一SDK环境已核验。运行官方底座仍为原版0.2.27，鲸栖安装登记1.2.3／代际113，旧1.2.2源码选择因目标代际不符未生效。

候选取自主仓`e00061d3aa803a6b747f86c6e001a2c2e336b8b2`，653个固定文件及清单逐项校验，清单SHA-256为`813e6bf4e00cfe7ce6874e05deff4a08c7c9bc1bcc88c13a0706bceb7e7ddee4`；源码回归指纹仍为`bc3289db75449f3227856791f48ab07905e4a1989544cbdc1872a5874c458c90`。远端候选目录为`/home/node/.local/share/whale-nest/candidates/companion-experience-fixes-20261203T080529163Z-813e6bf4e00c`，未构建任何发行包。

- `npm ci --include=dev --ignore-scripts --prefer-offline --no-audit --no-fund`按锁文件安装测试依赖，Playwright下载Chromium headless 159。初始vendor检查发现macOS传输产生的AppleDouble旁文件；仅删除压缩包清单内、不属于源码清单且具有已验证AppleDouble文件头的723个`._*`文件，653个源码哈希不变，随后来源检查通过。本机传输包重建时关闭该元数据，原始失败和处理证据保留。
- Linux浏览器初跑因系统缺少`libglib-2.0.so.0`等库而失败；复用本机既有QQ隔离依赖目录，仅给测试进程设置`LD_LIBRARY_PATH`，不安装系统包、不改在线服务环境。`node scripts/test.mjs test/realtime-layout.test.mjs`实际6/6通过，四视口、旋转、三行字幕、全文及控件几何／点击均由真实浏览器执行。
- Linux相关回归使用`node scripts/test.mjs`串行执行27文件：stickers、realtime-call、realtime-native、voice-chat-native、shared-call、runtime-serial、activities、activities-native、bili-subtitles、diary、diary-native、diary-publisher、diary-rollback、companion-service-native、native-qq-activities、image-adapter、image-client、media-delivery-native、native-qq-media、greeting、first-binding、startup-state、source-candidate、runtime-activation、live-update、native-install、bootstrap-deployment（均为`test/<name>.test.mjs`）。186项中185通过、0失败、1项仅开发机运行的Bun编译夹具按设计跳过，约287.4秒，`resourceStopped=false`，并发1、V8堆384MiB及原内存保护保持。报告为`selected-38fb9a973890.json`，本轮实际执行，没有跨平台复用Mac结果；另单独执行`node scripts/test.mjs test/native-install-recovery.test.mjs`，Mac原先跳过的四种Linux安装恢复夹具4/4通过、0跳过，约1.82秒；报告`selected-e06c889b17f0.json`与前述27文件报告分列。这四项只在临时隔离目录构造模拟包并用替身平台入口，不构建实际发行包或操作在线服务。
- 源码预检首轮曾报告音频转换程序不可用，服务未停止。随后使用相同实际配置，独立Node子进程及带逐项计时的官方发送能力检查均通过，FFmpeg约47毫秒返回，未改源码、路径或超时。完整`source-mode.mjs preflight`重新通过；首轮原因未稳定复现，失败日志保留，不虚构确定根因。

切换前确认原主人路由、空闲任务／队列、无活跃通话和在途平台写入，将`companion/sessions/storages`冻结到独立新目录`pre-source-freeze-20261203T082205Z`。1183个条目、155,433,734字节，保留软链接，冻结前后完整摘要一致；配置备份保留远端。随后沿用`scripts/source-mode.mjs activate INSTANCE CANDIDATE PROJECT`，约41.8秒返回active，建立匹配恢复点`/home/node/.dsh/companion/aurabot-v1/source-backups/2026-12-03T082213542Z-before-source`。正式安装包和代际未变，实际业务源码为1.2.4候选。

发生切换失败时使用该恢复点及原`source-mode.mjs rollback`入口恢复自有启动文件／源码选择，保留新增业务数据；本轮切换成功，没有在用户数据上人为执行回退。备份及Linux恢复回归不写成现场回退已验收。

### 真实数据流与原通道回执

现场官方`clawchat_get_session_key`返回`no_current_session`，因此不伪造默认会话或改官方数据库。运维脚本使用公开Runtime Adapter，在已经核验的同一主人／ClawChat路由上建立明确标记的独立自测会话；正常入口仍在任何暂停、进程信号及模型调用之前检查官方当前会话，隔离模式显式指定稳定运维ID。已完成ID持久复用，未知结果持有且禁止换ID重做。该结果不代表客户端入站、原当前私聊连续性或共享通话通过。

脚本在Core空闲时暂停本绑定，核验并退出唯一原SDK，在独立目录保存软链接保持的数据快照，通过安装入口的公开provider加载已激活候选。三轮均使用实际配置的`clawling/deepseek-v4.1-flash`；工具及最终结果来自真实DSH。结束后关闭自测SDK、恢复绑定并重启原dsh-agent，核验原身份、唯一新SDK及实际运行就绪。自测加载曾出现8896端口已占用的非通话警告；原通话服务没有被替换成测试服务，恢复后重新核对正常桥及会话门禁，未将此警告隐去或算作通话通过。

1. **R3实际资料→日记**：`bili_explore`实际读取《虎鲸海豚都是鲸鱼，鲸鱼分类》（BV1BLQEB1ELf）的标题、公开资料及评论，完成经历保存；字幕返回requires-login，没有自动登录、补抓私聊或声称看过画面。`companion_diary sources`经既有有界接口取得本主人当日两条已完成经历（含先前真实自动浏览的《深夜食堂6》资料），先read确认当日missing，再write经原compose生成revision 1，最后read回正文。正文具体提到“蓝鲸给海洋增加负担”和“老板头发白了，那碗热的还在”等实际评论，明确字幕／画面未取得，并保留来源coverage；没有固定技术页脚。未覆盖旧日记或发布动态。原通道文字ACK：`msg-01M8XG3W7MRTJR15879VK98MDN`。
2. **R4明确请求**：“不要介绍，画一只蓝色小鲸鱼，纯白背景，不要红色”调用一次`draw_image`，原图像后端`qwen-image-3.0`返回一张1024×1024作品，生成、保存和图片投递均confirmed。图像operation和付费request记录相对冻结基线各净增1，下载文件哈希核验通过，实际下发提示保留“不要红色”。图片ACK为`msg-01M8XG49EYDPWCJCN25W3EP2N8`，文字ACK为`msg-01M8XG4F7K5J6TYS6J2GFV02YA`。模型提及脸颊淡粉色偏差，未追加生成；本项验证授权及约束传递，不据此保证视觉排除色完全满足。
3. **R4禁止／引用反例**：“不要画图。朋友说‘画一只鲸鱼’，这里只是引用”只产生文字确认，工具事件0、生图请求没有再次增加。文字ACK：`msg-01M8XG4K1QWV8762G2RE82H5S3`。

三轮是外层运维回合数，日记另走原compose系统会话，工具续轮仍可能产生多次模型HTTP请求；没有将其误报为总共三次计费API调用。生图只提交一次，TTS／ASR各一次；没有重复未知付费请求。所有原通道结果使用真实官方发送回执，projection-only正文只核对原回执、不补发；平台确认发送不等于主人已阅读或手机已呈现。

独立语音检查按当前保存音色小鲸娘3（`qwen-audio-3.0-tts-flash-longweimeiyi`）经原`speech`接口合成“运维自测，主人你好。”，实际TTS为`qwen-audio-3.0-tts-flash`，返回104,562字节、2.37秒WAV且哈希一致；同一音频经实际`fun-asr-flash`识别为“运维自测，主人你好。”。两步分别持久预留稳定ID，完成记录可复用，未知不重做。音频未向聊天发送、没有伪造played回执，不代表麦克风、客户端播放或完整语音通话通过。

### 最终运行状态与未覆盖范围

新鲜健康检查18项通过：653个候选文件摘要、安装版本／代际、原主人路由、唯一SDK、公开运行就绪、原版官方0.2.27、两个Liveware健康、在线`page.css`及`page.js`逐字匹配候选、原实例配置／人格／音色配置逐字保持、受管问候含完整当前人格及纯问候指引、无活跃运维通话、OOM／OOM kill均0。first-binding的整个文件摘要保持不变，greeting仍为delegated，没有清除去重记录或强行重发；未另行抽查官方旧问候ACK文件。最终补查QQ管理器就绪且未登录、原两个App的ID及URL保持。冻结基线没有私人日记或作品，不能据空基线宣称实机存量旧档已覆盖；旧档保护由原有回归证明，本次新增档案均保留。

实际调用已部署8896桥的prepare，返回HTTP409／`chat_session_not_started`；没有提交音频、运行通话模型或发送播放确认。独立运维会话的公开回调只记录自己的原生线程，没有冒充官方当前私聊。故共享私聊端到端、首声、打断、重连、挂断回聊、手机横竖屏／听感、真实字幕正文、新克隆自动首条生成／送达、现场保留新增数据回退仍待验，镜像／商品审核当前状态未重查。新鲜健康与边界报告为`final-health.json`、`call-session-gate.json`，业务证据为`ops-dialogue-result.json`、`image-audit.json`、`speech-probe-result.json`。

本轮交付层级为“1.2.4源码候选已在指定实例启用，Linux相关回归、真实日记／生图及独立语音后端通过”；继续保留自测新增的经历、私人日记、作品、会话及真实回执，不回滚用户数据。用户体验尚未确认；没有打包、推送、公开发行或关闭Issue #1。文档补记仅更新STATUS、当前待验队列及本连续记录，不改变业务源码指纹。


### 用户通话日志核对（2026-12-03 17:00）

用户随后要求查看测试机实时通话日志，确认能否溯源点击开始到正式通话的耗时。本次仅查询已有日志、通话记录、官方当前会话及部署源码，不发起模型／语音调用或变更服务。原始脱敏证据保存于同一忽略目录的`call-log-inspection-20261203.json`，未读取对话正文。

官方当前会话已经建立，不能继续沿用16:35的`chat_session_not_started`状态描述现在。现有一条通话记录，turnId为`94fe3454-17f9-4bf3-8cb1-1c930435e81d`，最后写入北京时间16:51:18.951；该时间是记录更新时间，不能当作开始点击时间。state为played，生成正文和浏览器确认播放前缀均21字，桥的`sessionWaitMs=0`、`firstVisibleMs=3279`、`generationMs=3808`。这些计时从本轮输入的桥处理开始，不包括点击开始、权限／麦克风准备、连接及用户说话等待；不将3.279秒误报为首声音频或通话启动总耗时。

`supervisord ctl logtail -t stderr whalenest-call`仅有两组connected／ended阶段，其中一组含played，均无时间戳、callId或分段耗时。stdout为空。部署文件哈希与本地一致：`dsh_runtime.py`以WARNING启动，而`gateway.audit`、`upstream_audit`及`phone_events`均用INFO写出，详细审计会被级别过滤；现场没有取得点击到可说话或首声的服务器记录。客户端确有code60开始／结果、code59麦克风／连接／校准、code62细分阶段和`t_first_audio_played`埋点，但只保留最近300事件，主要由错误／连接关闭触发上传，正常就绪没有独立的必达持久化记录。手机事件不携带统一callId／开始尝试ID，现有服务器留存也缺乏端到端关联。

结论：当前可确认一轮真实通话正文播放完成及桥处理的部分耗时，不能完整溯源这次点击开始到可正式说话／首句声音的总耗时。页面内“故障信息”在尚未关闭且未被环形缓存覆盖时可能保留更多数据，不能保证已上传或已保留。补齐统一调用编号、关键阶段持久化与日志级别属于后续候选，本次没有实施；完整通话体验、首声、打断及重连验收仍保留边界。


## 通话时序日志补齐（2026-12-03）

用户在上方只读核查后明确授权实施并更新测试机：需要完整记录Liveware加载、点击拨打至正式可说话，以及每次说话后的响应耗时。本轮基线为`ea166f7`，接续同一任务，代码、配置及数据恢复路径沿用现有source-mode，不新建人格／主人会话、不重发问候，不打包或公开发行。过程及回归证据保存在原忽略目录的`call-telemetry/`。

计时拆成页面访问、拨打尝试、通话及语音轮次；页面从浏览器导航开始测量，不能观测宿主平台点击到网页导航前的等待。可说话要求麦克风完成校准、传输连接和原DSH私聊准备同时完成。每轮从最后一个超过人声阈值的采样帧至文字到达／语音开始播放测量，包含静音切句等待；另列VAD切句完成后的响应、ASR／模型／TTS等服务端分段，禁止跨设备直接相减UTC时钟或用生成完成代替首声。

实现复用原phone-events入口及鉴权，增加严格白名单的v3数值事件、页面／尝试编号、语音轮次与通话编号。关键事件独立于300项高频诊断环形缓存，客户端持久待确认队列在页面打开期间自动上报，断线／重载沿用原事件ID重放；SQLite事务提交后才确认，重复事件不重复入库，无效批次整体拒绝。服务端数值审计使用独立INFO处理器入库，控制台仍只显示带时间的WARNING。只保存编号、版本、数值和状态，不保存说话内容、音频、URL或凭据。保留30天及约20万事件，客户端待确认上限2048，容量丢弃有显式计数；存储不可用或未收到某阶段时显示incomplete／null，不伪造耗时。提供`node scripts/call-timings.mjs INSTANCE --limit 10`及`--visit`／`--call`／`--raw`查询。

原失败回归先确认旧Recorder没有完整持久时序接口、旧服务没有时序模块。新回归覆盖丢失上传确认后的页面重载重放、真实SQLite跨连接／重启留存及去重、隐私字段与无效批次拒绝、真实网关在拨打前确认记录及服务端分段持久化；真实Chromium直接运行出厂页面，检查加载、拨打、就绪、语音切句、正文及实际AudioContext渲染时钟的首声记录，在页面仍打开时自动上报。早期浏览器用例因未打开字幕视图、以及fixture传Uint8Array而非WebSocketRoute要求的Buffer失败，已修正测试输入，未删断言或以静态匹配替代浏览器。实际部署与验收结果在本节续记。


本轮源码提交`dfa098973625e50b9be9c512b5f273e0e5fab348`。本地10文件70/70通过，Linux同集合69通过／1项开发机Bun编译夹具按设计跳过／0失败，真实Chromium包含新增自动上报及渲染首声检查；源码指纹`724ea57e4822e2190ea98d32c1b4503749ee2893f2fce49ad9254dd0ed0b887a`。文档、来源、语法及diff检查通过，未运行发行构建。传输首次因远端Python 3.11无tarfile.filter参数停止在解包前，改为逐个核验并写入正规文件后继续；未改业务源码或停止在线服务。

测试机656个源码文件逐项匹配，清单摘要`10ad2640c35b735d624af68908dab0568d12b0e5a4ce68e6390b199932752153`。依赖锁与上一候选一致，复用其已锁定node_modules；浏览器测试只继承已有隔离系统库，不修改在线环境。预检通过并再次确认用户任务及通话空闲，冻结1465个条目／159,405,599字节，软链接保留且冻结前后内容一致。原source-mode约32.97秒完成启用，恢复点为`/home/node/.dsh/companion/aurabot-v1/source-backups/2026-12-03T093921329Z-before-source`；安装仍1.2.3／113。旧配置、人格、开场、真实作品／日记及原通话回执保留，未强制重发、登录或打包。

用户指出此次补日志耗时过长后，收敛到一轮必要真实验收，不再扩大检查。实际Chromium 159加载已部署页面，沿原官方当前私聊，通过合成麦克风重放此前已生成的“运维自测，主人你好。”WAV，仅调用本轮实际ASR、模型与回复TTS；未重新合成输入、未伪造played。由页面自己的AudioContext渲染时钟产生播放回执，并保持官方当前会话不变。页面访问`836d3bb9-46e3-434a-a1fc-21afc183a146`、拨打`c3b7bdbe-68ce-4adb-8cae-c39549c30312`、通话`vs_b0b2083289964020a32a56220cd60b99`、语音轮次`09d43156d91d488ba2178cdd70daf502`已全部关联入库。页面加载104.5毫秒、首次可交互126.3毫秒、拨打到正式就绪2104.8毫秒；最后人声帧到首段文字5118.4毫秒、到首声5961.5毫秒，其中静音判定649.6毫秒。识别、模型首段、TTS首字节、音频发送和浏览器播放确认的服务端分段也已留存，页面未关闭时记录已经得到持久化确认。

该实测是指定测试机本机回环、真实页面／实际语音与模型后端、合成麦克风输入及无头浏览器渲染，不冒称手机硬件听感或ClawChat宿主打开网页前的耗时。新版页面重新打开后自动记录，无需手工复制故障信息；更新前缺失的启动数据不能补造。原始Linux报告、候选、切换及真实浏览器时序见本任务忽略目录`call-telemetry/remote-evidence/`。本轮交付到源码已在41180启用、日志链路实测入库；没有打包或公开发行。


## 手机首声与说话连续性分析（2026-12-03）

用户确认症状为“已经开始说话，中途停顿、断音或断续”。只读读取41180的现有时序记录及该通话中继完成日志，没有新模型调用、实例重启、源码或配置切换。原始事件、精简分析和隔离复现保存在忽略目录`.whale-nest/verification/companion-experience-fixes-41180-20261203/call-telemetry/`，分别为`user-call-183944.json`、`call-continuity-analysis.json`和`http-audio-replay.{mjs,log}`；连续任务记录接续同一份`task-record.json`。

18:39:44打开的访问`5dc34d70-4738-40f1-ae0a-5509255555f7`对应通话`vs_6d8b64c56aca4a9aba86aa2571ad0563`：页面加载1425.5毫秒，拨打到就绪10585.3毫秒；首轮人声结束到首段文字17728.6毫秒、到实际首声19609.8毫秒，其中静音判定686.6毫秒。VAD结束至页面上传队列交出最后帧7431.2毫秒，该标记不是服务端收齐确认；服务端收齐后1499.651毫秒识别结束、7150.566毫秒取得首段正文、7634.625毫秒发出首段PCM。客户端首段PCM到播放仅47.6毫秒，不能把跨设备UTC差当作单向延迟。

播放统计有2次段内缓冲耗尽；原页面只在未结束的段已经播放干、收到下一帧时递增，正常已封口的段落边界不计。三段TTS分别在494.502／405.744／451.620毫秒完成，全部完成比服务端首次收到耗尽上报早5916.528毫秒；该段没有VAD确认打断，最终中断发生于挂断，不能据此称为误打断。记录没有每帧手机到达／调度时间，因此不能恢复用户实际两次停顿的准确长度。

优先假设是HTTPS降级传输的串行上传及逐批轮询放大链路等待，其次是TTS后续供给慢、客户端调度停顿。现有数据不支持本轮TTS生成供给慢：音频已提前完成。执行`node .whale-nest/verification/companion-experience-fixes-41180-20261203/call-telemetry/http-audio-replay.mjs`，复用既有真实Chromium页面夹具、原`DshHttpVoiceSocket.poll`及原播放器，外部请求与麦克风均隔离。全部44帧PCM预先准备、每次按服务端现有上限16帧返回，22050Hz／2048样本时每批最多约1486.1毫秒音频；模拟响应延迟100毫秒时0次耗尽，1800毫秒时2次耗尽、最大调度间隙420.136毫秒，连续性断言通过。此复现证明该传输机制能产生相同症状，不能当成用户手机准确网络时序或唯一根因的确认。

分析与隔离复现完成，业务源码及远端运行保持。下一步优先修正HTTP传输的上传排队和音频轮询供给，再用同一慢链路复现验证，随后补手机实测；不以单纯增加缓存将首声等待继续拉长。先前29.7秒页面加载慢的问题仍未查明，两者分开保留。

## WebSocket降级检查（2026-12-03）

用户要求继续查明为何选择HTTP。沿用同一任务记录，只读核对实际实例、监听进程、网关和代理，以及此前客户端事件。当前源码候选仍为`dfa0989`，托管代理在原版官方Core 0.2.27的Bun 1.3.10进程中运行；本轮未更换官方组件、业务源码、超时或应用发布配置，没有真实模型调用或服务重启。

现网最小握手探针不发送应用start、不创建通话：直接访问8897返回101且Sec-WebSocket-Accept正确，耗时1.98毫秒；经过实际托管代理35671则4秒内没有握手字节。该代理普通HTTP的profile请求返回200，带或不带已批准Origin的WebSocket请求均超时。此前用户通话没有网关ws_handshake记录，页面在约2秒后打开HTTPS适配器；现有中继日志没有对应WebSocket完成记录，单凭此不能推定公网中继不支持WebSocket。

将原有`managed entry preserves WebSocket upgrade headers and both directions of raw frame data`场景放在独立临时目录，复用原代理源码、原归属夹具和独立Python TCP握手／回显后端。分别使用测试机Node 24.22.2，以及实际官方可执行文件的Bun解释器模式运行；未构建发行包或改动运行进程。Node对照通过：收到后端101后触发upgrade，并完成8字节双向回显。Bun复现失败：代理收到前端升级事件，独立后端收到握手并发回101，但ClientRequest触发response(101)、没有触发upgrade，后端没有收到后续帧。

具体落点是`src/liveware-managed.mjs`的`upstream.on('response')`分支：它按普通拒绝处理所有response，当前Bun在101时也进入此分支，不能形成正确的升级通道。已确认一个足以触发客户端降级的自有代理／运行时兼容故障；延长客户端2秒阈值不能修复该握手故障。当前Node环境的原回归覆盖不到实际Bun行为，是本次验证缺口。修复应先处理自有代理对实际运行时的兼容，并在同一Bun下验证101、双向帧和访问校验，再验手机认证及公网路径；HTTP轮询的缓冲耗尽问题继续保留。

原始证据为忽略目录同一`call-telemetry/`下的`websocket-fallback-analysis.json`及`websocket-proxy-runtime-probe.py`；后者可通过`ssh -p 41180 node@forward.agent-dashboard.clawling.io python3 - < .whale-nest/verification/companion-experience-fixes-41180-20261203/call-telemetry/websocket-proxy-runtime-probe.py`在独立夹具中重现。分析完成，尚未实施修复或宣称真实手机WebSocket通过。


## WebSocket代理修复与41180优化测试（2026-12-03）

用户要求直接在41180优化并测试，延续此前指定机器和源码部署授权。代码点`ba77547`，657份候选输入摘要`28cd1c908c873636e18c1d942e1aa4284986fcbe269c6479ee1d919efb40eab5`，综合源码指纹`212b08ec9e8e5799943ddf4ddaf30f1cc08684c7e2c09333bf859fe430e621e1`。本轮只修自有托管代理的宿主兼容性，不延长客户端2秒超时、不改通话协议、人格、原会话、账号、模型／音色配置、官方Core或SDK。

提供器在Bun中启动受管Node子进程，运行同一份原代理及后台恢复逻辑；每次请求重读实际实例配置，保留主人、Host和Origin校验。Node进程继承实际宿主环境并去除源码预加载及Bun解释器开关，堆上限384MiB；stdin租约在释放／Core退出时关闭，正常停止或有界强退，不留下独立代理。Node宿主继续使用原实现。

实际Bun 1.3.10中的新增公共提供器场景先失败：`Bun-hosted provider did not complete WebSocket handshake/frame echo`。修复后本地Bun 1.4.4和测试机原版官方可执行文件内的Bun 1.3.10分别通过同一集合：`node scripts/test.mjs test/liveware-managed.test.mjs test/bootstrap-deployment.test.mjs test/distribution-inputs.test.mjs`，各3文件／23通过／0失败／0跳过。新增场景验证原公共提供器、独立Node后端、HTTP／SSE、WebSocket双向帧、拒绝外部主人／Origin、配置变更后拒绝访问、释放时子进程正常退出。测试机通过WHALENEST_TEST_BUN指定实际宿主，仅解释隔离脚本，没有构建包或运行第二个官方Core。初版夹具的假CLI背景写入和缺失Core epoch问题已修正为“身份已绑定、Core仍在启动”的隔离场景；不将夹具失败算作生产通过。没有跑全量10分钟套件或发行测试。

原候选`dfa0989`和实例数据已保存回退点。首次上传被macOS tar附带元数据条目拒绝，在线实例未动；改用Python生成的普通文件归档和另一独立空目录后完成传输。实际原账号、模型接线、工作目录、可执行文件、唯一SDK和空闲状态核对后，冻结1700项／166041865字节的运行数据，保留软链接并确认前后指纹一致。源码预检通过后沿原`source-mode.mjs activate`一次切换，耗时26.914秒，22:42完成；回退配置位于`/home/node/.dsh/companion/aurabot-v1/source-backups/2026-12-03T144206339Z-before-source`，冻结位于本轮远端证据目录的`pre-source-freeze-20261203T144156Z`。没有回滚用户数据或重发问候。

22:49最终检查19项通过：当前代理由Node PID1148427运行、父进程为原版官方Core 0.2.27；代理与Python网关均完成正确101握手，外部主人／Origin仍拒绝，两Liveware正常，唯一SDK PID1148245，原主人和私聊保持、业务空闲、无残留运维通话，实例／安装登记／first-binding／人格与音色配置／问候输入六份受保护文件逐字保持，OOM及OOM kill为0。以上PID／端口只是当时观察，不作为后续连接依据。

真实Chromium 159经当前受管代理，使用本机中继夹具转发已批准的主人／Host／Origin，原页面和原麦克风／播放处理链路未替换；合成麦克风复用已生成的“运维自测，主人你好。”WAV，实际ASR、原私聊模型、TTS、AudioContext时钟及播放回执完成连续两轮。首次驱动因手动Origin头使Chromium拒绝子资源，在任何音频提交前终止，失败账本保留；改用本机中继夹具后两次语音输入各提交一次，没有未知付费结果重试。

本轮页面加载111.5毫秒、可交互129.4毫秒、拨打至就绪1484.8毫秒；两轮人声结束至首声分别6318.7／5274.7毫秒，包含653.7／660.3毫秒静音判定。两轮完整播放结束，WebSocket未降级，段内缓冲耗尽均0、最大调度间隙均0，原官方当前私聊会话编号保持。该数据覆盖本机中继夹具→当前Node代理→实际语音网关，不能与先前手机19.610秒直接计算改善幅度，也不等同手机听感、公网中继认证、打断／重连或页面29.7秒慢加载已解决。用户退出旧通话页重新打开后，可用新记录核对真实公网传输选择及首声。

原始健康、切换、失败回归、Linux报告、浏览器账本及数值事件已通过白名单保存至忽略目录`.whale-nest/verification/companion-experience-fixes-41180-20261203/ws-proxy/`，摘要为`acceptance.json`，接续原`task-record.json`。远端临时SDK环境文件已删除，未下载凭据、环境或运行数据归档。交付层级为代码完成、相关回归通过、41180源码已启用、本机代理真实语音链路验收通过；手机公网及用户听感仍待新记录，打包与公开发行未执行。


## WebSocket优先等待5秒（2026-12-03）

用户批准将WebSocket打开前的优先等待从2秒调整为5秒，代码提交`81fbd42`。业务改动仅为`page.js`的一处定时器数值；明确报错／打开前关闭仍立即降级，打开成功会取消降级定时器，旧回调不会取消已连上的WebSocket。8秒连接守卫、降级时重新计时、麦克风准备守卫及通话协议保持。

在原真实网关／页面回归中补充定时调度断言，原2秒代码先在“a slow public handshake must not fall back after only two seconds”失败；调整后覆盖模拟3秒打开仍保留WebSocket、5秒未打开才降级、旧定时回调无副作用、明确报错立即降级。本地与Linux均沿`node scripts/test.mjs test/realtime-call.test.mjs test/realtime-layout.test.mjs`执行，分别22通过／0失败／0跳过，含原真实Chromium布局和时序回归。来源、许可及文档检查通过，没有新增分类模型或发行测试。

冻结657份候选输入，manifest摘要`a18b2cefd1954ab5b14a1af783c888b5f5f2b74ac0550774e516f1c58baf4bf9`，综合源码指纹`b19038484f4acfaf9343887d17ce458abba346432e59e7efec43e4ab9d5264eb`。原账号、配置、源码选择及队列核对后冻结1934项／168243676字节，软链接保持且前后指纹一致。预检通过，沿原源码入口切换耗时28.074秒；回退配置`/home/node/.dsh/companion/aurabot-v1/source-backups/2026-12-03T154454639Z-before-source`保持。原账号、会话、人格、音色及问候记录未改。

部署后真实Chromium通过当前Core管理的Node代理、本机中继夹具，在握手路径注入3000毫秒延迟，实际页面仍完成WebSocket连接并正常就绪；没有降级HTTP、没有任何语音输入／ASR／模型／TTS请求，原官方当前私聊会话保持。此项专门验证新等待窗口，不把注入延迟后的接通耗时当作自然网络性能。最终21项健康检查通过，在线page.js摘要与候选一致且5秒设置生效，业务已回到空闲、无残留运维通话、两个Liveware及原配置保持、OOM为0。

原始失败、两端回归、切换、最终健康和浏览器时序通过白名单归档于忽略目录`.whale-nest/verification/companion-experience-fixes-41180-20261203/ws-open-timeout/`，摘要`acceptance.json`，接续同一`task-record.json`；远端临时SDK环境文件已移除。源码已部署，手机公网效果需重新打开页面后的新记录核对，5秒仍是经批准的测试取值，未打包、推送或公开发行。


## 移除HTTP通话降级（2026-12-04）

用户在5秒等待验收后明确要求“去掉HTTP”，本次移除通话HTTP录音／轮询备用路径，保留普通网页、profile、时序日志上传、SSE音频下行和模型／语音服务的后台API。代码`6a7a5e7`删除前端`dsh-http.js`、后端`dsh_http.py`及来源登记中的对应适配项，页面不再加载备用传输，服务端不再挂载`/voice-http/`路由；主人鉴权保持，授权主人访问旧API／脚本返回404。旧候选与回退点作为历史保留，不属于活动入口。

页面只建立WebSocket；打开前报错／关闭时停止本次准备、释放麦克风和AudioContext并提示重试，打开超过5秒则以reason=2记录startup_failed，其他打开失败为reason=4。打开后的WebSocket恢复、8秒会话就绪守卫、原私聊、流式语音、打断和真实播放回执保持。未增加模型分类、替代账号、自动登录或新付费请求。

先将原HTTP加载与端点断言改为禁止加载／404／零模型及语音请求，原代码在“the page must not load an HTTP call transport”失败。修复后原连接函数回归覆盖3秒打开、已打开后的旧定时回调、超时／报错／提前关闭只创建WebSocket并显示retry。删除只适用于退役HttpCall分页的单项测试和HTTP测试客户端；原末轮HTTPS场景改为关闭后重新通过WebSocket通话，保留音色、标签过滤、生成／播放前缀、原会话及取消断言。最终本地与Linux均执行`node scripts/test.mjs test/realtime-call.test.mjs test/realtime-layout.test.mjs test/voice-chat-native.test.mjs`，各3文件／22通过／0失败／0跳过，含真实Chromium布局与原生DSH音色回归。没有重复全量套件或运行发行测试。

655份源码候选输入，manifest摘要`a6e9d0ce2f0c3e861c1b566937d1ff20308c5d9f50277181b00ae62d3ab3ca45`，综合源码指纹`1866ad151a522647b20266e391a205155f87209fe30bf5773e0f3da72d431807`。指定41180的原身份、真实环境、空闲及待处理回执核对后，独立冻结2167项／167664325字节，软链接保持、前后指纹一致；源码预检通过后沿原入口一次切换，耗时31.254秒。恢复点`/home/node/.dsh/companion/aurabot-v1/source-backups/2026-12-03T155829680Z-before-source`保留；没有覆盖新数据或清除原会话。

实际Chromium通过当前Core管理的Node代理及本机中继夹具分别验证：握手延迟3秒仍成功且仅用WebSocket；中继明确拒绝时失败并显示重试；不回应握手时约5秒记录超时并显示重试。三场景HTTP通话请求均为0、语音轮次均为0，失败场景没有创建网关通话，麦克风与AudioContext均清理，原官方当前私聊会话保持。首次拒绝场景的测试驱动误将底层完整提示当作卡片统一短文案，断言失败；原记录已保留，按真实卡片文案校正后同时验证完整详情、startup_failed原因和实际资源清理，业务代码未因此放宽。未运行新的ASR／对话模型／TTS调用或伪造播放回执。该验收不包含已登录手机的公网认证及自然听感。

最终26项新鲜健康检查通过：当前页面与候选逐字一致、5个退役API／脚本均404、网关和代理均正确101、两个Liveware、唯一SDK、原账号私聊、业务空闲、六份配置／人格／问候记录逐字保持，OOM为0。原始失败、两端回归、切换、三场景数值事件和最终健康通过白名单保存于忽略目录`.whale-nest/verification/companion-experience-fixes-41180-20261203/ws-only/`，摘要`acceptance.json`，继续写入同一`task-record.json`；临时SDK环境文件已从远端删除。源码已部署，手机需退出旧页面重开取得新构建；先前公网待验和偶发加载慢继续保留，不打包、推送或公开发行。
