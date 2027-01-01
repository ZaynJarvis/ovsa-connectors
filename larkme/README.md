# larkme

OVSA 的附加飞书渠道。以本人身份在原会话回复。只响应本人 @ 自己或在消息开头输入 `/agent`（可用本渠道的 `LARKME_PREFIX` 修改）。按群聊处理本人所在的聊天。没有主动发送、跨会话转发或主渠道通知能力。

## 安装

需要 Git、Python 3.11+ 和 pip。本目录的入口清单为 [ovsa.connector.json](ovsa.connector.json)。用 `ovsa setup --connector https://github.com/ZaynJarvis/ovsa-connectors --dir larkme` 安装，分支或完整提交用 `--ref` 指定，再运行一次就是更新。也可切换到本目录手动安装。给每个实例单独指定一个私有状态目录，放在代码目录外。

```sh
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/ovsa/demo/larkme"
python3 setup.py "$STATE"
python3 -B -m unittest -q test_connector
```

首次安装按固定提交 [97ad48e](https://github.com/cv-cat/LarkAgentX/tree/97ad48e69e34bd8c78ee30f795b7c3759dd81659) 下载 LarkAgentX，安装其 requirements.txt 至此版本的 `.runtime`，随后扫码。上游源码不随包分发，间接依赖尚未完整锁定。该非官方协议可能随飞书更新失效。网页登录态具备账号读写能力，仅在获准的设备和账号使用。授权失败可在本地运行 `STATE="${XDG_STATE_HOME:-$HOME/.local/state}/ovsa/demo/larkme"
python3 setup.py "$STATE" --login`，撤销请在飞书设备管理退出该会话。

## 运行

OVSA 用绝对路径启动 `python3 connector.py "$STATE"`。标准输入输出只传协议 0.2。声明 `message.reply`、`chat.messages`、`thread.messages`。话题读原帖及最多 49 条可见回复。重启保留登录态，清空能回复的会话范围，需要在目标话题再次点名。普通升级不重扫，不在启动时联网更新代码。

## 来源

改编自 [OpenViking #10159](https://github.com/volcengine/OpenViking/pull/10159) 的 [b418fcf9](https://github.com/ZaynJarvis/OpenViking/tree/b418fcf93865aec91a40488a1337023b3a1eb831/superagent/examples/larkx-connector)，2026-12-31 拆出安装入口、版本独立依赖、暂停与恢复、脱敏报错。保留 AGPL-3.0 许可和原版权标识。
