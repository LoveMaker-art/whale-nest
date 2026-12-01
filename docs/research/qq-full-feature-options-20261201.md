# 保留全部QQ功能前提下的低内存接入复核

日期：2026-12-01。用户明确：4 GiB只是防止测试中断，目标仍是降低QQ接入占用，并保留原有全部功能。本轮只读测量及公开源码研究，没有安装候选、登录QQ、切换网关、停机或发布。旧报告见[11月30日调查](qq-low-memory-options-20261130.md)，本轮新增源码和现场事实如下。

## 结论

**当前核查的项目里，没有已经满足鲸栖全部原有QQ功能的现成低内存替换；撤回“LLBot已经证明最接近、应优先研发”的排序。** 此前排序偏重移除QQ桌面和沿用OneBot接线，还不足以证明保留全部功能的开发量最小。补查发现Lagrange Core有Milky清单未反映的真实底层能力，还遗漏了持续维护的Yogurt／Acidify路线。各候选优势交叉，不能只按对外动作名或README清单排优劣。

LLBot已找到21个扩展在最新固定NTQQ包中缺少现成完整实现链，另有QQ空间、登录和组件兼容的适配工作。原始协议及同账号Web操作可以继续研究，不等于这些功能已经存在，也不等于它们永远无法补齐。

用户要求允许内部等价实现，但用户能完成的事情、作用对象、权限、受众、真实回执、重启恢复与未知不重放均须保留。暂时不能宣布“换了以后功能不减”。本轮不据内存更小、GitHub星数、接口同名或基本聊天成功作迁移决定。

## 实际功能基线

