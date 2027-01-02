# MyChat 云端接口

网页、Mac 和 Windows 连接同一个 HTTPS 站点。账号和聊天数据保存在服务端。账号通过会话 Cookie 验证，服务端只保存会话令牌摘要。所有 POST 都需要请求头 `X-MyChat-Client: 1`，默认使用 JSON。除登录、注册、恢复、会话状态、站点信息、版本和注销外，所有下列操作都要求有效登录。文件下载同样使用会话 Cookie。未登录返回 HTTP 401。维护期间非管理员的业务请求返回 503。

## 开发验证

使用稳定版 Rust、C 编译工具链和 Node.js 22.13+（含 npm）。开发环境不设置 `MYCHAT_HOST` 时，服务仅在回环地址监听，仍然需要注册和登录。不要指向历史聊天资料目录。

```sh
scripts/test.sh
MYCHAT_DOWNLOADS=dist PORT=8080 build/cloud-local -data "$(mktemp -d)"
```

## HTTP 接口

路径前缀为 `/api/`。时间戳为 Unix 毫秒，ID 为字符串。失败时返回非 2xx 状态和 `{"error":"中文说明"}`。参见 [消息与文件接口示例](server/messaging.http)。

| 请求 | 请求体或参数 | 返回值及行为 |
| --- | --- | --- |
| GET version | 无 | `{server,macOS,windows}`。客户端用三段数字分别比较已加载的网页与当前平台安装版本。1.6.0 起客户端自动获取 /downloads/ 下对应的 MyChat-macOS-arm64.zip 或 MyChat-Setup-x64.exe，以及同名追加 .sig 的签名文件 |
| GET session | 无 | `{loggedIn}` |
| GET site | 无 | 公开的 `{registrationEnabled,inviteRequired,maintenance,announcement}` |
| POST register | `{handle,password,name?,inviteCode?}` | 注册并建立登录会话。开启邀请注册时必须传入有效邀请码，不能绕过关闭注册 |
| POST login | `{handle,password}` | 建立登录会话 |
| POST logout | `{}` | 作废当前会话 |
| POST devices | `{}` | 返回本账号未过期的 `items[]`，包括设备名称、创建时间、过期时间、本机会话标记和管理 ID |
| POST signoutDevice | `{id}` | 按管理 ID 作废本账号的其他会话，已建立的消息长轮询也会检查登录 |
| POST friend | `{id,text?}` | 按账号名申请好友，验证消息最多 120 字 |
| POST answerFriend | `{id,enabled}` | 按用户 ID 接受或忽略请求 |
| GET state | 可选 `?since=版本&callable=1` | 返回当前用户可见的完整快照。版本相同则等待更新，15 秒无变更仅返回 `{version}`。支持通话的设备附带 `callable=1` |
| POST points | `{actor,chat,id,kind,amount,count,text?}` | 创建积分订单，返回服务器生成的消息 ID |
| POST settle | `{actor,chat,id,kind}` | 领取、支付、拒绝或取消，返回订单 ID |
| POST signal | `{to,call,type,data?}` | 一对一通话信令，最多 100 KiB，返回 `{seq}` |
| POST profile | `{name,avatar,bio,region?,gender?}` | 名称 1 至 40 字，签名至多 160 字。头像可用内置资源名（日常 `p1`–`p25`、职业 `p26`–`p50`、经典 `a1`–`a16`）或已上传的图片 ID |
| POST prefs | JSON 对象 | 最高 512 KiB。新客户端附带 X-MyChat-Actor 和 X-MyChat-Prefs，版本冲突返回 409，重新读取合并后提交。成功后通知其他设备 |
| POST ack | `{actor,acks:[{chat,delivered,read}]}` | 每批最多 100 个会话，进度按会话内从头计数，只增不减 |
| POST readPrivacy | `{enabled}` | 开启后对其他成员隐藏本人的已读进度 |
| POST privacy | `{actor,presence,strangers}` | 在线范围 `members`（原有范围）、`friends`、`hidden`；陌生人策略 `requests`（原有行为）、`silent`（清除并拒收验证文字）、`deny`（清空并拒收申请）。快照的 `privacy` 仅本人可见 |
| POST exportData | `{actor,password,code?}` | 返回本人数据 JSON，不含密码、令牌、私钥或文件实体；`preferencesJson` 保留偏好原文 |
| POST deleteAccount | `{actor,password,code?}` | 申请注销，返回 `{deleteAfter}`（Unix 毫秒）。冷静期内 `state` 只返回该对象，其他设备退出，重新登录不会自动撤销 |
| POST cancelDeletion | `{password,code?}` | 7 天内登录后撤销。上述敏感操作开启两步验证时均需新的动态验证码 |
| POST chat | `{members,name?}` | 自动加入自己。重复的单聊和个人会话返回已有 `{id}`，群聊可重建 |
| POST edit | `{chat,name?,add?}` | 修改群名称或追加成员，返回 `{id}`，群名称至多 120 字 |
| POST group | `{chat,kind,id?,text?}` | 群主操作 `notice`、`transfer`、`remove`、`dissolve` 或普通成员 `leave` |
| POST groupCode | `{chat,kind?}` | 群主读取或创建 7 天群邀请，`reset` 重置，`revoke` 停用 |
| POST previewCode / joinCode | `{id}` | 凭邀请密钥预览群资料或确认加入。群邀请密钥不出现在消息快照中 |
| POST forwardBatch | `{chat,id,ids,merge?}` | 从源会话 chat 向目标会话 id 按原序转发最多 30 条普通消息。`merge:true` 生成一条 `bundle`，含昵称、时间、内容及附件引用。返回 `{count}`（写入目标的消息数） |
| POST react | `{chat,id,text}` | 设置或切换表情回应 |
| POST poll | `{chat,text,options}` | 群内实名单选，主题 1 至 100 字、2 至 8 个不同选项，每项 1 至 60 字 |
| POST vote | `{chat,id,amount}` | 选项编号从 1 开始，每人 1 票 |
| POST closePoll | `{chat,id}` | 群主或发起人关闭投票 |
| POST send | `{chat,text?,kind?,file?,reply?,alsoReply?,actor?,id?,burnAfterRead?,destroyAfter?}` | 返回 `{id}`。引用时 `reply` 是第一条原消息 ID，`alsoReply` 为可选的其余 ID 数组（最多 29 条）。所有引用必须互不重复、属于同一会话且未撤回、未过期、非加密、非限时。重试时引用、顺序和销毁策略须不变 |
| POST revoke | `{chat,id}` | 仅能撤回自己的普通消息，不含交易和投票 |
| POST editMessage | `{chat,id,text,revision}` | 仅本人普通文字。revision 为编辑前的编辑次数，初始 0，冲突返回 409，最多编辑 20 次 |
| POST schedule / remind | `{chat,due,text}` / `{chat,due,id}` | 定时文字 / 提醒查看原消息。due 为未来一年内的 Unix 毫秒；每账号最多 100 个任务，返回任务 `{id}` |
| POST cancelTask | `{id}` | 取消本人的任务或清除已到期的提醒 |
| POST retention | `{chat,seconds}` | 本人在该会话新发消息的保留时间，10–31536000 秒；0 表示永久 |
| POST meme | `{actor,file,enabled}` | 将本人上传的图片加入或移出本账号的共享图库 |
| POST upload | multipart/form-data，首个字段为 `file` | 单文件最多 10 MiB，返回 `{id,name,size,kind}` |
| GET files | 无 | `{files,used,quota,reclaimable}`，列出本人上传或可见消息中的附件；容量单位为字节 |
| GET file/&lt;id&gt; | 可选 `?download=1` 或 `?preview=1` | 上传者、消息接收者及有权限查看关联公开资料或动态的用户可读。常规下载支持 Range 与 HEAD；预览返回 PDF 或 DOCX、XLSX、PPTX 的 `{text}`。Office 预览可附加 `&lang=en` 使用英文工作表、幻灯片标题和截断提示；默认中文，不翻译文档内容。 |
| POST fileBatch | `{ids}` | 按选择顺序打包为 ZIP，1 至 100 个不同文件，合计最多 100 MiB |
| POST fileCleanup | `{ids}` | 永久删除本人未被引用的附件，1 至 100 个不同文件；仍在使用返回 409，否则返回 `{freed}` |
| POST post | `{text,files,topics?,audience?,due?}` | 发布或定时发布动态，最多 9 张图片或 1 个短视频，返回 `{id}` |
| POST favoritePost | `{id,enabled}` | 收藏或取消收藏可见动态 |
| POST cancelPost | `{id}` | 取消本人尚未发布的定时动态 |
| POST like | `{id}` | 切换点赞状态 |
| POST comment | `{id,text}` | 添加评论 |
| POST removePost | `{id}` | 仅能删除自己的动态 |

