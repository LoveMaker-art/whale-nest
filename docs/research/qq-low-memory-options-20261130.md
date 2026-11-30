# 2 GiB 实例的 QQ 低内存接入方案

调查日期：2026-11-30。目标是保留个人 QQ 身份、主人扫码及关联体验，完整保留现有私聊、群聊、图片、语音、文件、歌曲、表情、资料、群管理和空间能力。本次只读核对公开文档、源码与发行说明；没有登录账号、安装依赖、运行候选、部署或操作测试机。**调研完成，不代表候选已实测、已部署或已验收。**

## 结论与推荐顺序

**按用户最新约束，“功能齐全”高于省内存。本次尚未找到已经证明能保留现有完整功能、维护状态可靠且在目标机更省内存的现成无损方案，不能现在直接推荐替换。** 当前 SnowLuma 组合继续作为完整能力基线与回退依据，继续核对无需削减功能的裁剪和替代可能。

LuckyLilliaBot 的 `direct` 是**低内存架构候选，待补齐功能及实测**：官方文档明确说明不再依赖 QQ 客户端，当前官方标准 Dockerfile 也只有 Node 运行环境，能从架构上移除当前 QQ Electron 进程树、Xvfb 和为 QQ 配套的 DBus。但它需要有效的服务端 Auth Token，空间扩展尚未补齐，因此不能把它当作现在可用的全功能替换。鲸栖实际使用的昵称、个性签名、头像已有源码级映射依据，不应因动作名不同误判为功能缺失。[官方原理说明](https://luckylillia.com/guide/introduction)、[固定版本 Dockerfile](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/42edd25a4cd06efcc2f51af020be81f038ea4ece/docker/Dockerfile)、[Token 前置路径](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/qqProtocol/direct.ts#L803)、[签名字段映射](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/ntqqapi/api/user.ts#L234)

推荐的推进顺序是：

1. **以 SnowLuma 现有能力为基线，优先找完整功能下的减负路径。** 对现有配置做减负只能算渐进优化；目前没有第一方证据证明它提供无需 QQ 客户端的运行模式。已找到的日志和 TTL 修复属于同一个 `v2.4.2` 历史版本说明，不足以证明还有一个更省内存的官方新版本可直接升级。[来源状态与历史发行说明](https://github.com/baixiangyuan/SnowLuma/releases/tag/v2.4.2)
2. **LLBot direct 作为待补齐候选，先查完整能力及准入条件。** 必须先找到空间的可验证兼容路径，确认昵称、签名、头像映射及资料写入副作用，并确认 Auth Token 的实际获取条件、账号配额、持续有效性和服务端依赖；这些成立后，再进行扫码、全部媒体、扩展与内存的隔离实测。不能以停用现有能力换取它通过验收。
3. **Lagrange V2 留作投入更大的备选。** 它也是移除 QQ 客户端的独立协议方向，但当前官方服务端是 Milky，鲸栖需要新增适配，功能清单还有明显缺项，不满足当前直接替换门槛。[当前官方 README](https://github.com/LagrangeDev/Lagrange.Core/blob/e1bd4baa16fa86ef000154e3eecb7816a29b63a7/README.md)、[Milky 功能清单](https://github.com/LagrangeDev/Lagrange.Core/blob/e1bd4baa16fa86ef000154e3eecb7816a29b63a7/Lagrange.Milky/README.md)
4. **NapCat Shell 只保留为历史方案对照，不优先新建生产部署。** Shell 路线可以调整客户端加载方式，但官方历史 Linux 文档仍要求 QQ 与 Xvfb；当前原官方主仓已显示结束，文档、安装器入口失效。它不能被称为当前仍维护的“无需 QQ”替代品。[当前官方仓库](https://github.com/NapNeko/NapCatQQ)、[历史官方 Shell 文档入口，当前 404](https://github.com/NapNeko/NapCatDocs/blob/main/src/guide/boot/Shell.md)
5. **腾讯官方机器人 API 是另一个产品模式。** 它可以移除本地 QQ 客户端，也支持 C2C、群消息和媒体，但使用机器人应用凭证与 OpenID，不能当作沿用个人 QQ 扫码及全部账号能力的透明替换。[腾讯官方 Node SDK 使用说明](https://github.com/tencent-connect/qqbot-nodejs/blob/main/USAGE.md)

空间、完整资料、群管理和原有媒体能力均按需要保留处理。下文对低内存架构的积极判断不代表用户同意功能缩水，也不代表获准进行真实账号或运行实例切换。

## 当前数据能说明什么

以下为本任务提供的现场测量口径，不是候选方案的公开 benchmark：

| 项目 | 已知事实 | 能作出的判断 |
| --- | --- | --- |
| 当前组合 | Linux QQ 3.2.34 + SnowLuma 2.4.2 Node 网关 + Xvfb/DBus | 主要负担包含完整 QQ 客户端 |
| 登录阶段采样 | 整套进程 PSS 从约 648 MiB 升至约 940 MiB；后一采样 QQ 约 684 MiB、SnowLuma 约 244 MiB、其余约 12 MiB | 移除 QQ 客户端比仅优化显示辅助组件更值得优先验证 |
| 采样完整性 | QQ 的 10 个进程只采到 9 个；尚无登录后稳态数据 | 940 MiB 不能充当完整稳态值、完整峰值或所有 QQ 成本 |
| 停机原因 | 触及 2 GiB 容器限制下的自有保护，主动停机；不是内核 OOM | 不应把事件描述为“QQ 已被 OOM kill” |

PSS 与 cgroup `memory.current` 的统计对象不同，不能直接用 2 GiB 减去 940 MiB 推算剩余可用内存。也不能用当前 QQ 的 684 MiB 减去一个未经实测的纯协议占用，承诺净节省。此次未找到适用于本机、同样账号与业务负载的第一方可比内存报告；不采用网上的“几十/一百 MB”宣传数字。

## 方案比较

| 方案 | 目标机仍需什么 | 能移除当前哪些组件 | 主要功能与迁移边界 | 来源状态 |
| --- | --- | --- | --- | --- |
| LLBot direct | Node 核心、NTQQ 原生插件、OneBot 插件、签名鉴权服务及按需媒体处理 | 完整 QQ 客户端及其 Electron 子进程树；QQ 专用 Xvfb/DBus；以 LLBot 替换 SnowLuma | 标准 OneBot 可复用；扩展、登录返回体、Token 前置及实例路由须适配/验证 | 官方仓库仍活跃，11 月 29 日发布 v9.0.8 |
| LLBot native / PMHQ / 旧 LiteLoader 有头方案 | QQ 客户端及桥接组件 | 主要是更换网关，不能据此移除 QQ | 不符合此次优先减少 QQ 进程树的目标 | 与 direct 必须分别评估 |
| Lagrange V2 + Milky | .NET 协议运行时、签名接线及应用侧 Milky 适配 | QQ、SnowLuma、QQ 专用图形辅助组件 | 个人 QQ 方向；当前不是鲸栖现有 OneBot 的直接替换；多项 API/事件未实现 | 当前官方 master 是 V2；V1 已 sunset |
| NapCat Shell 历史版本 | QQ 原生/Electron 环境及历史 Linux 启动依赖，含 Xvfb | 可替换 SnowLuma及改变客户端加载方式；不能声称移除 QQ/Xvfb | 可能减少部分界面负担，净占用待测；扩展仍须逐项比对 | 原官方主仓结束，历史归档不等于官方维护 |
| 当前 SnowLuma 调优 | QQ + SnowLuma 运行时 | 未证明能移除 QQ；日志/缓存优化主要作用于网关部分 | 迁移最少，但当前测量中较大的 QQ 部分仍在 | 原官方入口 404；公开可见的是归档/分支 |
| 腾讯官方 API | 自有轻量 API 客户端/SDK，无本地 QQ | QQ、SnowLuma、Xvfb/DBus | 应用机器人身份、OpenID、平台消息规则；需重做身份接入和能力映射 | 腾讯官方 SDK 与文档可用 |

表中“能移除”指候选 QQ 接入栈的依赖关系，不表示可以删除宿主上其他服务仍在使用的共享组件。[LLBot 两种模式](https://luckylillia.com/guide/introduction)、[LLBot 标准镜像入口](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/42edd25a4cd06efcc2f51af020be81f038ea4ece/docker/startup.sh)、[Lagrange 当前方向](https://github.com/LagrangeDev/Lagrange.Core/blob/e1bd4baa16fa86ef000154e3eecb7816a29b63a7/README.md)

## LLBot direct：低内存候选，完整功能尚未成立

### 当前官方版本与可复查源码

旧地址 `LLOneBot/LuckyLilliaBot` 当前直接重定向至 `LuckyLilliaDev/LuckyLilliaBot`，官方文档和组织页相互链接。此次核对到的最新发行是 **v9.0.8，发布于 2026-11-29**；v9 改为插件架构，NTQQ 和 OneBot 分别装载，不能照搬旧版一体包的部署假设。[官方组织](https://github.com/LuckyLilliaDev)、[v9.0.8 发布](https://github.com/LuckyLilliaDev/LuckyLilliaBot/releases/tag/v9.0.8)、[NTQQ 插件 README](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/README.md)

| 组件 | 此次固定源码指纹 | 已核对版本/意义 |
| --- | --- | --- |
| LLBot 核心 v9.0.8 | `42edd25a4cd06efcc2f51af020be81f038ea4ece` | 发布标签解析到该提交；标准 Docker 使用 `node:24-alpine`，没有安装 QQ、Xvfb 或 DBus |
| 官方 NTQQ 插件 | `aeb7498662207d907db7b94fe4686f793938abf2` | package 1.0.6；`mode=direct`、默认 `protocol=linux`；另有 `native` 官方客户端桥接 |
| 官方 OneBot 插件 | `e2b5d593071ab93a6e0a9494306f63b1ace5202d` | package 1.0.4；HTTP、SSE、正向/反向 WS、HTTP POST 上报 |

[核心 Dockerfile](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/42edd25a4cd06efcc2f51af020be81f038ea4ece/docker/Dockerfile)、[NTQQ 配置](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/settings.ts)、[OneBot 插件](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-onebot11/blob/e2b5d593071ab93a6e0a9494306f63b1ace5202d/README.md)

### Auth Token 是登录前置，付费条件尚未核实

这不是仅因存在配置项作出的推测：`AuthTokenWatcher` 在 token 缺失或无效时不进入登录；`direct.ts` 的 `initDirectClient()` 在未配置 token 时直接返回，仅让进程与 WebUI 正常启动；有效 token 校验后才初始化协议客户端并启动二维码流程。源码还明确表示 QQ 账号授权由服务端按配额判断。因此“WebUI 正常”不能证明“已具备扫码登录条件”。[Token 状态机](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/qqProtocol/direct-lib/authTokenWatcher.ts)、[登录初始化与服务端配额注释](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/qqProtocol/direct.ts#L803)

官方插件给出的获取入口是 `auth.luckylillia.com` / `llbot.wumiao.wang`，签名线路对应外部服务；本次未登录这些站点，网页工具也无法取得可核验的收费/额度条款。**可以确认需要有效授权，不能确认必定收费，也不能确认永久免费、无限账号或可完全自托管替代。** 下一步应先核实这一条件是否符合鲸栖现有账号与运维范围。[官方入口与服务线路定义](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/support/utils/environment.ts)、[签名初始化](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/qqProtocol/direct-lib/sign.ts)

### 扫码、媒体与扩展能力

它沿用个人 QQ 的协议登录方向，默认 Linux 协议支持二维码；这与官方应用机器人身份不同。源码保留扫码、快速登录、登录状态和退出路由。鲸栖现有 llbot 控制器使用的 `/api/login-qrcode`、`/api/login-info`、`/api/logout` 均仍存在，`X-Webui-Token` 与 SHA-256 密码机制也仍在。可优先复用现有控制器，但必须验证二维码数据、在线字段、错误状态和 v9 管理网关/实例路由，不能只凭路径相同认定完全兼容。[登录路由](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/loginRoutes.ts)、[状态返回体](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/loginInfoRoutes.ts)、[WebUI 认证](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/42edd25a4cd06efcc2f51af020be81f038ea4ece/src/plugin/internal/service/webui/BE/auth.ts)、[SHA-256 实现](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/42edd25a4cd06efcc2f51af020be81f038ea4ece/src/plugin/internal/service/webui/BE/passwordHash.ts)

| 鲸栖需求 | 固定源码可见情况 | 迁移判定 |
| --- | --- | --- |
| 私聊、群聊、图片、语音、文件、表情 | 有收发及对应消息段、上传、查询和群管理动作 | 基础覆盖依据较充分；必须做真实双向消息、附件与回执验收 |
| 歌曲 | 消息转换含 `Music`，签名卡片服务与自建卡片路径并存 | 验证实际使用的卡片类型、接收端播放、下载和自制歌曲附件；不能只测文字链接 |
| QQ 头像 | `set_qq_avatar` 存在，参数为 `file` | 可复用候选，测试 base64 与错误回执 |
| QQ 昵称 | `set_qq_profile.nickname` 最终写字段 20002 | 与鲸栖实际昵称需求有对应实现；不以本项目未调用的其他资料字段作为迁移缺口 |
| 个性签名 | 虽无同名 `set_self_longnick`，但 `set_qq_profile.personal_note → bio → longNick` 最终写字段 102 | 与现有签名写入同一协议字段；可将 `longNick` 翻译为 `personal_note`，属于动作/参数适配，不是已证明缺功能 |
| 群管理 | 动作表含踢人、禁言、管理员、群名片、公告、群文件等 | 不是“纯协议就没有群管理”；但权限、返回体及事件差异仍须逐项验收 |
| QQ 空间 | 未发现 `get_qzone_feeds`、`get_qzone_msg_list`、`get_qzone_msg_detail`、`comment_qzone`、`like_qzone` 对应动作 | 当前不能保持鲸栖空间模块直接可用；需补兼容层或明确功能取舍 |

依据：[消息段转换](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/onebot/transform/message/outgoing.ts)、[完整动作枚举](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/onebot/action/types.ts)、[动作注册](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/onebot/action/index.ts)、[资料实现](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/onebot/action/go-cqhttp/SetQQProfile.ts)、[头像实现](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/onebot/action/llbot/user/SetQQAvatar.ts)

签名已进一步追到线上协议请求：LLBot `ntqqapi/api/user.ts` 把 `bio` 转为 `longNick`，`qqProtocol/mixins/user.ts` 将其编码到字段 102，使用 `0x112A_2`；SnowLuma 的 `set-self-long-nick.ts` 也是 `0x112A_2`、tag 102。这提供源码级语义等价依据，实际字符长度、空字符串清除、手机端显示与回读仍需验收。另有需处理的副作用：LLBot 当前 `modifySelfProfile()` 无条件附带字段 20032 的 12 字节零，源码注释为清空 location；兼容实现应评估并修正这个附带写入，避免改昵称/签名时影响其他已有资料。[LLBot 上层映射](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/ntqqapi/api/user.ts#L234)、[LLBot 实际协议写入](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/qqProtocol/mixins/user.ts#L149)、[SnowLuma 历史实现对照](https://github.com/baixiangyuan/SnowLuma/blob/9b5904451ae4be8c4a8048bdd63376f10b089b7d/packages/protocol/src/oidb-services/profile/set-self-long-nick.ts)

空间并非完全没有后续接线基础：`get_cookies` 和 `get_credentials` 接收 `domain`；`get_cookies` 的显式黑名单只有 `pay.qq.com`，缺少 `p_skey` 时还会按域名请求；`get_csrf_token` 更直接调用 `getCookies('h5.qzone.qq.com')`。底层借助个人 QQ client key 获取 cookies，已有群相册使用同域 cookies 的代码。因此可以继续研究“鲸栖自有空间 HTTP 兼容层”，但**接受域名和生成 CSRF token 不证明当前账号能成功读取、评论、点赞个人空间，也不证明与现有动作语义一致**。[Cookies 动作](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/onebot/action/user/GetCookie.ts)、[Credentials 动作](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/onebot/action/system/GetCredentials.ts)、[Qzone 域 CSRF 动作](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/onebot/action/system/GetCsrfToken.ts)、[底层 Web API](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/ntqqapi/api/webapi.ts#L873)

用户强调功能齐全后，又核对了官方插件市场快照 `8326ac66c88c99a1ffc4a4092ce6c4f1490e0d6d`：其 `plugins.json` 共 14 项登记，**没有登记 Qzone/空间补齐插件**；官方组织和文档的本次定向检索也未找到现成官方空间实现。该结果仅限所查快照和公开入口，不证明所有未登记插件都不存在。市场中有单独的官方 FFmpeg 媒体插件，提供 SILK 编解码、音频转码和视频处理；完整媒体验证及总栈内存应包含实际启用的处理组件。[固定官方市场目录](https://github.com/LuckyLilliaDev/LuckyLillia.Market/blob/8326ac66c88c99a1ffc4a4092ce6c4f1490e0d6d/plugins.json)

以上“存在”是源码覆盖判断，不是用真实 QQ 账号得到的成功报告。鲸栖本身使用标准 OneBot HTTP/WS，业务可复用面较大；其通用表有 117 个动作，不能用“支持 OneBot”代替实际动作兼容核对。现有接线见 [qq-gateway.mjs](../../src/qq-gateway.mjs)、[QQ 空间调用](../../src/aurabot-qq-social.generated.mjs)、[资料与头像调用](../../src/aurabot-host.generated.mjs)。

## 其余候选的已核验边界

### NapCat Shell：无可见界面不等于独立协议

历史官方 Shell 文档要求安装/取得 QQ；Linux 安装、AppImage 和 Termux 仍列出 Xvfb，启动示例是 `xvfb-run ... qq --no-sandbox`。所以 Shell 可以改变加载与显示方式，不能理解为完全绕过 QQ 原生运行时。它可能减少当前完整界面带来的部分负担，具体减少多少进程、PSS 和峰值必须比较实测，不能据名字保证比 SnowLuma 更小。[历史官方 Shell 文档，搜索索引仍保留内容但直达当前 404](https://github.com/NapNeko/NapCatDocs/blob/main/src/guide/boot/Shell.md)、[历史官方安装器入口，当前 404](https://github.com/NapNeko/NapCat-Installer)

维护状态必须与历史技术能力分开：当前 `NapNeko/NapCatQQ` 仅剩结束声明；`NapCatDocs`、`NapCat-Installer` 和所查 `NapCat-Docker` 官方地址返回 404。`XingYunStar/NapCatQQ` 自述是保存旧源码、v4.15.0—v4.18.42 发行物及镜像的归档，**这是第三方历史保存，不是原官方当前维护或新发行的证明**。不将归档 README 中“持续维护”的历史宣传沿用为现状。[当前原官方声明](https://github.com/NapNeko/NapCatQQ)、[第三方归档的来源说明](https://github.com/XingYunStar/NapCatQQ)

### SnowLuma：内存修复确有记录，但不是新的无客户端方案

`SnowLuma/SnowLuma` 与 `snowluma.github.io` 本次返回 404。`XingYunStar/snowluma` 自述保存上游停止公开前的历史和 v2.4.2；`baixiangyuan/SnowLuma` 是另一个公开保存/分支来源，不能称为原官方当前最新版。其 v2.4.2 发布记录列出 `33bebb44`（日志与 TTL 缓存保留内存）、`b6b433af`（释放缓存与日志保留内存）、`e031cd41`（减少日志快照及仅文件日志分配）。[原入口](https://github.com/SnowLuma/SnowLuma)、[第三方历史归档](https://github.com/XingYunStar/snowluma)、[分支历史发行说明](https://github.com/baixiangyuan/SnowLuma/releases/tag/v2.4.2)

这些记录说明对应修复历史存在，不说明当前已运行的 2.4.2 尚未包含它们。应先核对实际包指纹与提交，不据此要求重复升级。Lite 版只是省去包内 Node，发行说明明确其余运行依赖不变，不能当成降低常驻内存的独立架构。现有源码介绍仍是“QQ 客户端的 TypeScript 互操作运行时”；本次没有核验到可脱离 QQ 的官方纯协议模式。[分支 README](https://github.com/baixiangyuan/SnowLuma)、[v2.4.2 Lite 定义](https://github.com/baixiangyuan/SnowLuma/releases/tag/v2.4.2)

追加窄查公开分支固定快照 `9b5904451ae4be8c4a8048bdd63376f10b089b7d`：`hook-manager.ts` 中的 Headless/Docker 指自动发现并注入 QQ 进程，省去 WebUI 手点“加载”；不是移除客户端。`server.ts` 出现的 “future headless mode” 是缺少 state-wiring 时的未来构建示例，也不是现有无客户端产品模式。本次在这些源码、配置和启动脚本中未找到能证明保留全套能力且去掉 QQ 渲染进程的已提供裁剪模式；不能把搜索命中 headless 本身作为可部署方案。[历史分支自动注入逻辑](https://github.com/baixiangyuan/SnowLuma/blob/9b5904451ae4be8c4a8048bdd63376f10b089b7d/packages/bridge/src/hook-manager.ts#L342)、[未来构建的注释](https://github.com/baixiangyuan/SnowLuma/blob/9b5904451ae4be8c4a8048bdd63376f10b089b7d/packages/core/src/webui/server.ts#L1783)

### Lagrange：应看当前 V2，不能拿旧 OneBot 部署说明代表现状

当前官方 `Lagrange.Core` master 已是 V2，README 明确 V1 已 sunset，应用服务端指向 `Lagrange.Milky`。因此“下载旧 Lagrange.OneBot 即可原样换掉网关”不是本次可确认的当前维护路径。[固定官方 README](https://github.com/LagrangeDev/Lagrange.Core/blob/e1bd4baa16fa86ef000154e3eecb7816a29b63a7/README.md)

Milky README 标出私聊/群聊、图片、语音、视频和部分群管理已实现，同时仍将昵称/bio 设置、若干好友请求接口、公告管理、部分文件下载、若干事件等标为未完成。清单可能落后于源码，不能据此断言每项在任何版本都不可用，但足以说明不宜承诺鲸栖完整资料、空间及 OneBot 扩展无损。它适合作为独立协议备选研究，当前迁移成本高于已有 llbot 接线。[固定 Milky 清单](https://github.com/LagrangeDev/Lagrange.Core/blob/e1bd4baa16fa86ef000154e3eecb7816a29b63a7/Lagrange.Milky/README.md)

### 腾讯官方 API：能低负担接入，但身份与能力范围改变

腾讯官方 SDK 当前确有 C2C 和群聊目标、文本与媒体发送能力。其 `ReplyTarget` 使用用户或群 OpenID，并区分带入站消息 ID 的被动回复与受平台额度限制的主动推送。应用使用 AppID/Secret 接入；这不是让现有个人 QQ 账号扫码上线。不能说“官方不支持私聊”，也不能说它继承个人 QQ 的资料、好友、空间和所有群管理能力。[官方 SDK 使用说明](https://github.com/tencent-connect/qqbot-nodejs/blob/main/USAGE.md)、[腾讯官方接入插件说明](https://github.com/tencent-connect/openclaw-qqbot)

本次不引用未经核实的固定“几分钟/几条”窗口数值；具体开放权限和额度应按目标应用及当前平台规则核对。即使再包一层 OneBot，也只会统一传输外观，不会补出个人 QQ 身份与未开放账号能力，因此不纳入本次现行产品的透明替换。

## 功能齐全优先：追加覆盖核对与空间实现

用户再次明确“功能齐全是首要目标”。替换范围按鲸栖当前QQ十组场景及实际调用定义，不只核对普通私聊或五个空间动作。现有117项通用动作表包含群待办、群权限、群相册／评论／点赞、闪传、卡片、收藏表情详情、已读、群AI语音等；资料、申请、标准消息／媒体、歌曲／文件和空间另有专用调用。这里是现有源码的能力基线，不表示117项都已用真实账号成功验收。[现有通用表](../../vendor/aurabot/src/modules/qq-api/actions.js)、[完整场景](../tasks/platform-feature-experience-audit.md)

将固定NTQQ插件`types.ts`的123项声明与本仓117项通用表做同名粗筛，51项同名、66项名称未命中。**这不是66项功能缺失：别名、参数翻译或其他插件实现仍可能等价；同名也不等于底层真实实现或实机成功。** 它说明不能只补空间后便宣称全部完成。下一步对66项分别追到实际处理器、别名和协议调用，再对有对应实现的动作核对参数、错误及副作用，才形成完整兼容结论。原始比较保存在忽略目录`account-tests/gateway-source-audit/generic-117-name-comparison.json`。[固定候选声明](https://github.com/LuckyLilliaDev/lucky-lillia-plugin-ntqq-protocol/blob/aeb7498662207d907db7b94fe4686f793938abf2/src/onebot/action/types.ts)

### 找到的现成QQ空间实现

| 实现 | 可复用部分 | 完整性边界 |
| --- | --- | --- |
| onebot-qzone，固定`e2c6da0ffea8937adac690352647bb023c312759`，MIT／TypeScript | 接受已有同账号Cookie；好友流、指定QQ列表、详情、点赞／取消、评论／回复／删评论、发布／删说说；工程形态接近现有OneBot调用 | 发布受众参数不完整；列表没有本项目要求的权威total；部分旧PC端点／详情为best effort。Cookie录入成功不能视作认证成功；现成check_cookie(probe=true)调用的validateSession()仍可能因近期5分钟缓存跳过网络，须以明确发生的真实列表请求核验。 |
| aioqzone，固定`21e327b65e5279f145e0e51c908b7a52e7c98b8d`，AGPL-3.0-or-later／Python，Beta | 既有Cookie接入、从p_skey计算gtk；H5浏览／详情、赞取消、评论、发布及删除。发布模型支持本项目使用的1／4／16／64／128受众与允许／禁止名单 | 作者测试明确保留点赞返回成功但读回isliked仍False的疑点，相关效果断言被注释。受众模型齐备不等于所有受众均已实际验证；其集成方式及许可要单独核对。 |

来源：[onebot-qzone发布与Cookie客户端](https://github.com/Gu-Heping/onebot-qzone/blob/e2c6da0ffea8937adac690352647bb023c312759/src/qzone/client.ts)、[动作层](https://github.com/Gu-Heping/onebot-qzone/blob/e2c6da0ffea8937adac690352647bb023c312759/src/actions.ts)、[aioqzone受众模型](https://github.com/aioqzone/aioqzone/blob/21e327b65e5279f145e0e51c908b7a52e7c98b8d/src/aioqzone/api/h5/model.py)、[既有Cookie入口](https://github.com/aioqzone/aioqzone/blob/21e327b65e5279f145e0e51c908b7a52e7c98b8d/src/aioqzone/api/login/__init__.py)、[作者保留的点赞测试疑点](https://github.com/aioqzone/aioqzone/blob/21e327b65e5279f145e0e51c908b7a52e7c98b8d/test/api/test_h5.py#L97)

两者都是可复用实现／协议语义参考，不是已经验证可直接插入鲸栖的无损模块。空间适配应使用同一个QQ账号实际有效的对应域Cookie，并据这次Cookie计算匹配的CSRF值；不能把LLBot固定h5.qzone.qq.com的token随意配给其他域。发布应在第一次请求带准确受众，不能先公开发布再改权限。旧列表覆盖不足时保留未知／不完整，不虚构total或把未列出的旧档案判为已删除。点赞、评论、发布及删除仍按真实结果与原请求恢复，不盲目重试。

因此有依据的后续方向是：**LLBot direct负责个人QQ协议接入，鲸栖保留自身业务，通过动作兼容与同账号空间适配补齐现有能力**。这条路线可以继续做源码级可行性验证；当前仍须解决通用扩展覆盖、发布受众、列表完整性、点赞结果及Token前置，尚未达到可以替换测试机的程度。本轮没有安装上述库、启动候选、取得账号Cookie或变更运行中的接口。

## 下一步应取得的最小证据

1. **先确认 LLBot direct 的可用前提。** 不先停现网：核实 Token 获取与账号配额、费用、有效期、原生插件平台及 Node 要求，固定核心和插件版本。未获准进行的账号申请、登录或功能范围变更另行确认。
2. **隔离验证个人账号完整接入。** 覆盖获取二维码、手机确认、实际账号核验、主人关联、登录恢复、重启和掉线；核对 v9 控制路由、字段与 Token 失败时给主人的真实提示。扫码协议选默认 Linux 路线，不能混入只支持密码的移动端配置。
3. **保持同口径比较内存。** 同机、同平台/Node、同账号负载，分冷启动、二维码、扫码登录峰值、登录后稳态、媒体收发和较长运行采样；完整采集进程树 PSS/RSS、cgroup 当前/峰值/事件，另列 DSH 与其他服务。候选总栈是核心、插件、原生模块及实际辅助进程之和。
4. **逐项核对现有能力。** 私聊和群中的文字、图片、语音、文件、歌曲、表情分别核对收发及回执；扩展按实际调用表比对，特别是长签名、资料字段、群权限及五个空间动作。没有成功证据的能力保持未验收，不能静默丢弃。
5. **再决定是否替换。** 只有峰值与稳态均满足 2 GiB 共存余量、主人接入体验成立、现有功能均有已验证的等价实现，才准备测试机源码候选及保留新增数据的回退路径。本次调研不包含该切换授权或完成状态。

本报告当前能确认的是 **“移除 QQ 客户端的架构候选存在，但完整功能替换尚未成立”**。后续先证明完整能力路径，再验证内存。没有依据先切换真实账号、移除空间能力或把历史归档装成新生产默认值。


## LLBot适配范围：以完整保留功能为验收条件

用户询问“LLBot如果要适配，需要哪些内容”。下表是已有证据支持的工作范围，尚未获准实施、安装或迁移，不表示每项已找到完整实现。主体陪伴业务沿用，官方ClawChat连接器不在修改范围。

| 工作项 | 具体交付 | 已有基础和待解决点 |
| --- | --- | --- |
| 运行组件与授权 | direct模式核心、NTQQ／OneBot／媒体插件的固定版本、宿主管理、日志、健康、停止与恢复 | 已证明可移除QQ桌面依赖；有效Auth Token是登录前置，实际获取／配额／续期与服务不可达处理须先核实 |
| 登录与主人关联 | 二维码／手机确认／过期／掉线／重新登录／账号核验，接续真实QQ验证码和原ClawChat确认 | 已有llbot控制器和关联流程可复用；核对v9实例路由、返回字段与鉴权，拒绝把历史online当当前在线 |
| 消息与媒体 | OneBot私聊／群聊、引用／转发／撤回／历史、图片／GIF、语音、文件及歌曲音频／歌词／乐谱的格式、回执和异常适配 | 复用原Hub和业务发送；QQ号／UID／消息编号／文件标识与参数格式需实际核对；媒体编解码组件也计入占用，沿用未知不自动重发 |
| 资料与头像 | 昵称、个性签名、头像等价映射及读回 | 签名longNick可映射personal_note；须解决底层附带清空location的副作用，可能需要上游修复或无该副作用的公开等价接口，不用简单重命名宣告无损 |
| QQ空间 | 同账号凭据／刷新／失效处理；好友流、本人列表、详情／评论、点赞／回复、图文发布／删除、受众／名单／空间权限及历史同步 | 两个现成库能复用部分实现，但受众、列表完整性、点赞效果等仍需补齐；保持首次发布即有正确受众，私密日记与公开摘要分开，旧档案保留 |
| 117项通用QQ动作及专用动作 | 每项登记直接复用／等价映射／待补齐、参数／结果／事件／权限差异，追到真实处理器后验收 | 51同名不等于成功；66名称未命中不等于全部重写。群待办、相册、群权限、文件／闪传、卡片、收藏详情、反应／已读、群AI语音等不能只验证基础聊天就略过 |
| 数据与切换恢复 | 原机器人QQ／主人QQ、关联、记忆、作品、日记、偏好、群／好友授权、请求和未知回执继续归原实例；新旧网关只能一方写入 | 按实际登录状态安排新网关扫码，旧客户端登录资料不冒充direct的登录凭据；回退仍核验QQ是否在线，必要时真实扫码。现有QQ来源与回退材料保留到验收完成 |
| 全功能与2GiB验收 | 冷启动、扫码登录峰值、稳态、连续聊天、媒体、空间、重启重连、凭据失效、请求中断／回执丢失、重复执行，均有可观察结果 | 采完整进程树和整机峰值，包含核心／插件／媒体处理与DSH及Liveware共存；不先承诺候选占用。沿用原付费测试上限，公开互动／发布须另有明确对象与次数 |

推荐执行顺序：先核实授权及真实登录入口，形成全部动作／专用能力的源码级等价表，判定真实缺口；再对可实现项完成QQ接入、资料、空间与动作兼容，最后按同账号功能及内存证据决定切换。功能完整是硬门槛，没有等价能力的项目仍是阻断项，不通过停用或删除功能消除它。所有兼容逻辑优先放鲸栖自身QQ适配层；LLBot底层缺接口或有写入副作用时如实列出上游依赖。