基线来自当前产品源码和[QQ十组场景](../tasks/platform-feature-experience-audit.md#2-qq应拆成十组用户场景)：

| 用户功能 | 保留要求 |
| --- | --- |
| 登录与关联 | 原个人QQ身份、扫码状态、主人关联、退出/换号、掉线恢复，不能改为另一种官方机器人身份 |
| 消息与媒体 | 私聊/群聊的文字、图片/GIF、语音、视频、文件、表情、回复、转发、撤回和历史；实际收发及错误回执 |
| 歌曲与共同能力 | 歌曲音频/文件/歌词/乐谱/卡片继续可送达，原人格、记忆、作品归属保持，不重新生成旧作品 |
| 资料和表情 | 昵称、签名、头像、个人资料与赞；共同图库和QQ收藏表情，不能以返回ok代替实际变更 |
| 群管理和扩展 | 原通用QQ动作表117项及专用动作，含公告、精华、待办、权限、文件夹、相册、闪传、消息回应等 |
| QQ空间 | 本人及好友空间、说说/日记摘要发布、评论/赞、受众和可见权限、撤回及原数据归属 |
| 长期运行 | 同一账号的重复连接、重启、离线、账号授权失效、请求中断和未知结果恢复；全功能负载的峰值与稳态内存 |

117项是产品公开登记的动作范围，不是宣称117项都已真实账号验收；迁移中也不能把未用过的动作自动删掉。自己插件中的人格、记忆及歌曲生成不需要因更换QQ协议端重做，但QQ侧发送、身份、事件和专属动作仍须对接。

## 现场只读测量

目标为当前SSH41180、同一源实例，实际1.2.1。cgroup上限4 GiB，QQ未登录。三次完整进程采样，间隔5秒，按已核实进程标记与父子关系归集；三次未漏采到已识别的进程。PSS用于减少共享页重复统计，不和cgroup或RSS相加。

| 部分 | 三次平均PSS |
| --- | ---: |
| QQ客户端及子进程 | 458.5 MiB |
| SnowLuma两个Node进程 | 170.0 MiB |
| 桌面管理器 | 15.1 MiB |
| Xvfb与DBus | 11.8 MiB |
| 三次QQ全栈范围 | 655.7—689.2 MiB |

较高一帧包含34.3 MiB的二维码截图FFmpeg进程。整机memory.current约1.521—1.534 GiB，包含文件缓存，不能当作QQ占用。采集时OOM及OOM kill为0。此为未登录10秒采样，不是登录后稳态、完整峰值或候选项目benchmark；上轮登录峰值另见历史报告，不能和本轮直接相减推算净收益。

## 候选筛选

| 项目 | 降内存的基础 | 按全功能标准的结论 |
| --- | --- | --- |
| LLBot direct | 官方明确不依赖QQ客户端，可移除QQ/Electron及其专用图形辅助组件 | 基础接口较丰富，仍缺下列复杂动作及空间兼容；需要开发补齐和完整验收，不能直接换 |
| Lagrange V2/Milky | 独立协议；官方AOT镜像不安装QQ/Xvfb/DBus | Core已有群待办请求链，部分Milky缺口只需封装修正；也有真实底层缺口，不能只按Milky清单判定开发量 |
| Yogurt／Acidify | 独立PC／Android协议；提供Linux原生二进制，无需QQ桌面 | 资料、群文件、公告等有Core和Milky实现；需新增Milky接线，仍未见群待办、群相册和空间业务的现成完整链，签名服务另备 |
| Waylay v0.4.5 | 跳过部分GUI加载，但仍装QQ/Electron、Xvfb/DBus | 有近期维护，但多个动作是返回成功的空实现，直接排除本轮完整替换 |
| icqq-onebot Rust | 官方描述为独立协议端 | 官方可核查的是发行与问题仓，源仓公开不可取，签名服务须自备；RC未完成24小时真号长跑，没有全功能证明 |
| NapCat/Chronocat等历史方案 | 多数仍有客户端依赖 | 未找到当前维护恢复及全功能低内存依据，不优先新建生产替换 |

[LLBot官方原理](https://luckylillia.com/guide/introduction)、[Lagrange当前功能清单](https://github.com/LagrangeDev/Lagrange.Core/blob/e1bd4baa16fa86ef000154e3eecb7816a29b63a7/Lagrange.Milky/README.md)、[Waylay固定启动依赖](https://github.com/Micuks/waylay-qq-bridge/blob/707de33fc15447be9d43d0f8b0d5d1be56e3fd52/Dockerfile)、[ICQQ官方发行](https://github.com/icqqjs/icqq-onebot/releases)。

### LLBot今日新版本及实际边界

核心最新正式发行仍为[v9.0.8](https://github.com/LuckyLilliaDev/LuckyLilliaBot/releases/tag/v9.0.8)。NTQQ插件于12月1日发布[v1.1.0](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/releases/tag/v1.1.0)，固定提交474744fbfc651025262dc9da1bc78b882fe0eadb。新版本增加公开Native账号接口、嵌套转发，并改进TCP重连/包校验及私聊自发回声；不将这些改进说成已补齐全部QQ扩展。[Native接口](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/474744fbfc651025262dc9da1bc78b882fe0eadb/src/account.ts)。

对117动作重做同名粗筛，仍为51项同名、66项名称未命中；**51不是已通过，66也不是66项不能实现**。进一步查Native、API、Direct mixin和实际编解码，所查下列21项没有完整现成实现链：

| 功能组 | 具体动作 | 已排除的错误替代 |
| --- | --- | --- |
| 群待办4项 | get_group_todo_list、set_group_todo、cancel_group_todo、complete_group_todo | 群签到、会话置顶不是待办 |
| 群策略7项 | get_group_admin_settings、set_group_member_permissions、set_group_member_invite_policy、set_group_new_member_history_visibility、set_group_robot_add_option、set_group_search、set_group_add_option | 设某人为管理员、处理单条加群申请不是修改群规则 |
| 相册媒体3项 | set_group_album_media_like、do_group_album_comment、del_group_album_media | 赞聊天消息不是赞相册；删整个相册不是删一张图 |
| 空间权限2项 | set_qzone_ban、set_qzone_msg_right | 取Cookie不是已实现空间黑名单或受众修改 |
| 收藏2项 | get_collection_list、move_custom_face_to_front | 收藏表情不是“我的收藏”；删再增不等于原地排序 |
| 其他3项 | rename_flash_file、click_inline_keyboard_button、translate_en2zh | 重新分享会创建新文件集；接收按钮不是点击；OCR/语音转写不是英语词句翻译 |

证据链：[Native白名单](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/474744fbfc651025262dc9da1bc78b882fe0eadb/src/account.ts#L14)、[群待办分发注释](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/474744fbfc651025262dc9da1bc78b882fe0eadb/src/ntqqapi/dispatcher.ts#L443)、[真实群/相册请求](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/474744fbfc651025262dc9da1bc78b882fe0eadb/src/qqProtocol/mixins/group.ts#L304)、[闪传现有接口](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/474744fbfc651025262dc9da1bc78b882fe0eadb/src/ntqqapi/api/file.ts#L340)。细项源码行号和复现检索保存在本轮忽略目录的llbot-deep-functions.md。

这21项是协议包的现成覆盖缺口，不是宣告21项永远做不了。可研究同账号Web请求或补PB编解码，翻译等部分用户效果也可能由鲸栖自身实现；但需要逐项证明等价、权限及错误语义，不能先宣称全保留，再让用户测试发现缺功能。QQ空间发布、评论、列表及受众也须另作完整适配，不止上述两个通用动作。

还有组件组合问题：NTQQ1.1.0不再挂载旧ntOnebot服务，只保留兼容导出；当前OneBot包1.0.4的inject与actionMap仍依赖它。固定Core9.0.8源码没有找到补挂shim，不能将各组件各自最新版直接混装视作可运行。此为源码级依赖不匹配，未执行组合、不冒称实机启动失败。[NTQQ挂载](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/474744fbfc651025262dc9da1bc78b882fe0eadb/src/index.ts#L83)、[OneBot依赖](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-onebot11/blob/e2b5d593071ab93a6e0a9494306f63b1ace5202d/src/adapter.ts#L44)、[动作表来源](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-onebot11/blob/e2b5d593071ab93a6e0a9494306f63b1ace5202d/src/action/index.ts#L6)。

授权以当前第一方证据为准：官网前端实际使用的[公开配置接口](https://api-auth.luckylillia.com/v1/auth/config)本次返回registration_enabled=true、GitHub/微信入口启用、邮箱注册关闭。不能沿用旧用户Issue中的“目前新用户注册关闭”。Direct登录仍需有效Auth Token，实际审核、账号配额、费用和持续可用条件本轮没有凭据，不作保证也不请求用户提供Token。[Direct启动前置](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/474744fbfc651025262dc9da1bc78b882fe0eadb/src/qqProtocol/direct.ts)。

### 新发现的现成方案不能满足哪些要求

Waylay的set_qq_profile、set_qq_avatar等返回null，adapter会包装为ok；这会造成“说改好了，实际上没改”。还有空Cookie、部分历史/群管理和群文件URL接口，未见空间动作。QQ/网易音乐按ID发送也未实现。因此不能把它作为完整鲸栖接入，只能列为新项目观察。[空实现](https://github.com/Micuks/waylay-qq-bridge/blob/707de33fc15447be9d43d0f8b0d5d1be56e3fd52/src/onebot/actions.js#L853)、[包装响应](https://github.com/Micuks/waylay-qq-bridge/blob/707de33fc15447be9d43d0f8b0d5d1be56e3fd52/src/onebot/adapter.js#L207)、[歌曲分支](https://github.com/Micuks/waylay-qq-bridge/blob/707de33fc15447be9d43d0f8b0d5d1be56e3fd52/src/onebot/message.js#L640)。

Lagrange V2当前Milky清单的图/语音/视频已有双向支持条目，但昵称/bio、出站face、部分文件/管理员/公告/历史事件及空间仍缺当前服务覆盖；不能笼统写“它不能多媒体”，也不能笼统写“它有媒体所以完整”。清单可能落后于代码，真实兼容须逐项确认。[Milky清单](https://github.com/LagrangeDev/Lagrange.Core/blob/e1bd4baa16fa86ef000154e3eecb7816a29b63a7/Lagrange.Milky/README.md)。

### 用户质疑推荐排序后的补查

**检查底层真实实现后，不能沿用“Lagrange一定比LLBot投入更大”的判断。** 固定提交e1bd4baa的Core已有SetGroupTodo、GetGroupTodo、FinishGroupTodo和RemoveGroupTodo及真实编解码／请求服务；LLBot本轮未找到这套现成实现。但Lagrange的查询返回及完成／删除参数与鲸栖动作语义仍需核对，不能直接算四项已无损适配。群文件上传也有Core返回FileId、Milky封装却丢弃返回值的具体实例，属于服务层修正，不是底层没有能力。相反，出站Face和MarketFace在Core的Build中明确抛NotSupportedException，属于真实底层缺口。群规则有协议字段模型而无相应公共操作，也不能算已实现。[固定Core源码](https://github.com/LagrangeDev/Lagrange.Core/tree/e1bd4baa16fa86ef000154e3eecb7816a29b63a7/Lagrange.Core)、[固定Milky源码](https://github.com/LagrangeDev/Lagrange.Core/tree/e1bd4baa16fa86ef000154e3eecb7816a29b63a7/Lagrange.Milky)。逐项行号见本轮lagrange-core-comparison.md。

Yogurt此前未纳入比较，本次补查[Acidify固定提交20b7f21](https://github.com/LagrangeDev/acidify/tree/20b7f21d5854cb7fd56c2a0bbc14a2cdd0219f61)：原仓包含协议Core、Milky服务及Yogurt运行器；[官方构建发行](https://github.com/SaltifyDev/yogurt-releases/releases/tag/v0.1.0-dev.264)于12月1日提供Linux x64／arm64原生二进制。昵称／签名、群文件重命名、设管理员及公告在Core和Milky都有实际调用；普通表情有出站转换。源码中的Qzone命令白名单和Cookie接口不代表已有空间发布／评论等业务。当前仍未找到群待办、群相册、空间完整业务的现成链，不能宣布它全量领先或能直接替换。它需要可用的外部签名API；选用Lagrange PC签名服务时另有账号白名单和Token流程，不将其当作面向全部用户自动可用的服务。[资料实现](https://github.com/LagrangeDev/acidify/blob/20b7f21d5854cb7fd56c2a0bbc14a2cdd0219f61/acidify-core/src/commonMain/kotlin/org/ntqqrev/acidify/SystemOps.kt#L310)、[Milky资料接口](https://github.com/LagrangeDev/acidify/blob/20b7f21d5854cb7fd56c2a0bbc14a2cdd0219f61/acidify-milky/src/commonMain/kotlin/org/ntqqrev/acidify/milky/api/handler/System.kt#L123)、[官方开始使用](https://acidify.ntqqrev.org/yogurt/start)、[签名准入说明](https://github.com/LagrangeDev/SignApiGuide)。不要与仍需QQ客户端的LLOneBot/yogurt-pmhq分支混淆。

现有SnowLuma减负最容易保持原有接线，但已测大头仍在QQ进程；尚无已核实的官方无QQ模式，也没有全功能负载下的减负实测。Waylay的精简GUI加载能作为架构对照，但迁移SnowLuma动作到它的内核加载器属于新开发，不能当成现成可靠替换。本轮不据此承诺节省数值。

NapCat官方当前仅剩结束声明，未查到恢复；SnowLuma原QQ仓和文档公开入口404。SnowLuma组织今天还有SnowMira/SnowHalo发行，但分别面向ChatGPT/Antigravity的Windows工具，并非QQ接入后继；不能把原仓404说成整个团队退出。[NapCat现状](https://github.com/NapNeko/NapCatQQ/blob/105f38e3ecb1428c147e0f9165f65f854233d988/README.md)、[SnowLuma组织](https://github.com/SnowLuma)。

## 推荐的后续范围

1. 继续保留现有SnowLuma完整能力基线和必要回退材料，不因为新候选能聊天就切换。4 GiB不视为性能问题已解决。
2. 在选择LLBot、Lagrange或Yogurt前，按同一功能基线区分已实现、只需服务映射、需新协议／Web实现及尚无路径。LLBot还需先固定兼容组件组合；不能因已有OneBot适配就默认研发量最小。
3. 功能完整路径成立后，再用同账号测扫码、媒体、群管理、空间、重启/掉线和全功能负载的内存；没有成功记录的项目列明未验收。当前不承诺任何固定MiB节省。
4. 现有栈减负可以独立评估，但未登录按需启动只节省未使用时资源，不解决登录后完整负载；将QQ搬到别的机器只是转移占用，不算总内存压缩。均不能代替本次全功能要求。

原始记录、公开元数据、固定源码与两个审计笔记集中于忽略目录`.whale-nest/verification/qq-research-41180-20261201/`。本报告完成的是只读筛选与明确缺口，不是已部署新网关或完成全部QQ实机验收。