文本、评论和动态内容每条至多 16,000 字。站点最多 500 个账号。建议在小范围内使用，完整快照和磁盘写入开销会随聊天记录增加。

单聊和群聊的独立普通文字可指定 `burnAfterRead`（原收件人全部已读后起算）或 `destroyAfter`（发送时起算），二选一，整数 10–31536000 秒。退群不再计入，后加入者只收到过期占位。`expiresAt` 为服务端计算的最早销毁时间，`serverTime` 为快照生成时间，单位均为 Unix 毫秒。限时文字不允许编辑、转发或被引用。

## 管理后台接口

以下路由仅在 `MYCHAT_ADMIN_USER_IDS` 启用后开放，使用普通会话 Cookie 和服务端角色授权。未启用返回 404，未登录返回 401，无权限返回 403。管理写操作沿用 `X-MyChat-Client: 1` 和同源检查。环境变量中的 `admin` 拥有全部权限；`monitor` 仅读状态和历史；`moderator` 还可读用户列表、配额和角色并管理普通账号。管理时间字段使用 ISO 8601。

| 请求 | 请求体或参数 | 返回值及行为 |
| --- | --- | --- |
| GET `/admin/` | 无 | 已授权的后台页面。 |
| GET `/api/admin/status` | 无 | `status`（`ok`、`maintenance` 或 `storage-write-stopped`）、`version`、`role`、`alerts`、`runtime`、`traffic` 和 `application`。 |
| GET `/api/admin/history` | 无 | 每分钟采样，最近 24 小时的 CPU、内存、磁盘、请求、异常数和告警 |
| GET、POST `/api/admin/settings` | 读取或部分更新 | `registrationEnabled`、`inviteRequired`、`maintenance`、`announcement`、`defaultQuotaBytes`、`cpuAlertPercent`、`diskFreeAlertPercent` |
| GET `/api/admin/access` | 无 | 用户 ID、角色、存储用量、有效配额、是否继承默认值 |
| POST `/api/admin/users/access` | `{id,role?,quotaBytes?,inheritQuota?}` | `user`、`moderator` 或 `monitor`；0 不限制个人字节数，`inheritQuota:true` 恢复默认配额 |
| GET、POST `/api/admin/invitations` | 列出或传 `{uses,hours}` 创建 | 使用次数 1–500，有效时间 1–720 小时；仅创建时返回明文 `code` |
| POST `/api/admin/invitations/revoke` | `{id}` | 撤销指定邀请码 |
| GET `/api/admin/audit` | 无 | 最近 500 条管理事件，按时间倒序 |
| GET `/api/admin/users` | 无 | 注册用户的 `id`、`handle`、`name`、`blocked`、`administrator`、`online` 和 `activeSessions`。不返回凭据、会话令牌或设备明细。 |
| POST `/api/admin/users/action` | `{id,action}`；操作为 `disable`、`enable` 或 `signout` | 返回更新后的用户。停用同时撤销已有会话并禁止登录；启用不会恢复旧会话；强制退出不影响账号下次登录。未知用户返回 404，管理员账号受保护，返回 403。 |

