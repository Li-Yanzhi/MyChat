# MyChat

可自行部署的聊天应用，包含 Rust 服务端、网页版、macOS 和 Windows 客户端。支持好友与群聊、二维码、文件、音视频通话、群投票和虚拟积分红包。积分不涉及真实支付。

**1.7.0** 的网页版、macOS 和 Windows 共用聊天、文件中心和个性化设置。1.6.0 起，桌面客户端会在后台下载并验证新版，完成后提示「重启并更新」。更早版本需先手动升级一次。

1.5.0 新增 SQLite、离线待发队列、送达与已读回执、多设备草稿同步、两步验证、可选加密消息、加密备份和群会议。请先了解 [加密与账号安全](PRIVACY.md)。升级前请阅读 [迁移与恢复](STORAGE.md)。另见 [开发计划](TODO.md)。

## 界面语言 / Language

官网、下载与部署页面、网页版、桌面聊天和管理后台支持中文和 English。首次使用时跟随浏览器或系统语言，无法匹配时显示中文。可从网站导航、登录页、聊天「更多 → 设置 → 语言」或后台顶部切换。页面会刷新，选择保存在当前站点的浏览器或桌面 WebView 内，不同步到其他设备。Windows、macOS 的原生菜单、安装程序和系统权限提示独立跟随系统语言。

MyChat supports English and Chinese. Choose a language in the site header, on the sign-in page, in **More → Settings → Language**, or in the admin console. Choose **System** to follow your browser again. Messages, names, files and other user content are not translated.

添加语言时，在 [i18n.js](clients/web/src/shell/i18n.js) 的 `languages` 中登记语言标签和显示名。参考 `en-*.js` 在对应页面加载词典，通过 `MyChatI18n.add` 注册译文。静态页面用 `data-i18n-static` 标记固定内容，动态文案使用 `tr('中文 {0}', value)`，用编号占位符调整语序。插入 HTML 前仍需转义用户输入；不要翻译协议字段、持久化键或用户内容。缺失词条保留中文。同步补充 [通知文案](clients/web/public/notify-worker.js)、[Windows 资源](clients/desktop/windows/NativeStrings.resx) 和 [macOS 语言包](clients/desktop/macos/en.lproj)，重新构建服务端及客户端即可。

## 1.7.0 使用指南

