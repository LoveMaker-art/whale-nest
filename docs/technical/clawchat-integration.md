# ClawChat 连接器与鲸栖业务接口

## 现行边界（1.3.0）

1.3.0 使用原版官方 Core、公开 Runtime／CLI 和管理接口；基础上传、认证、会话授权、发送及平台 ACK 归官方。
鲸栖维护业务产物、稳定交接副本、任务目标、幂等及本地回执；未知结果保留原请求，不自动重发，不读取官方私库恢复。
安装与回退使用公开管理入口，自有 `installation.json` 登记代码位置，不直接编辑官方 lock。
随包 Runtime 库固定为 [0.2.26 来源](../../integration/clawchat/SOURCE.json)，最近实例运行 Core 为 `0.2.27`；固定库与运行版本分别核对，见[当前状态](../STATUS.md#当前交付与待验)。

## 模块职责

| 模块／入口 | 现行职责 |
| --- | --- |
| 官方 Core／Runtime／管理 CLI | 账号、原会话与基础投递权威，提供结构化状态和插件管理 |
| `clawchat-runtime-provider.mjs`、`dsh-bridge*.mjs`、`connect-bridge.mjs` | 经公开 factory／createBridge 接入同一 DSH 宿主，承担原生会话与业务适配 |
| `platform-client.mjs`、`platform-operations.mjs` | 公开状态与管理动作、自有持久操作记录及结果恢复 |
| `shared-call.mjs`、`dsh-voice-runtime.mjs` | 查询当前主人私聊并恢复自有线程映射；低负载 `dsh` 同进程直接托管鉴权语音桥 `8896`，刷新会话和预热资料 |
| `platform-voice-bridge.mjs`、通话网关 | 通话轮次、流式正文、播放前缀与打断；平台 ASR／TTS 和 WebSocket／SSE 传输 |
| `proactive-call.mjs`、`liveware-notices.mjs` | 自然邀约、拒接冷却与邀约状态；空闲页轻提醒和活跃通话静默 |
| `liveware-managed.mjs`、`liveware-service.mjs`、官方 Exposure | 托管通话／歌曲服务、稳定聊天卡与官方私有应用／中继生命周期 |

## 共享通话与投递

通话以官方 `clawchat_get_session_key` 和鲸栖公开 Runtime 登记接续当前原主人私聊，复用唯一 SDK、原生线程及工具权限，不保留独立会话后备。
未登记的旧会话或 `/new` 后的新会话须先正常聊一句；映射重启恢复，换会话阻止串线。
1.3.0 已将 `8896` 从高负载 Connect 主线程迁至 `dsh`；旧测试／无直连能力宿主保留 Connect 侧兼容桥，实机模式以 STATUS 为准。
录音上传与控制仅走 WebSocket，已移除旧 HTTP 录音／轮询降级；普通网页与 SSE 下行保留。
记录、TTS 和播放前缀使用统一干净正文，底部统一「记录」抽屉，主屏保留轻量实时字幕。详情见[现行架构](../ARCHITECTURE.md#clawchat-独有实时通话扩展)。

## 更新与验收

目标发行声明最低平台版本，达标跳过平台升级，不足须主人明确联合确认并由官方入口执行；不增加 DSH 版本门槛，鲸栖失败不降级健康平台。
协议 1 固定目标与路径摘要，由新安装目录的执行者接续任务，未知提交只观察；见[更新契约](../tasks/plugin-updates.md)。
源码测试先行，指定测试机实机通过后再申请打包，公开发行另行授权；[源码候选与恢复](../DEVELOPMENT.md#本地开发后进行测试机最终验收)说明执行方式。
历史定制 Core 四类扩展、官方 SQL／lock 依赖与独立通话设计已退役，原文保存在 Git 历史，不作为现行运行要求。