`storage-write-stopped` 表示服务仍在运行，但已停止数据库写入。快照写入失败时会进入此状态；应检查存储并重启服务。此字段不主动试写，也不改变公开的 `/healthz`。

进程指标与应用计数最多缓存约 15 秒。进程 CPU 按两次采样间的使用时间和可用逻辑处理器数计算；磁盘容量取自数据目录实际所在文件系统，跟随目录链接。无法读取容量时省略 `diskTotalBytes` 和 `diskAvailableBytes`，不影响其他指标。HTTP 平均请求耗时不含 `/api/state`、`/api/relay`、`/api/meeting` 或已取消的请求；没有有效样本时不返回 `averageRequestMs`。近期在线按聊天活动计算，不等于持有会话。消息包括当前保留的撤回记录，撤回单列为 `revoked`。附件统计 SQLite 中登记的唯一文件与存储字节，不计临时上传或重复引用。

参见 [本地管理接口示例](server/admin.http)。

## AI 助手与语音转文字

两项服务独立配置、默认关闭。仅 `admin` 可在管理后台的「AI 服务」或 `/api/admin/ai` 设置。所有写请求使用登录 Cookie、JSON 和 `X-MyChat-Client: 1`。

- `GET /api/admin/ai` 返回 `{chat,transcription}`，各含 `{enabled,endpoint,model,hasKey}`。`POST /api/admin/ai` 一次保存一项 `{service:"chat"|"transcription",enabled,endpoint,model,key?,clearKey?}`，返回同样的脱敏配置。密钥留空保留，更换地址不继承原密钥；`enabled:false,clearKey:true` 清除。启用时三项均必填。
- 地址须为可信 OpenAI 兼容完整 HTTPS URL（例如 `https://api.openai.com/v1/chat/completions` 和 `https://api.openai.com/v1/audio/transcriptions`），不允许用户信息、查询串、片段或重定向。本地开发模式还可使用 HTTP 回环地址 `127.0.0.1` 或 `[::1]`。密钥通过 Bearer 认证发往对应服务，保存在数据目录私有文件 `ai-*.key`，不进入 SQLite、旧版导出、页面或审计日志。应限制目录及备份权限；仅恢复数据库后需重新配置密钥。
- 登录后 `GET /api/ai` 返回 `{chat,transcription}`，各为 `{enabled:false}` 或 `{enabled:true,origin,revision}`。客户端先显示待发送内容和服务来源，用户每次明确确认后才 `POST /api/ai`。必传 `{task,confirmed:true,providerRevision}`，`providerRevision` 取对应服务的 `revision`；配置改变需重新确认。返回 `{text}`，不自动发消息、不保存 AI 请求和结果。第三方服务可能保留数据，应先征得相关人员同意。

