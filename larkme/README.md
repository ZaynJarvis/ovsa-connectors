# larkme

OVSA 的附加飞书渠道。以本人身份在原会话回复。只响应本人 @ 自己或在消息开头输入 `/agent`（可用本渠道的 `LARKME_PREFIX` 修改）。按群聊处理本人所在的聊天。没有主动发送、跨会话转发或主渠道通知能力。

## 安装

需要 Git、Python 3.11+ 和 pip。

```sh
ovsa connector add https://github.com/ZaynJarvis/ovsa-connectors larkme
ovsa connector on larkme <实例>
ovsa restart <实例>
```

`add` 由 [install.py](install.py) 按固定提交 [97ad48e](https://github.com/cv-cat/LarkAgentX/tree/97ad48e69e34bd8c78ee30f795b7c3759dd81659) 下载 LarkAgentX，把 requirements.txt 装到本版本的 `.runtime`。`on` 由 [login.py](login.py) 显示二维码，用飞书扫码登录。登录过期后运行 `ovsa login larkme <实例>`。

上游源码不随包分发，间接依赖尚未完整锁定。该非官方协议可能随飞书更新失效。网页登录态具备账号读写能力，仅在获准的设备和账号使用。撤销请在飞书设备管理退出该会话。

测试：`python3 -B -m unittest -q test_connector`。

## 运行

SuperAgent 启动 `connector.py <状态目录>`。标准输入输出只传协议 0.1。声明 `message.reply`、`chat.messages`、`thread.messages`。话题读原帖及最多 49 条可见回复。重启保留登录态，清空能回复的会话范围，需要在目标话题再次点名。普通升级不重扫，不在启动时联网更新代码。

## 来源

改编自 [OpenViking #10159](https://github.com/volcengine/OpenViking/pull/10159) 的 [b418fcf9](https://github.com/ZaynJarvis/OpenViking/tree/b418fcf93865aec91a40488a1337023b3a1eb831/superagent/examples/larkx-connector)，2026-12-31 拆出安装入口、版本独立依赖、暂停与恢复、脱敏报错。以 MIT 许可发布，不含 LarkAgentX：它由安装脚本从上游下载，上游现行许可 PolyForm Noncommercial 1.0.0 仅限非商用，固定的这一提交未附许可文件。
