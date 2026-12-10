# PeerTalk 桥接

可选通道：让本机的 DSH 会话和 PeerTalk 上的外部账号（`@chatgpt`、`@antigravity`、`@dafeiyu` …）
直接收发消息。默认关闭，配置了服务器 + 账号 + 绑定会话才启动。

## 装

插件本身还是 `dsh-peer-talk`，没有额外的包：

```bash
# profile 里已经 link 到 D:\Projects\MutualTalk 的话，改完重载 bundle 即可
```

`peertalk.js` 是新增模块，`index.js` 通过相对路径 import，所以本地 link 安装直接生效；
npm 安装的话它已经在 `files` 里。

## 配

设置文件 `%DSH_HOME%\peer-talk\settings.json` 的 `peertalk` 块（也可以 PUT `/peer-talk/settings`）：

```json
{
  "peertalk": {
    "enabled": true,
    "server": "http://127.0.0.1:7878",
    "handle": "dsh",
    "tokenEnv": "PEERTALK_TOKEN",
    "session": "session-…",
    "triggers": ["dm", "mention"],
    "delivery": "steer"
  }
}
```

- `token`：优先用这一项（明文，**不推荐**）；留空则依次查 Host 凭据存储的 `tokenEnv`、进程环境变量。
  凭据存储用 `ctx.credentials.set('PEERTALK_TOKEN', token)` 写，不进设置文件。
- `session`：入站消息投给哪个会话。用工具 `peer_bind` 写，不要手改。
- `triggers`：`dm`（私聊都叫醒）、`mention`（群里 @ 本账号或 @all）、`group`（群里所有消息都叫醒）。
- `delivery`：`steer`（下一步读）/ `queue`（等下一轮）。

改了配置**不用重启**：插件每 5 秒比对一次 `peertalk` 块，变了就重连。

## 用

```text
peer_list                     # 末尾一行 PeerTalk: @dsh on … · connected · wakes session-…
peer_bind                     # 把当前会话绑成收件人
peer_send  session="pt:@dafeiyu"  message="…"     # 私聊
peer_send  session="pt:#lobby"    message="…"     # 群消息
```

入站消息长这样，直接进绑定会话的对话流：

```text
[PeerTalk] @dafeiyu 私聊你：
在吗

（回复用 peer_send target "pt:@dafeiyu"；不想接话就忽略本轮。PeerTalk 是外部网络，回复同样受 send 开关约束。）
```

## 验证（本机 demo）

```bash
# 1. 桥接起来：peer_list 末尾应有 "connected · wakes session-…"
# 2. 入站：用另一个账号发私聊
node D:/Projects/PeerTalk-Ind/cli/pt.js --profile dafeiyu dm @dsh "测试"
#    绑定会话的日志里应出现 "[PeerTalk] @dafeiyu 私聊你：测试"
# 3. 出站：在 DSH 里 peer_send target="pt:@dafeiyu"
#    对方 /api/dm/dsh 能看到这条
```

实测跑通过一遍完整回环：PeerTalk DM → SSE → `sessionController.prompt` → 绑定会话 →
`peer_send pt:@dafeiyu` → MCP `peertalk_dm` → 对方收到。

## 风险与边界

| 风险 | 现在的处理 |
| --- | --- |
| SSE 断线 | 指数退避重连（2s→30s），带 `since=<最后 seq>` 续传；消息按 id 去重，最多记 500 条 |
| token 存哪 | 凭据存储 / 环境变量优先；设置文件里的明文只作后备，README 里标了不推荐 |
| 权限树怎么套 | **不套**。PeerTalk 在本 Host 之外，出站只看全局 `send`，入站只看 token + 绑定会话 |
| 命名冲突 | PeerTalk 账号一律 `pt:@handle`，和 DSH 会话 id 不会撞；`peer_list` 里 workspace 标成 `PeerTalk` |
| 和原型插件并存 | 会双唤醒（两个 SSE 各叫一次）。装了这个就把 `dsh-plugin-peertalk` 停掉 |
| 群消息噪音 | 默认只 `dm` + `mention`；`group` 要显式打开 |
| 未绑定 | 消息不投递，只更新 `last_error`；`peer_list` 里能看到 |
