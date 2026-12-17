## Unreleased

### 修复

- **回复被切得太碎，一条答案刷成十几个气泡**：旧的分段器默认按「逗号 + 换行」切、
  最多 8 段，且不看总长度 —— 「在呢，刚忙完」也会发成三条；一条 200 字的分析
  回复被拆成 6–8 条。现在：
  - **装得下就一条**：只有整段超过 `reply.maxChars` 才切；
  - **气泡数硬上限 6**（新增 `reply.maxSegments`，1–6，面板可调）；
  - 切分时按段落/句末标点装箱，每段都不超过 `maxChars`；超出 6 条的部分并进
    最后一条（不再出现「第 9 段以后消失」）；
  - `commaSplit` 默认改为 **关**（只有显式打开的长回复才会在逗号处拆）；
  - 提示词明确要求「一条消息说完，最多 6 条，不要一句一条」。
  `tests/split-segments.test.mjs` 覆盖短句单条、超长封顶、单条上限、逗号开关、
  代码块不被切开、空文本。

- **回复只发出去一半（session 里完整、微信里半截）**：整轮回复共用一个
  `reply.timeoutMs`（默认 180 秒）的 signal，从链接解析、模型回合一直罩到
  **逐条发送**。模型跑完一轮后预算所剩无几，发送到第 6 段时 signal 到期，
  后面的片段全被 `AbortError` 砍掉 —— 文本其实早就生成完了，缺的只是发出去。
  现在发送阶段有**自己的预算**（按段数算，60 秒–10 分钟），只受停止信号约束；
  中断时 `droppedSegments` 计数并在日志里写明「已发 x/y 段」，
  `wx_status` 可直接看到；分段发送抽成 `sendReplySegments()` 便于单测。
  `tests/send-segments.test.mjs` 覆盖：正常顺序发送、整轮已放弃时不再发、
  中途失败按「未送达」计数。

- **重启后插件「连不上微信」，其实微信和守护进程都正常**：真正的失败是数据目录锁
  —— 旧进程还没退干净（心跳仍在 90 秒新鲜窗口内），新实例 `acquireLock` 拿到
  `LOCK_HELD`，`apply()` 直接抛错：已注册的工具被注销，面板只剩一句笼统的
  「插件连不到 agent-wechat 守护进程」。实测守护进程 `/health` 200、
  `verifyIdentity` 为 `online: true`，与该提示完全不符。现在：
  - 启动时对 `LOCK_HELD` 重试（最多 ~12 秒，间隔递增），覆盖重启重叠；
  - 确实被占用时把原因写进 `bootError` / `bootErrorCode = LOCK_HELD` /
    `lockOwner`，面板显示「启动失败（LOCK_HELD）：数据目录被另一个 DSH 实例
    占用…锁占用进程 N」，而不是让用户去怀疑微信掉线；
  - `tests/startup-lock.test.mjs`：活进程占锁 → 重试后报 LOCK_HELD 且带 pid；
    死进程留下的「新鲜」锁 → 直接接管。

- **agent 创建在 setup 阶段抛 `this.access.bind is not a function`（真正的回复失败点）**
  —— 这条才是「能收到消息、也能主动发、但从不自动回复」的直接原因：
  `reply()` 的 setup 回调里调用 `this.access.bind(agent, {kind, peerId})`，
  而 AccessControl **根本没有这个方法**。每条消息都在这里 TypeError，
  模型一次都没被调用；日志里是
  `微信自动回复失败 (TypeError) this.access.bind is not a function`。
  修复：
  - 实现 `bind`：把 agent 的会话来源（kind / peerId / senderId / isManager）
    记到宿主 agent 上，工具权限判定全靠它；宿主对象被冻结时用 WeakMap 兜底；
  - `isManager` 按 ownerIds 判定，ownerIds 填微信号也认（走别名缓存）；
  - 顺带修掉同类问题：`originOf` 只有 static，而 tools.mjs 用实例调用
    `runtime.access.originOf(...)`（wx_emotion_status / wx_memory_recall /
    wx_memory_save 三个工具直接 TypeError）；实例方法已补；
  - `setup` 里 `registeredToolNames` 的回退写成了 `pluginToolNames` —— 那是
    **函数**，下一行 `registered.includes(...)` 必然 TypeError；回退改为空数组。
  新增 `tests/access-bind.test.mjs`（含跑真实 setup 全流程的集成测试）。