- **隐私与账号**：在「更多 → 设置 → 隐私设置中心」设置在线范围、管理陌生人消息、查看登录安全选项、导出个人数据或申请注销。聊天工具栏沙漏可发送阅后即焚或定时销毁文字。请先了解[范围、冷静期和清理限制](PRIVACY.md)。
- **朋友圈**：发布图文或短视频时可加话题、选择可见好友或设定发布时间。通过作者资料浏览主页、时间轴与相册，收藏仅本人可见。详见[朋友圈规则](API.md#朋友圈)。
- **AI 助手**：管理员分别[配置对话和语音转文字服务](API.md#ai-助手与语音转文字)后，点击聊天工具栏的星形按钮，或右键未读会话选择摘要。逐次核对内容和目标服务后再发送，不会自动读取全部聊天记录。
- **聊天**：点消息旁的「…」或右键，编辑自己的普通文字、查看编辑记录、设置稍后提醒或展开楼中楼讨论。回复也会出现在主聊天中。语音旁的倍速按钮可在 0.75× 至 2× 间切换。
- **选择消息**：点击文字气泡、工具栏的「选择消息」或消息菜单的「多选」。继续点按可勾选或取消，`Shift` 点击可连续选择。按住鼠标左键从聊天空白处拖框，或从文字气泡拖出其上下边界，靠近上下边缘会自动滚动；按住 `Ctrl` / `⌘` 拖框可追加选择。按 `Esc` 或「取消」退出，不清空草稿。
- **批量操作**：多选后按 `Ctrl+C`（macOS 为 `⌘C`）按聊天顺序复制纯文本，消息之间换行，附件显示名称或类型，加密和限时消息仅显示占位提示。底部可以单条或逐条转发、合并转发、引用回复和删除。转发和引用按原聊天顺序，每次最多 30 条。合并记录保留昵称、时间及附件，不包含编辑历史。加密消息不可转发或引用，投票、积分和已合并的记录不可再转发。删除只同步到自己账号的设备，不会为其他人撤回、删除附件或取消交易。
- **查找**：左侧搜索框跨会话查找文字、文件名和合并记录，在本机使用浏览器的中文分词能力匹配多个关键词，不搜索密文。聊天工具栏的历史按钮可按日期、发送人、附件类型组合筛选。「未读会话」跳到首条未读，右键单个会话也可跳转。
- **定时任务**：工具栏时钟用于定时发送普通文字。服务器每 5 秒检查一次，停服或维护期间的任务会在恢复后处理。发送时以当时的会话成员为准。「设置 → 定时发送与稍后提醒」可以查看、取消任务。提醒在客户端内显示，离线时下次打开可见。
- **消息保留**：在「聊天信息」中设置本人之后发送的消息保留时间，默认永久。到期后服务端用过期标记替换原文和编辑历史，保留回执顺序。不影响交易、投票、已转发或收藏的副本、下载、备份及附件文件。
- **文件中心**：通过侧栏文件夹浏览图片、视频、文档、音频和其他附件，可上传到个人空间、批量打包下载或查看传输任务。PDF 使用浏览器内置阅读器；DOCX、XLSX、PPTX 提供站内文字预览，不保留原排版，不上传到外部转换服务。旧版二进制 Office 文件请下载打开。传输面板显示当前页面的近期记录及本机待发附件。收藏可按收藏夹和标签筛选。
- **空间清理**：个人空间只允许删除本人上传且没有被聊天、动态、头像、本人收藏或同步图库引用的附件。永久删除前，请确认其他设备没有待发送的副本。单文件上限 10 MiB，默认每人 50 MiB、最多 1000 个文件，站点附件总量上限 350 MiB。
- **外观与操作**：在设置中选择主题色、背景、字号和消息密度。右键会话或在聊天信息中设置分组。对话框支持键盘导航和返回焦点，界面跟随系统减少动态效果。标题栏可打开独立聊天窗口。Windows 使用 `Ctrl+Alt`、macOS 使用 `⌘+⌥`，配合 `M` 聚焦、`F` 搜索、`J` 截图、`O` 打开独立窗口。全局快捷键需要桌面端运行且按键未被占用；网页仅在页面内响应，独立窗口需允许弹窗。

## 发送 Meme

在单聊或群聊中点开笑脸，选择 **Meme**，点击图片即可发送。点「＋ 添加」可一次导入多张 PNG、JPG、WebP 或 GIF，每张最多 10 MB。点「管理」可移除自定义图片。

添加的图片默认仅保存在本机，清除站点数据会移除本机图库。选择「同步本机图库」并确认后，成功上传的图片改为使用账号共享图库，占用个人配额；后续新增图片需再次同步。从共享图库移除会同步到其他设备，不会撤回已发消息。

内置 10 张原创猫咪梗图，灵感来自 [Imgflip 热门模板](https://imgflip.com/memetemplates)，包括 This Is Fine、Absolute Cinema、Two Buttons、Drake Hotline Bling、Disaster Girl、Trade Offer、Change My Mind、Left Exit 12 Off Ramp、Is This A Pigeon 和 Epic Handshake。

![Meme 图库](docs/screenshots/memes.png)

## 界面预览

以下截图使用虚构账号和示例消息。点击图片可查看原图。

[![群聊中查看集合公告、周末目的地投票和已读回执](docs/screenshots/group.png)](docs/screenshots/group.png)

| 好友聊天 | 通讯录 |
| --- | --- |
| [![好友分享海边日落图片并用爱心回应](docs/screenshots/chat.png)](docs/screenshots/chat.png) | [![按标签查找好友并查看个人资料](docs/screenshots/contacts.png)](docs/screenshots/contacts.png) |

| 朋友圈 | 登录与下载 |
| --- | --- |
| [![朋友圈里的图文动态、点赞与评论](docs/screenshots/moments.png)](docs/screenshots/moments.png) | [![账号登录、注册和 Windows 与 macOS 客户端下载入口](docs/screenshots/welcome.png)](docs/screenshots/welcome.png) |

## 本机试用

安装稳定版 Rust（含 Cargo）、C 编译工具链（用于编译内嵌 SQLite）和 Node.js 22.13+（含 npm）。在 Windows PowerShell、Linux 或 macOS 的项目根目录运行：

```sh
npm ci
cargo run --release --locked --manifest-path server/Cargo.toml -- -data "$PWD/data"
```

打开 [本机首页](http://127.0.0.1:8080)，选择「登录网页版」后即可注册。访客可在首页查看功能介绍，前往 [客户端下载](http://127.0.0.1:8080/download) 或 [自行部署](http://127.0.0.1:8080/deploy)。`/login` 直接进入网页版，已登录用户和桌面端访问 `/` 仍直接进入应用。

网页和二维码组件在编译时嵌入服务端，扫码仍在浏览器本地进行。修改网页后需重新构建。已有实例请先停服备份，用 [迁移检查](STORAGE.md) 验证原数据目录的副本，不需要转换已有 SQLite 表。

运行 `scripts/test.sh`（Bash）验证服务端。`scripts/test.sh --ui` 还会运行 Playwright 测试，需安装 Chromium（`npx playwright install chromium`）或设置 `BROWSER_BIN`。CI 还会用切换前的 Go 服务端验证 SQLite 升级、写入和导出回读；本地可设置 `MYCHAT_LEGACY_BIN` 指向编译好的旧服务端来运行同一验证。npm lockfile 不固定软件源地址，使用环境中配置的 npm registry。

## 源码布局

| 目录 | 职责 |
| --- | --- |
| [clients/web](clients/web) | 网页。`src/shell` 是公共界面和启动逻辑，`src/features` 按功能归类，`src/platform` 是桌面桥接；`public` 存放 HTML、静态素材、Service Worker 和第三方发行文件。构建时保留 `/app.js`、`/style.css` 等既有 URL，`src` 下的脚本和样式应使用唯一文件名。 |
| [clients/admin](clients/admin) | 独立的后台界面，与聊天客户端一起嵌入服务端。 |
| [clients/desktop](clients/desktop) | macOS 和 Windows 原生壳、系统集成与更新，连接同一个站点，不各自维护一套网页。 |
| [server](server) | Rust 工程，使用 Tokio 和 Axum。`src/main.rs`、`http.rs` 和 `sync.rs` 负责启动、HTTP 与同步，`admin.rs` 负责后台和监控，`storage.rs` 负责 SQLite、迁移和导出，其余模块按功能组织。 |
| [tests](tests) | `api` 为服务端回归，`e2e` 为浏览器端到端测试，`desktop/macos` 为原生测试和夹具。 |
| [deploy](deploy) / [scripts](scripts) | 部署配置与构建、验证、发布入口。 |

新增 iOS 或 Android 客户端时，可在 `clients` 下独立组织，并使用现有 [HTTP/WebSocket 协议](API.md)。客户端功能目录不等于插件接口；需要第三方插件时，应先定义可用能力、权限和版本兼容规则。

服务端目录是代码归属，不是独立进程或服务。当前 SQLite 和附件目录仍由单进程独占，长轮询版本、在线状态和媒体连接也保存在进程内。部署多实例前，应先明确数据与附件的共享方式、跨实例事件和连接路由；缓存不能替代数据库和写入一致性。

## 部署到自己的 Linux 服务器

1. 将自己的域名解析到服务器，开放 TCP 80 和 443，安装 [Caddy](https://caddyserver.com/docs/install)。将下面两处 `chat.example.com` 换成你的域名。
2. 在与服务器架构和 glibc 兼容的 Linux 上运行 `scripts/build-server.sh` 生成单文件服务端 `build/publish/mychat`。交叉编译需先安装目标 Rust 标准库、C 交叉编译器并配置 Cargo 链接器，再指定 `RID=linux-x64` 或 `RID=linux-arm64`。部署端不需要安装 Rust、.NET 或 Node.js。
3. 以普通用户运行以下命令，保持服务运行。长期使用可参考 [systemd 示例](deploy/systemd/mychat.service)，将二进制安装到 `/usr/local/bin/mychat` 并修改示例中的域名。

```sh
MYCHAT_HOST=chat.example.com ./build/publish/mychat -data "$HOME/mychat-data"
```

4. 在 `/etc/caddy/Caddyfile` 添加站点并执行 `sudo systemctl reload caddy`。Caddy 负责 HTTPS 和 WebSocket 转发。

```caddyfile
chat.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

访问 `https://chat.example.com/healthz` 检查状态，再打开首页注册。`MYCHAT_HOST` 只填域名。服务默认只监听 `127.0.0.1`，默认端口为 8080，可用 `PORT` 修改。

要使用 systemd，先停止手动运行的进程，编辑 [mychat.service](deploy/systemd/mychat.service) 中的域名，再执行以下命令。全新实例的数据存放在 `/var/lib/mychat`。

```sh
sudo install -m 755 build/publish/mychat /usr/local/bin/mychat
sudo install -m 644 deploy/systemd/mychat.service /etc/systemd/system/mychat.service
sudo systemctl daemon-reload
sudo systemctl enable --now mychat
```

### 容器与 Azure App Service

当反向代理或启动探针通过容器网络访问服务时，在 App Service 的应用设置中添加 `MYCHAT_BIND_ALL=1`，或在启动服务的脚本中先执行 `export MYCHAT_BIND_ALL=1`。服务会监听 `0.0.0.0`；未设置或设为 `0` 时仍只监听回环地址。本机使用 Caddy 的部署不需要开启此设置。

继续让 App Service 处理 HTTPS，保留原来的 `PORT`（未设置时为 8080）、`MYCHAT_HOST`、`MYCHAT_SNAPSHOT` 和 `-data` 参数。发布前从容器网络验证 `/healthz` 可达。不需要为监听地址变更迁移数据。

### GitHub Actions 持续部署（Azure Linux App Service）

[工作流](.github/workflows/server.yml) 对 PR 仅执行回归测试。推送 `main` 或从 **Actions → Server regressions → Run workflow** 选择 `main` 时，测试通过后构建 Linux x64 服务端、Windows x64 和 macOS arm64 客户端。两端的更新签名和版本核对通过后，统一发布 `mychat.zip`，再从公网校验健康状态、版本、页面以及全部下载文件。缺少发布配置会明确失败，不会跳过部署并显示成功。

**首次启用前**，在 GitHub 的 Settings → Environments 新建 `production`，只允许 `main` 部署，按需设置审批。为 Azure 应用或托管身份建立 GitHub OIDC 联合凭据（issuer `https://token.actions.githubusercontent.com`、audience `api://AzureADTokenExchange`、subject `repo:Li-Yanzhi/MyChat:environment:production`，fork 需换成自己的仓库）。仅在目标 Web App 范围授予 Website Contributor 或等价的最小权限。配置以下环境变量和机密：

| GitHub production 配置 | 值 |
| --- | --- |
| Variables `AZURE_CLIENT_ID`、`AZURE_TENANT_ID`、`AZURE_SUBSCRIPTION_ID` | OIDC 身份和目标订阅 |
| Variables `AZURE_RESOURCE_GROUP`、`AZURE_WEBAPP_NAME` | 已有资源组和 Linux Web App 名称，不是 URL |
| Variable `MYCHAT_HOST` | 绑定在该应用上的小写 HTTPS 域名，例如 `mychat.app-lab.net` |
| Variable `MYCHAT_UPDATE_PUBLIC_SHA256` | 已发布客户端信任的 RSA 公钥指纹，小写十六进制，计算方法见下方 |
| **Secret** `MYCHAT_SIGNING_KEY_PEM` | 原桌面更新私钥的完整多行 PEM，仅通过受保护环境配置，不能使用新密钥替代 |

在保管原签名密钥的设备上计算指纹，只复制输出的摘要。这里的签名用于 MyChat 自动更新，不包含 Apple 公证或 Windows Authenticode 签名。

```sh
openssl rsa -in ~/.config/mychat-release/update.pem -RSAPublicKey_out -outform DER | shasum -a 256
```

**首次切换需安排维护窗口**：检查已保留旧程序、下载包和启动配置，停写并备份完整数据，按 [迁移演练](STORAGE.md) 验证副本。使用单实例、支持 Run From Package 和 Bash 启动命令的 Linux x64 App Service。更改启动命令和挂载方式可能使旧程序暂时不可用，建议先生成并核对工作流保留的 `mychat-<提交哈希>` 发布包，再切换配置并重跑部署任务。

- App Service 设置 `WEBSITE_RUN_FROM_PACKAGE=1`，关闭远程构建。启动命令必须为 `bash /home/site/wwwroot/start.sh`。
- `MYCHAT_DATA` 指向原 `-data` 使用的持久化绝对路径，必须位于 `/home/` 下、`/home/site/wwwroot` 外，含现有 `mychat.sqlite` 或 `chat.json`。请勿指向空目录。保留原 `MYCHAT_HOST`（与 GitHub 一致）、`PORT`、`MYCHAT_SNAPSHOT` 等设置。共享挂载的数据请遵循 [单实例快照说明](STORAGE.md#可选单实例快照)。
- [启动脚本](deploy/appservice-start.sh) 为当前进程启用 `MYCHAT_BIND_ALL=1` 并从 ZIP 的 `downloads` 提供安装包，不删除旧下载目录，也不修改 Azure 应用设置。发布时只部署当前 `main` 最新提交；原生客户端有变更时需按下文同步提高版本号，否则已安装同版本的客户端不会自动升级。
- 如需回滚，在维护窗口停写、备份并确认存储兼容性后，使用之前验证过的 `mychat.zip` 重新部署；工作流将发布包保留 14 天。初次切换回旧程序还需恢复旧启动命令和挂载设置。不要直接覆盖线上数据或同时运行两个实例。

## 管理后台

后台默认关闭。启用时先注册并登录预定的管理员账号，随后在同一浏览器访问站点的 `/api/state`，复制响应中的 `me` 值（用户 ID，不是昵称或登录账号）。建议为管理员启用[两步验证](PRIVACY.md#两步验证)。

将 `MYCHAT_ADMIN_USER_IDS` 设置为该 ID，多个管理员用逗号分隔，然后重启服务。手动启动时设置同名环境变量；systemd 部署可用 `sudo systemctl edit mychat`，在覆盖配置的 `[Service]` 下添加 `Environment="MYCHAT_ADMIN_USER_IDS=替换成实际用户ID"`，然后重启 `mychat`。误填账号名、未知 ID 或已停用的账号会使启动失败，清空配置后可恢复不带后台的运行方式。

管理员登录聊天首页后访问同一站点的 `/admin/`。可搜索用户、启用或停用非管理员账号，也可撤销该用户的所有现有会话。停用不删除历史数据；启用后必须重新登录。成功的账号变更会写入服务日志。

管理员可关闭注册、要求限次限时邀请码、设置默认及个人存储配额、发布公开公告、启停维护模式，并授予监控员或用户管理员权限。管理审计保留最近 500 条。维护期间仅环境变量指定的管理员可正常访问。策略会持久化，重启时移除管理员配置不会自动退出维护；需恢复有效管理员 ID、重启后进入后台关闭维护。

看板每 15 秒刷新，展示版本、进程 CPU/内存、数据卷、请求和 5xx、用户与会话、消息及附件汇总。启用后台时，每分钟将当前实例的资源指标写入数据目录下的 `resource-history.json`，保留最近 24 小时，异常在看板和服务日志中提示。后台不提供聊天正文、文件名或附件内容。生产环境请通过 HTTPS 访问；公开的 `/healthz` 仍只返回基本健康状态。接口与统计口径见 [管理 API](API.md#管理后台接口)。

## 可选桌面端

在 Apple 芯片 Mac 上安装 Xcode 命令行工具、Python 3、OpenSSL 和 .NET SDK。使用与服务器一致的域名运行

```sh
export MYCHAT_HOST=chat.example.com
# 仅首次构建时生成签名密钥，后续发布复用同一密钥
python3 scripts/update-sign.py init
scripts/build-windows.sh
scripts/build-mac.sh
(cd dist && shasum -a 256 *.exe *.zip *.dmg > SHA256SUMS)
```

请安全备份 `~/.config/mychat-release/update.pem`，不要上传私钥。可在构建前通过 `MYCHAT_SIGNING_KEY` 指定各部署独立的私钥路径。发布桌面新版本时，需要同步更新 [服务端的 `DESKTOP_VERSION`](server/src/main.rs)、[macOS 版本](clients/desktop/macos/Info.plist)和 [Windows 客户端](clients/desktop/windows/MyChat.csproj)及[安装器](clients/desktop/windows/setup/Setup.csproj)的版本，再用同一把密钥重新打包。客户端会校验绑定版本号、文件名与包内容的 RSA-SHA256 签名。更换密钥需要用户手动安装一次。

将 `dist` 中的安装包、ZIP、两个 `.sig` 文件和校验清单复制到服务器独立目录，设置 `MYCHAT_DOWNLOADS` 为其绝对路径并重启服务，即可在 `/download` 和登录页提供下载。未配置时下载页提示使用网页版，不显示安装包链接。Windows 需要 .NET Framework 4.8 和 WebView2。自行分发时请处理代码签名和公证。

## 数据与限制

适合小规模单实例使用。注册默认开放，仅锁形入口单独加密正文和附件，普通消息未做端到端加密。数据目录包含账号、消息和附件，请限制访问、定期停服备份，勿放入公开目录或提交到 Git。示例 systemd 服务使用 `/var/lib/mychat`，与上面手动运行的目录不同。

## 独立视频会议 / LiveKit WebRTC SFU

原有群聊中的 9 人加密会议不变。登录后通过 **＋ → 视频会议** 创建独立会议或粘贴邀请，无需先建群。主持人可复制邀请链接、锁定入会、移出成员、结束全体。链接是入会凭据，任何持有者登录后均可使用，请私下分享。每人只允许一个席位，最多 50 人，主持人退出或控制连接失效会结束会议。房间、投票和实时字幕不写入聊天记录；会议控制状态在单实例内存中，重启失效。

1. 构建前运行 `npm ci`，再按上文构建 Rust 服务器。SDK、背景分割模型和 WASM 随程序嵌入，同源按需加载。未配置 `MYCHAT_LIVEKIT_URL` 时独立会议不可用，其余功能仍可用。
2. 单独部署 [LiveKit Server](https://docs.livekit.io/home/self-hosting/deployment/)，配置匹配的 API 密钥及 `room.max_participants: 50`，关闭自动录制、自动导出、第三方转写和不必要的机器人。为专用域名配置受信任的 TLS，反向代理 WebSocket、HTTPS 及 `/twirp/livekit.RoomService/*` 到 LiveKit；MyChat 的 `/api/sfu` 也须允许 WebSocket 升级。按实际配置放通 ICE UDP/TCP，跨 NAT 配置 TURN/TLS，并确认外网客户端能连通。勿把带访问令牌的请求 URL 写入代理日志。
3. 仅在 **MyChat 服务进程** 设置以下环境变量并重启。生产要求 `wss://` 源地址（不带路径），本地开发允许 `ws://127.0.0.1:7880`。密钥由部署系统注入，生产密钥至少 32 字节，勿写入前端或版本库。

```sh
export MYCHAT_LIVEKIT_URL=wss://media.example.com
export LIVEKIT_API_KEY='<matching API key>'
export LIVEKIT_API_SECRET='<matching secret>'
```

独立会议使用 WebRTC 传输加密，不是端到端加密，必须信任 SFU。浏览器默认关闭麦克风和摄像头；支持自适应订阅、动态分层发送、屏幕共享和举手，向浏览器请求回声消除、降噪与自动增益。背景虚化与本地图片替换需支持相应 WebGL/视频处理能力。字幕可手动输入，语音字幕须开启麦克风后主动启用，依赖支持 `SpeechRecognition.processLocally` 的浏览器和已安装的离线语言包，不回退到云识别。字幕通过 MyChat 广播给参会者。

录制、向 AI 分享字幕是两项独立授权，默认均未同意。所有当前成员明确同意后，主持人才能分别启动本地混合录制，或勾选字幕打开纪要核对窗口；AI 另需配置和最终确认，不会自动上传。成员变动清空字幕及授权并停止录制；撤回录制同意也会停止。录制使用主持人浏览器实际收到的音视频，非服务器全轨归档；请保持该页面在前台，正常停止会下载，约 512 MiB 自动停止，关闭页面或崩溃可能丢失文件。无法限制操作系统录屏或其他客户端自行采集。

### 本地验证 / Local verification

准备 Playwright Chromium 或设置 `BROWSER_BIN` 指向 Chromium/Edge，`LIVEKIT_BIN` 指向 `livekit-server` 可执行文件（测试用 1.14.1），可选 `MYCHAT_BIN` 指向独立 MyChat 测试程序。脚本使用本机回环端口 19479–19482、一次性密钥及 `build/` 下隔离的数据目录，结束时清理；请串行运行。

支持 WebGL 的浏览器可设置 `SFU_EFFECTS=1`，额外验证通话中切换背景模糊及本地图片后能继续接收视频。模型来源、版本和 SHA-256 见 [第三方声明](clients/web/public/sfu/NOTICE.txt)。

```sh
cargo test --manifest-path server/Cargo.toml sfu::
cargo build --manifest-path server/Cargo.toml
node tests/e2e/sfu.cjs
node tests/e2e/sfu-load.cjs
```

首个脚本验证 3 个真实测试账号之间的邀请码、WebRTC 音视频、举手、字幕、授权、入会自动停止录制、移除与结束。第二个单独验证媒体面，直接签发隔离 SFU 的测试令牌，不创建 50 个账号。默认 `PEERS=50`、`PUBLISHERS=4`、`SECONDS_LIVE=30`；使用浏览器合成摄像头和麦克风，实际通过 WebRTC 编码、SFU 转发和解码，每人订阅一名其他发布者的音频及视频。要求所有成员在采样前后在线、人数相符、每人音视频接收字节及解码帧数均增加，否则非零退出。输出入会耗时、接收量、帧数、最低帧率及丢包数。此结果不等同于 50 路全互订、真实设备或公网生产容量；上线前请在独立压测环境增加发布人数、延长时长，分机实测实际画廊、弱网与 TURN，并观察 CPU、带宽、延迟、丢包和掉线率。

**English:** Configure a dedicated TLS LiveKit origin, the matching server-only credentials above, ICE/TURN and WebSocket proxying. Set the LiveKit room limit to 50 and disable automatic recording/transcription. Choose **＋ → Video meeting** to create a room or join with an invitation. Signed-in invitation holders can join until the host locks or ends the meeting. This SFU service is not end-to-end encrypted. Local recording and AI caption sharing require separate unanimous consent; membership changes stop recording and clear both grants. Speech captions require on-device recognition and offline language packs. The load script measures 50 local WebRTC participants with four synthetic publishers and one audio/video pair per receiver, not full-mesh subscriptions or WAN capacity.