| `task` | 额外字段 | 发送范围 |
| --- | --- | --- |
| `assistant` 对话助手、`minutes` 会议纪要 | `language,text` | 仅本次核对的文字。`window.mychatMeetingMinutes(text)` 打开可编辑预览，仍需用户确认，不自动读取录音。 |
| `unread` 未读摘要、`highlights` 群聊重点、`reply` 智能回复、`translate` 翻译 | `language,chat,selected:[{id,revision}]` | 同一会话 1–50 条普通文字。消息 `revision` 为 `revisions` 长度（未编辑为 0）。摘要仅限他人未读消息，群聊重点仅限群聊。 |
| `transcribe` 语音转文字 | `chat,selected:[{id,revision}]` | 一条可读的语音消息（最多 25 MiB），以通用文件名上传 `multipart/form-data` 的 `model`、`file`。 |

`language` 指定输出语言：`zh-CN`、`zh-TW`、`en`、`ja`、`ko`、`fr`、`de`、`es`、`pt`、`ru` 或 `ar`。实际翻译能力取决于所配置的模型。

文字输入合计最多 32,000 字。对话服务只收到任务指令和本次文字，按消息顺序拼接，不附加引用、作者资料、历史版本或其他上下文。服务端核验成员资格、消息版本及种类，拒绝加密、撤回、过期、限时（`expiresAt`、`burnAfterRead`、`destroyAfter`）消息；混选则整次拒绝。每账号每分钟最多 12 次，全站最多 4 个并发，超时 60 秒。未确认或参数无效返回 400，消息无权限或已变化 403，服务配置变更 409，繁忙 429，上游失败 502，未启用 503。

独立验证：`node --test tests/api/ai.cjs`。默认沿用 `scripts/test.sh` 的 `build/cloud-local`，可用 `MYCHAT_AI_TEST_BIN` 指向专用二进制，设置 `MYCHAT_AI_BROWSER=1` 和 `BROWSER_BIN` 追加浏览器确认流程。测试只连接本机模拟服务。

## 重试和增量同步

