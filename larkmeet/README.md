# larkmeet

OVSA 外部会议语音渠道。内置 lark 负责接收会议邀请和入会。larkmeet 读取活跃会议、与会者和实时音频地址，处理听说、插话和回声，可同时维护多个会议，沿用协议 0.2。入站是语音转写，`message.send` 和 `message.reply` 都转为会上播报。

## 一次配置

需要 Node 24+ 和已能入会的飞书中国站自建应用。核对会议查询、`vc:meeting.bot.realtime:write`、邀请事件 `vc.bot.meeting_invited_v1`，以及会中发言权限。为避免两个进程抢同一条音频连接，迁移时先退出旧版会议语音通道。内置飞书仍然接收邀请。

本目录的入口清单为 [ovsa.connector.json](ovsa.connector.json)。用 `ovsa setup --connector https://github.com/ZaynJarvis/ovsa-connectors --dir larkmeet` 安装，分支或完整提交用 `--ref` 指定。安装时逐项填写本渠道的 ENV，或用 `--variables` 从权限为 0600 的私有文件导入。飞书身份二选一：填下面的应用 ID 和密钥，或只填 `LARKMEET_LARK_PROFILE`，用本机 lark-cli 里该 profile 的机器人身份，不复制应用密钥。`LARKMEET_LARK_CLI` 是 lark-cli 的路径。实际值不要提交到仓库。

```dotenv
LARKMEET_APP_ID=
LARKMEET_APP_SECRET=
LARKMEET_OWNER_OPEN_ID=
OV_SUPERAGENT_VOLC_SPEECH_API_KEY=
```

应用必须和被邀请的机器人一致，open_id 属于该应用。应用密钥能获得该机器人已获授权的其他能力，只交给信任的代码。可选变量见 `ovsa.connector.json`。`LARKMEET_NAME` 默认 Nova，可设置音色、别名、热词。`LARKMEET_PREFETCH=1` 可在启动后预合成开场语，可能计费。开场语存在状态目录的 `fillers/`，由消息开头的 `[opener: 开场语 | 语气]` 选用，`[voice: 音色 ID]` 只换这一条的音色，两者都不会念出来。`check` 验证活跃会议查询，不连接音频，不调用计费语音。

## 运行和行为

在上述 ENV 的子进程内运行 `node connector.mjs "$STATE"`。会议混音传给火山 ASR，回复文本交给 TTS，可能产生费用，启用前须确认会议授权与参与者知情。转写按 OVSA 的会话策略处理。通过最近的参会者列表推断单人或多人，名单可能滞后，混音无法验证个人声纹。点名仅设置 addressed。连接器不会因为没叫名字、人数变化、长度或消息原先属于单人会话而拦截。会议结束或没有可用音频时可能无法发送。首帧提交给连接不代表听众已听完。

`prompt.md` 含传输说明和默认的会上发言规则，可以按需要改。`SOUL.example.md` 是可选建议，不会自动启用，也不会修改现有 SOUL。发言范围、时机和简短程度由实例决定。跨渠道通知仍走原有主渠道。

播报时只有“停”“等一下”“别说了”这类话或叫它的名字（含别名）才会打断。别的人声先作为消息送达，并注明是播报时听到的，播报继续。模型判断是在对它说并作出回答时，立即截断正在播的内容，改说新回答。模型不回答就接着播完。

## 验证和来源

`node --test` 离线验证音频、ASR/TTS、插话、主动发言、参会者变化和多会议。实际应用授权、实时入会、计费及可听效果仍需授权会议验收。参考 [飞书会议集成指南](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/vc-v1) 与 [活跃会议查询](https://github.com/larksuite/cli/blob/main/shortcuts/vc/vc_meeting_list_active.go)。

本目录基于 [OpenViking #9953](https://github.com/volcengine/OpenViking/pull/9953) 的 [c6c57387](https://github.com/ZaynJarvis/OpenViking/tree/c6c573871990d6143df30e854931c638d5c5ebc7/superagent/packages/daemon/src/lark-meeting)。2026-12-31 改为独立 stdio 入口、专用 ENV 与机器人会议 API，调整首帧确认、播报偏好及相应测试。保留 AGPL-3.0 许可和原版权标识。
