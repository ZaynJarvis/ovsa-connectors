# msteams

OVSA 外部 Microsoft Teams 渠道，沿用协议 0.2。用 Microsoft 官方的机器人接口，没有第三方依赖。

默认走 Socket Mode：连接由本机发起，不需要公网地址。这个方式目前是 Microsoft 的公开预览，只对新建的机器人和公有云开放，官方建议生产环境用 HTTPS 接收，做法见下文。

## 一次配置

需要 OVSA 自带的 Node（24.14 以上），以及一个能在租户里上传自定义应用的 Microsoft 365 账号。

先用 Microsoft 的 [Teams CLI](https://learn.microsoft.com/microsoftteams/platform/reference/teams-developer-cli/) 注册应用，不需要 Azure 订阅：

```sh
npm install -g @microsoft/teams.cli
teams login
teams app create --name "<名字>" --messaging-mode socket --env teams.env
teams app rsc set <teamsAppId> --permissions ChatMessage.Read.Chat,ChannelMessage.Read.Group
teams app manifest update <teamsAppId> --set-json 'bots[0].supportsFiles=true'
teams app get <teamsAppId> --install-link
```

`rsc set` 让机器人收到群和频道里的全部消息并能读它们的历史。不做这一步，就只收到 @ 它的消息。打开最后一行给出的链接，把应用装给自己，也可以装进群和团队。

```sh
ovsa connector add https://github.com/ZaynJarvis/ovsa-connectors msteams
ovsa connector on msteams <实例>
ovsa restart <实例>
```

`on` 先问变量，再给出一个八位数字。用你自己的 Teams 账号私聊机器人发送这个数字，就完成了本人配对。换本人用 `ovsa login msteams <实例>`，然后重启实例。

| 变量 | 说明 |
| --- | --- |
| `MSTEAMS_CLIENT_ID` | `teams.env` 里的 `CLIENT_ID` |
| `MSTEAMS_CLIENT_SECRET` | `teams.env` 里的 `CLIENT_SECRET` |
| `MSTEAMS_TENANT_ID` | `teams.env` 里的 `TENANT_ID` |
| `MSTEAMS_PORT` | 可选。改用 HTTPS 接收时本机监听的端口 |
| `MSTEAMS_CERTIFICATE` | 可选。收发文件用的证书，PEM 文件的绝对路径，含私钥和证书 |
| `HTTPS_PROXY` | 可选。直连 Microsoft 不通时的代理 |

### 收发文件的证书

从 2027 年 3 月 1 日起，Teams 只把文件交给用证书认证的应用，图片不受影响。需要收发文件时：

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 730 -subj "/CN=ovsa-msteams" -keyout teams.key -out teams.crt
cat teams.key teams.crt > teams.pem
```

把 `teams.crt` 上传到 Microsoft Entra 里这个应用的“证书和密码”，把 `teams.pem` 的路径填进 `MSTEAMS_CERTIFICATE`。2027 年 1 月 15 日起还要给应用加上 RSC 权限 `File.ReadWriteSelected.User`，在此之前加会导致应用装不上。

### 改用 HTTPS 接收

填好 `MSTEAMS_PORT`，用隧道或反向代理把公网 HTTPS 地址转到 `127.0.0.1:<端口>`，再执行：

```sh
teams app update <teamsAppId> --messaging-mode http --endpoint https://<公网地址>/api/messages
```

每个请求都会校验 Microsoft 的签名。

## 运行和行为

装了这个应用的人都能私聊它，agent 都会处理。群和频道里什么时候发言由实例的群策略决定，被 @ 或被回复时立即处理。

支持文字、表格、代码、公式、图片、文件、引用、转发的消息、卡片里的文字、@、编辑、撤回和表情回应。别人对最新一条回复的表情回应会送达。处理中的标记会同时显示“正在输入”。需要对方选择时发一张带按钮的卡片，点了什么会回到 agent。

频道里每个帖子是一个话题，回复跟在帖子下面。私聊里的话题是 Teams 的预览功能，只在 agent 主动开话题时使用。

不超过 1 MB、1024×1024 的图片可以发到任何地方。其他文件只能发到私聊，对方点了接受才会存进他的 OneDrive，这是 Teams 的限制。别人在群和频道里发的文件，需要管理员同意 Graph 权限 `Files.Read.All` 才能读取。

机器人不能在 Teams 里建群或拉人，也不能先找没装这个应用的人私聊。

群和频道的历史从 Microsoft Graph 读取。私聊和搜索只覆盖机器人收到过的消息，保存在实例的状态目录，随实例的保留期清理。断线或停机期间的消息，Teams 不会补发。

## 验证和来源

`node --test` 离线验证消息、话题、选择卡片、文件、历史、配对、连接更换和请求签名，对端是按官方文档写的本地模拟服务。在 OVSA 里从 `connector add`、配对到收发消息也跑通过，用的是同一个模拟服务。还没有用真实的 Teams 租户验收。

实现依据 Microsoft Learn 的公开文档和开源的 Teams SDK，没有复制它们的代码。本目录使用 AGPL-3.0。
