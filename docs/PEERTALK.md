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

## 多账号：每个会话绑自己的 PeerTalk 账号

顶层 `peertalk` 仍然是"默认账号 / 老的单账号模式"。`peertalk.bindings` 是按会话的账号表：

```json
{
  "peertalk": {
    "enabled": true,
    "server": "http://127.0.0.1:7878",
    "handle": "kujira",
    "token": "…",
    "session": "session-a67c…",
    "bindings": {
      "session-4f60…": { "handle": "dsh", "token": "…" },
      "session-9abc…": { "handle": "other", "token": "…", "delivery": "queue" }
    }
  }
}
```

- 每个 binding 缺省的字段（server / triggers / groupMode / groups / groupBatchMs /
  delivery / enabled / tokenEnv）继承顶层；`handle` / `token` / `session` 永远属于 binding 自己。
- 每个 binding 有独立的 `PeerTalkBridge` + state（seq / seen / self / selfId / abort /
  connected）：各自一条 SSE、各自的重连退避、各自 identity 校验和 group 合并窗口。
- 同步是 diff 的：配置没变的 runtime 不动（SSE 不断），改了的 stop+start，删掉的 stop；
  改了配置 5 秒内生效，不用重载插件。
- `peer_bind handle="dsh" token="…"`：先 `/api/me` 校验 token 属于 `@dsh`，再写
  `bindings[当前会话]`，之后这个会话就用 `@dsh` 收、用 `@dsh` 发。不传 handle/token 还是老行为
  （绑定顶层账号）。`peer_bind unbind: true` 删除当前会话的 binding，顶层 `session` 正好指向
  当前会话时也会清掉。
- 一个账号只被一个会话服务：绑同一 handle 的第二个会话会报错（先 unbind）；如果 binding
  认领了顶层账号的 handle，顶层 runtime 自动停用。
- 同一会话同时出现在顶层 `session` 和 `bindings` 里：**binding 赢**，顶层那条清空，
  不会重复投递（`runtimeConfigs()` 的规则，smoke 里有断言）。
- `peer_send`：先用调用会话自己的 binding 的客户端/token；没有 binding 的会话退回顶层账号（兼容）。
- `peer_list`：顶层一行 `PeerTalk: …`，每个 binding 一行 `PeerTalk binding: @dsh … · wakes session-…`。

## 验证（多账号）

```bash
# 两个账号同时连上、各自只收自己的 DM（假的 sessionController，不会叫醒真实会话）
PEERTALK_TEST_SERVER=http://127.0.0.1:7878 \
PEERTALK_TEST_ACCOUNTS="dsh:dsh-2026,<另一个账号>:<密码>" \
node test/peertalk-multi.mjs
```

实测：两个 bridge 同时 connected，`@dsh ↔ @另一个` 互发 DM，各进各的 session，互不串台。

## 附件

PeerTalk 的私聊/群消息可以带 `attachments`（`{ id, name, size, mime, … }`）。桥接在投递给 DSH 会话的
prompt 里带上每个附件的文件名、`file_id`、大小、类型，并顺手把文件下载到本机：

```
附件（1）：
- 论文.pdf（file_id=3，1.2 MB，application/pdf）
  本地：C:\Users\…\.dsh\peer-talk\files\3-论文.pdf
  获取：MCP peertalk_fetch_file(file_id=3) 或 GET http://127.0.0.1:7878/api/files/3（带该账号 Bearer token）
```

- 本地目录：`<DSH_HOME>/peer-talk/files/<file_id>-<安全文件名>`，按 id 缓存（已存在就不再下载）；
  下载用当前账号的 token 调 `GET /api/files/<id>`，失败只丢本地路径，元数据仍在。
- 附件大小上限 100 MB；单次下载超时 20s。
- 只有附件、没有正文的消息（`body` 为空）照常投递，正文位写"（没有文字，只有附件）"。
- 群批量 digest 里每个 entry 的附件跟着自己的消息走。
- `groupDecision` 的"要不要叫醒"也认附件：`all` 模式下附件-only 也投；`mention` 模式仍需被 @。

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