- 发送时使用当前账号 ID 作为 `actor`，同一会话的每次新发送生成独立 UUID 作为 `id`，重试复用原编号和内容。上传时通过 `X-MyChat-Actor` 和 `X-MyChat-Request` 提供账号 ID 和请求 UUID。
- 1.5.0 客户端可携带 `since` 和 `epoch` 请求变化消息。存在 `deltaCount` 时按消息 ID 合并，合并后总数不符则请求完整快照，进程标识改变后全量初始化。`prefsTag` 用于检测偏好写入冲突。
- `chats[].receipts` 按成员 ID 索引已送达和已读进度。隐藏已读时，仅本人各端能同步自己的已读进度。

## 快照字段

- `version` 是服务版本计数，`me` 是当前账号 ID。
- `users[]` 包含 `{id,name,handle,avatar,bio?,gender?,region?,online,callable}`。连续 45 秒以上没有有效请求的用户会被标记为离线。只有在线且声明支持通话的用户才会显示为可呼叫。
- `chats[]` 包含 `{id,name,members,messages,leader?,notice?}`。存在 leader 的会话为群聊。其余会话成员数量为 1 表示文件传输助手，为 2 表示单聊。
- `messages[]` 包含 `{id,from,at,text,kind,file?,name?,size?,reply?,alsoReply?,revoked?,mentions?,reactions?,poll?,revisions?,bundle?,expiresAt?,expired?}`，类型为 `text`、`image`、`voice`、`video`、`file`、`poll`、`points`、`sealed` 或 `bundle`。`revisions[]` 记录编辑时间和替换前的文字；到期后只保留带 `expired` 和 `revoked` 的占位记录。群内文本按 @账号 提取提醒成员 ID，回应和实名投票按用户 ID 索引。
- `messageTasks[]`、`retention`（按会话 ID）和 `memeFiles[]`（图片 ID、文件名）仅属于当前账号。提醒任务的 `reminder` 为消息 ID；定时发送的 `reminder` 为空字符串。成功投递即移除，账号或会话失效时保留 `error`。
- `posts[]` 包含 `{id,from,at,text,files,video?,topics,audience?,favorite,likes,comments}`。评论字段为 `{from,at,text}`，点赞列表保存账号 ID。`scheduledPosts[]` 仅包含本人的待发布动态，附 `due`，无 `favorite`。详见「朋友圈」。
- `prefs` 仅返回当前用户的偏好。
- `signals[]` 是发给当前用户的最近 64 条通话信令，每条保留至多 60 秒，包含 `{from,call,type,data,seq}`。服务端从会话凭据确认发送人。读取不会移除信令，客户端按递增的 `seq` 去重，初次加载时跳过已有信令。

## 站内积分

`wallet` 仅包含当前账号的可用积分 `balance`、初始积分 `welcome` 和按消息 ID 索引的 `orders`。积分使用整数。服务根据已提交订单计算可用余额，订单与聊天消息一并持久化。未领取的红包对收件人隐藏总额和领取明细。

创建订单时，`actor` 必须是当前会话账号，`id` 使用 16–64 位随机请求编号（如 UUID），同一用户重试时复用原编号和参数。`amount` 是总积分，`count` 是份数，`text` 最多 60 字。`transfer` 和 `request` 用于好友单聊，份数为 1。`red` 为等额红包，`lucky` 为群聊拼手气红包。红包份数不能超过发送时的其他会话成员数，每份至少 1 积分。

结算时使用服务器返回的订单 ID。收件人通过 `collect` 领取转账或红包，使用 `pay` 确认收款请求的支付。`decline` 可退回转账或拒绝收款请求。发起方可用 `cancel` 取消待支付的收款请求。服务器校验身份、成员资格、余额、状态和有效期。转账和红包未领取部分在发出 24 小时后释放。积分不可兑换为真实资金。

## 一对一通话

使用时双方都要处于在线状态并声明可通话。发起方生成独立的 `call` ID，可包含字母、数字、连字符与下划线，长度 1 至 128。第一条消息应为 `invite`，目标 `to` 为另一个账号的 ID。此后只有这两个账号可互相发送该通话的信令。数据字段 `data` 接受 JSON 对象。

被叫方通过 `accept` 接听后可持续通话。双方通过 `offer`、`answer` 和 `ice` 协商 WebRTC 连接，接听前可使用 `reject` 或 `busy`，接听后使用 `end` 结束。终止信令的 `data.reason` 可区分主动取消、设备问题、超时、离开和网络中断。未接听的邀请在 60 秒后失效。每个账号最多同时发起 4 个通话，服务的信令数据共用 16 MiB 内存限额。信令不会写入聊天数据库，服务重启时会清除。浏览器通常要求安全上下文才能启用麦克风和摄像头。