- **消息归档了、也排队了，但 reply() 里被静默跳过（`skippedReplies: 1`）**：
  别名解析只接进了 `accept()`，而 `reply()` 在回话前又用**不带别名**的方式复查
  一次权限（`allowConversation(kind, peerId, senderId)`）。白名单填微信号时
  这里必然 false —— 于是「消息进得来、队列里有、永远不回」。
  `restorePending()` 同样漏了，所以重启后也不会补回。
  现在三处统一走 `admittedFor()`；并把跳过原因记到 `lastReplySkip`，
  通过 `wx_status` / 面板直接可见（access 拦下 / 队列满 / 每种原因一个码）。
- **排障时所有错误都被吞掉**：`noteLog` / `safeLog` 是从 QQ 版抄的，诊断写进
  `~/.dsh-qq-access/debug.log` —— 微信用户没有那个目录，`appendFileSync` 抛
  ENOENT 又被 catch 吞掉，等于一条日志都没有。现在写到
  `~/.dsh-wechat-access/debug.log`（`DSH_WECHAT_CONFIG` 所在目录），并主动建目录。
- **按文档核对的接口路径**（用 `reference/http/*` 与活的守护进程逐条探测）：
  全部 GET 均可用；两处 POST 路径错误已修：
  - 标已读 `POST /threads/{t}/read` → **`POST /threads/{t}/read-state`**，
    `expectedVersion` 按文档必填（始终携带该字段）；
  - 改群名片 `POST /accounts/{a}/group-mutations` → **`POST /groups/{g}/my-name`**。
  另按文档补上事件游标过期的处理：`410 event_cursor_expired` 时改用
  `newest=true` 重新定位，不再拿废游标无限重连（事件统计新增 `cursorExpired`）。

- **入站消息一条也收不到（`dispatched: 0`、归档目录为空）**：事件流只给
  `messageId`，正文必须回查；而 `WechatClient.message()` 用的是
  `/accounts/{a}/threads/{t}/messages/{id}` —— 这个路径对每条消息都返回 404。
  `#dispatch` 里回查失败只记一条日志就 `return`（游标照常前进），于是面板显示
  「在线」、`received` 一直涨、`dispatched` 恒为 0，**白名单写对也没用**，
  因为消息根本到不了 `accept()`。
  实测正确路径是账号级 `/accounts/{a}/messages/{id}`（同目录的 media / recall
  也都是账号级），用它回查能拿到 `body: "你好"`。现在：
  - `message()` 改走账号级路径；签名保留 threadId，404 时回退 thread 级兼容老版；
  - 事件统计新增 `refetchFailed`，回查失败不再完全隐形；
  - `tests/wechat-client.test.mjs` 锁死路径形状、base64 转义与回退行为。

- **点「保存」报 `Cannot read properties of undefined (reading 'intervalMs')`**：
  `normalizeConfig` 早就不产出 `poll` 段了（「不再需要轮询兜底」时一起删的），
  而 `/config` 保存仍然直接读 `normalized.poll.intervalMs`。于是每次保存都在
  那一行抛 TypeError → 接口 500：配置文件其实已经写盘，但面板显示失败，
  而且**后面的热更新全部中断**（life / emotion / memory / memes / search /
  weather / rate / route 都没生效，`applyHotConfig` 也没跑）。
  现在恢复 `poll` 段（enabled / intervalMs / count），保存处再留一层兜底。

- **面板的轮询设置是死的**：`pollSeconds` / `pollEnabled` 两个输入框存在，
  但保存时从来没提交过 `poll`。现在一起提交，秒数夹在 15–3600。

