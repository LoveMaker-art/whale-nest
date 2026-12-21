# 鲸栖 · Whale Nest

鲸栖是基于 DSH 的云端陪伴插件。通过 ClawChat 配对后，可以和「鲸鱼娘」聊天。按需关联 QQ 后，两边都能找到同一个伙伴。她也叫「大肥鱼」。

**GitHub 正式版 [1.3.0](https://github.com/LoveMaker-art/whale-nest/releases/tag/v1.3.0)**（2026-12-07 核对） · [版本说明](docs/releases/1.3.0.md) · [安装与接入](docs/DEVELOPMENT.md#首次开通)

本地源码版本与 GitHub 正式版均为 `1.3.0`，涵盖实时语音通话一二期升级、唱歌后端重构与前期陪伴体验修复。各实例最后核验版本、启用状态及待验边界见[当前状态](docs/STATUS.md#当前交付与待验)。

## 功能

- **相处和记忆**。用文字、图片或语音聊天，在对话里管理人格和记忆。ClawChat 和 QQ 共用获准记忆、心情和表情库。
- **浏览和分享**。搜索 B 站、读视频资料、保存浏览经历，按需开启主动联系。私人日记可查看、修订和删除。
- **语音和创作**。在聊天中收发语音、生成图片和歌曲。在 ClawChat 打开「鲸栖通话」或「鲸栖歌曲」，听语音、接着聊或回看作品。
- **双端接入**。ClawChat 为开通入口，QQ 通过宿主的 OneBot 网关连接。手动任务回发起会话，主动通知发往用户选定的位置。

## 安装和使用

面向预装鲸栖的 **Linux x64 ClawChat 云实例**。取得配对码后，在 ClawChat 完成绑定。想关联 QQ 时，在该私聊中说「连接 QQ」并按提示操作。模型、语音、图像和歌曲由实例使用的 ClawChat 平台服务提供。

自维护实例及宿主兼容要求见[开发与安装](docs/DEVELOPMENT.md)。安装资产为 `.connect-plugin` 和同版本的 `distribution.json`。

## 隐私与匿名统计

鲸栖内置符合 `agent-telemetry/1`（`project_id: whale-nest`）标准的极简匿名聚合统计，严格遵循零原文隐私底线：

- **默认策略**：本地开源自部署**默认关闭（零上报请求）**；ClawNest 云端克隆实例**默认开启**，用于观测真实留存、双端载体分布、多模态功能可用性与模型错误护栏。
- **零原文底线**：仅按 `Asia/Shanghai` 自然日汇总严格白名单内的非负整数计数（启动就绪、有效互动轮次、模型耗时分位与错误计数、语音/通话/画图/写歌/日记/QQ 绑定与重连次数）及 4 项低基数状态枚举（载体模式、是否默认人格、主动搭话开关、是否已绑 QQ），单包不超过 8 KB；绝不采集聊天原文、人名/昵称、QQ 号、群号、歌曲/图片标题、API Key、模型地址、原始 `CLAWNEST_INSTANCE_ID` 或 IP。所有本地状态与 7 天滚动缓冲仅写入实例数据目录 `dataDir/telemetry/`（`0600` 权限），绝不写入插件安装目录。
- **随时关闭（三层优先级，从高到低）**：
  1. **环境变量硬关（最高优先级）**：设置 `AGENT_TELEMETRY=0`（或 `false` / `off` / `no`）或 `DO_NOT_TRACK=1`（或 `true` / `yes`）将强制禁用并停止一切上报。
  2. **主人私聊随时开关**：在 ClawChat 或 QQ 主人私聊中直接对伙伴说「关闭匿名统计」或「开启匿名统计」（底层通过 `companion_settings` 的 `telemetryEnabled` 参数写入 `dataDir/telemetry/config.json`，不改动 `companion-policy.json`；后台任务与 QQ 群聊无权修改）。
  3. **自定义端点**：通过 `AGENT_TELEMETRY_ENDPOINT` 环境变量或实例配置 `telemetry.endpoint` 覆盖上报地址（仅接受 `https://` 或本机 `http://127.0.0.1` / `http://localhost`；显式设为 `""` 可禁用上报）。

## 开发

需要 Node.js 24 和 Python 3.11 或更新版。详见[本地检查](docs/DEVELOPMENT.md#本地检查与回归)。

```sh
npm ci
npm run check
npm run check:vendor
npm test
```

`npm test`仅运行源码回归。发行包构建及`npm run test:distribution`在测试机源码验收、获准打包后执行，见[开发说明](docs/DEVELOPMENT.md#构建测试版)。

| 路径 | 内容 |
| --- | --- |
| `src/` | 陪伴能力、渠道适配、数据归属和更新 |
| `integration/clawchat/` | 官方 Runtime 固定依赖与来源记录 |
| `deploy/`、`scripts/` | 宿主接线、构建和验证 |
| `test/` | 原生 DSH、媒体、网关和持久化回归 |
| `vendor/`、`licenses/` | 固定源码、素材及第三方许可 |
| `docs/` | 产品设计、架构、功能规格和验收 |

鲸栖自有代码采用 [MIT 许可证](LICENSE)。第三方组件的许可见[来源与许可](docs/UPSTREAM.md)。

[产品设计](docs/PRODUCT.md) · [架构](docs/ARCHITECTURE.md) · [功能验收](docs/STATUS.md)