云端支持通话中继。双方在 `invite` 和 `accept` 的 `data.key` 中发送本次通话的 P-256 公钥（JWK）。接听后任一方可发送 `relay` 信令，双方再用同源登录 Cookie 连接 `wss://站点域名/api/relay?call=通话编号`。每方限一个连接，仅允许发起和接听时使用的登录会话。客户端以 ECDH 派生 AES-GCM 密钥。二进制包由 12 字节方向与计数器 IV、密文和 16 字节认证标签组成，附加认证数据为通话编号。密文中首字节表示心跳、音频、视频或摄像头关闭。每包上限 96 KiB。服务端不保存媒体。密钥交换依赖站点信令，未提供独立的双方身份核验。

## 1.5.0 可选功能

- `POST security` 返回当前账号的两步验证状态、剩余恢复码数量和可见成员的公钥。`registerKey` 注册账号公钥。`securitySetup` 与 `setOTP` 完成验证器绑定，`disableOTP` 停用，`recoveryCodes` 更换恢复码。这些设置操作要求当前密码。启用后还需有效动态验证码。
- `POST login` 的 `code` 可提交动态验证码或一次性恢复码。`POST reset` 接受 `handle`、`password`（新密码）和 `recovery`（恢复码）。
- `POST send` 支持 `kind=sealed`，发送时需提供 `actor`、`id` 和与当前成员列表完全一致的 `audience`。`text` 或名为 `message.pgp` 的附件存放 OpenPGP 密文。服务不负责解密或核验消息签名。
- `POST upload` 可附带 `X-Upload-Total` 和 `X-Upload-Offset`，每片最多 1 MiB，重试必须复用上传编号。返回下一片的 `offset` 或完整文件信息。
- `POST pushConfig`、`subscribe` 和 `unsubscribe` 管理当前登录会话的 Web Push 订阅。`GET meeting?chat=群编号` 升级 WebSocket，要求登录、同源和有效群成员身份。

## 朋友圈

`POST post` 示例：`{"text":"周末散步 #春天","files":[],"topics":["随手拍"],"audience":["好友 UID"]}`。文字和附件不能同时为空。先通过 `upload` 上传附件，每个最多 10 MiB；`files` 传不同的图片 ID（至多 9 张）或单个短视频 ID，不可混排。服务端按实际识别的文件类型校验，视频动态另返回 `video`，值与 `files[0]` 相同。指定名单或定时发布时只允许本人上传的附件。

- **可见范围**：省略 `audience` 时所有好友可见（包括以后添加的好友，兼容旧动态）。`[]` 表示仅自己；非空时必须为不同的当前好友 UID，不能含本人。网页可按联系人标签批量选人，提交的是当时确认的名单，后续改标签不会改变权限。作者始终可见；其他人需同时仍是好友且符合名单。只有作者能看到名单。
- **定时发布**：`due` 为未来 365 天内的 Unix 毫秒时间戳，每人最多 100 条待发布动态。仅作者能在 `state.scheduledPosts` 查看，使用 `cancelPost` 取消。服务约每 5 秒检查一次，重启后补发已到期的动态；维护限制、账号禁用或等待注销期间暂停。发布后 `due` 移除，`at` 为计划时间，改用 `removePost` 删除。
- **话题、主页和相册**：`topics` 最多 5 个，每个 1–30 字，不含空白和井号；也会从正文开头或空白后的 `#话题` 自动补足、去重。网页仅使用 `state.posts` 中已获授权的动态按话题或作者筛选，个人相册按本地年月、日期倒序展示图片和视频。
- **收藏与互动**：`favoritePost` 的 `enabled` 为布尔值；`state.posts[].favorite` 仅表示本人是否收藏。收藏不复制内容也不授予额外权限，动态删除或不再可见后即不再返回。点赞、评论、收藏、附件读取（含预览、Range 和批量下载）均由服务端校验权限。仅通过名单获得的附件读取权限不能用于转发到聊天、另发动态或设置头像；同一文件若已通过其他聊天、头像或其他动态分享，原有独立授权仍有效。