- **白名单按「微信号」填写匹配不上，而且完全看不出原因**：`access` 拿配置字符串
  和消息里的 `senderId` 做**精确相等**比较。而微信允许一年改一次微信号：改过之后
  本地联系人库的 `username`（就是 `senderId`）仍是历史值，新微信号只出现在
  `alias` 里。面板写着「微信号，逗号分隔」，用户照做却一条都不回 —— 因为
  `access` 拦在归档之前，连归档目录都是空的，界面上没有任何异常或日志。
  现在：
  - 新增 `PeerAliasResolver`（`lib/peer-alias.mjs`）：每个发言人查一次通讯录，
    把 username / alias / remark / nickname 一起作为可匹配别名缓存（带 TTL、
    失败退避、并发合并）；白名单、黑名单、管理员判断都走它；
  - 面板保持原样：私聊白名单仍然只填微信号，关联在后台完成，不在页面上暴露
    会话 ID。

- **群白名单要用户手填群号**：群号（`246386250@chatroom`）在微信界面里根本
  看不到，让人手抄等于没有这个功能。现在：
  - 新增 `GET /dsh-wechat/api/groups`，列出账号加入的群（名称取 `displayName`，
    `threads` 补名字），支持按群名 / 群号过滤；按 `nextCursor` 分页（每页 100，
    最多 500 个群）；
  - 面板「群白名单」改为「搜索群名 → 下拉选择 → 添加」，已选的群以「名称 ✕」
    列出，点一下即可移除；
  - 创建白名单不再需要知道群号。

- **QQ 时代残留的 `/^\d{5,12}$/` 把微信 ID 全判为非法**：
  `life.proactiveTargets`（config 与 `/life/targets` 两处）和
  `WechatRuntime.memoryPersonId` 都还在用数字校验。后果是主动消息勾选保存后
  被静默清空，以及**长期记忆对微信用户完全失效**（personId 永远为空）。
  统一改用 `util.peerId` 的形状校验。

- **首次配置填了 token 仍然报「请配置 agent-wechat 的 API token」**：面板把
  `baseUrl` 和 `token` POST 给 `/dsh-wechat/api/bootstrap`，但服务端只取了
  `ownerIds` / `selfId`，模板里的 token 永远是空串，`normalizeConfig` 必然报
  这句错。也就是说**无论贴哪个合法 token 都过不去**，新装的用户第一步就卡死。
  现在 `bootstrapConfig` 接受 `token` / `baseUrl` 入参，`/bootstrap` 把用户填的值
  带进去并落盘；缺 token 时给明确提示，`host:port` 形式的地址自动补 `/v1`。
  回归测试见 `tests/bootstrap.test.mjs`（跑真实路由处理函数，含 403 / 400 分支）。

- **连上之后面板仍停在「📱 还没连上微信」**：`/bootstrap` 会往配置里写
  `loginPending: true`，而全仓库没有任何地方清除它（runtime 不回写配置文件）。
  `publicState` 又直接读盘上这个标记，于是 token 修好之后用户看到的还是同一句
  「没连上」。现在这一状态改为按运行中的 runtime 现算
  （`runtime && !runtime.connected && !runtime.bootError`），并且不再往盘里写标记。

## 0.0.4

### 修复（同步自 dsh-qq-access 1.6.1 ~ 1.6.4）

- **「还没连上微信」那一屏不会自己刷新**：用户在 agent-wechat 里扫码登录成功、
  或在面板里改好 token 之后，页面仍停在「还没连上」，只能手动重载插件 ——
  而那一刻插件其实已经连上了，只是这一屏没有重新拉状态。
  现在未连接期间每 3 秒自动轮询一次。轮询的依赖是布尔值而不是整个 `state`
  对象，避免 `load()` 每次 setState 新对象把定时器清掉重建、永远等不到到点。

- **Windows 上保存设置偶发失败**：`rename` 会被杀毒 / 索引 / 另一个句柄瞬时占用，
  报 `EPERM` / `EBUSY`。以前一次失败就判定为「保存失败」，而文件可能已经写好了。
  现在退避重试 3 次（50 / 100 ms）。

### 已确认无需同步的项

对照 dsh-qq-access 1.6.1~1.6.4 逐条核查，以下修复在分叉时已包含或不适用：

- 情感分析 / 长期记忆的模型调用（`ctx.agents.create`）：已包含
- 工具发送后仍记录念头 / 情感 / 记忆：已包含（`sentTextFromEvents`）
- 同会话回复串行（`inflightReplies`）：已包含
- `publicState` 暴露 `groupGate` 统计：已包含
- `ownerHarnessTools` 热同步：已包含
- Steam 解绑按钮 `[object Object]`：已包含
- 私聊范围下拉框初始化：已包含
- `memes.autoSend` 面板开关 / 待审核缩略图：已包含
- 内容级去重与 caption 参与去重：已包含
- 脏标记在服务端确认后清、`memeFolder` 保留：已包含
- 事件端口回退、端口错误中文化、NapCat 扫码页 token：**不适用**（微信版没有本地上报端口，也没有 NapCat）

## 0.0.3

### 安全修复

- `access.privateMode` 与 `access.groupMode` 的默认值从 `all` 改为 `allowlist`，
  且白名单默认为空。装上插件后**没有任何人或群会触发回复**，
  必须显式把对方加进 `privateIds` / `groupIds` 才会启用。
- 新增两条单测锁定这个默认拒绝行为，防止回退。
- 示例配置同步改为默认拒绝。
- README 补充「访问控制」小节说明两道门的关系。

此改动来自插件市场 PR #20617 的审查意见。

## 0.0.2

### 改进

- 首次配置屏新增「还没装 agent-wechat？先做这四步」引导卡，
  直接给出 [Releases 下载入口](https://github.com/thisnick/agent-wechat/releases)
  和 `wx tokens create` 完整命令。
- 未连接屏新增 agent-wechat 下载入口。
- README 补充桌面端 / 命令行两种安装方式。

原 QQ 版的「插件自动下载 NapCat（约 118 MB）」逻辑已彻底移除：
这个插件不会下载或启动任何客户端，需要用户自己先把 agent-wechat 跑起来。

# 更新日志

## 0.0.1

首个版本。从 dsh-qq-access 分叉，接入方式从 NapCat 换成
[agent-wechat](https://github.com/thisnick/agent-wechat)。

### 新增

- `lib/wechat-client.mjs`：agent-wechat `/v1` HTTP 客户端，覆盖身份、会话、
  消息、联系人、群、媒体、发送和撤回。
- `lib/wechat-events.mjs`：SSE 事件流消费，带游标持久化和断线重连。
- `lib/normalize.mjs`：微信消息 → 内部统一结构，含引用、@、图片和卡片。
- 28 个 `wx_*` 工具。
- 面板与教程改写为微信口径。

### 保留自 dsh-qq-access

人格、长期记忆、情感关系、内分泌、虚拟人生、群聊回复闸门、表情包、
Steam 绑定、天气、联网搜索、生图。

### 移除

QQ 空间（6 个工具及其 1000 余行实现）、戳一戳、名片点赞、群精华、
禁言成员、QQ 系统表情、复读消息、改他人群昵称，
以及 NapCat 托管与安装逻辑、本地上报事件服务器。

### 修复

- 发送轮询里 `setTimeout(...).unref()` 导致 `await` 永久挂起：
  `unref` 的句柄不会把事件循环从等待中唤醒，在没有其它活跃句柄时
  表现为「发送卡死、不报错」。
- 事件流首次连接不带游标会从第 1 号事件开始回放几千条历史：
  改为先取 `?newest=true&limit=1` 定位当前位置。
- token 校验先 `trim()` 再查换行，等于永远查不到：改为先验原文。
- 微信身份 ID 不再沿用「5–12 位纯数字」，改为 `wxid_xxx` / 微信号 /
  `xxx@chatroom` / `filehelper`。
- 面板 id 与 QQ 版冲突（都用 `qq-access`），导致后加载的覆盖前一个、
  面板不显示：已改为 `wechat-access`。
- `client.js` 里 `useEffect` 依赖数组残留已删除的 `loadQzone`，
  渲染时抛 `ReferenceError` 导致面板空白。
- Steam 绑定表用 `^\d{5,12}$` 校验 QQ 号，微信 ID 无法通过：
  改为微信号格式。
