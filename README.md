# MyChat

可自行部署的聊天应用，包含 Rust 服务端、网页版、macOS 和 Windows 客户端。支持好友与群聊、二维码、文件、音视频通话、群投票和虚拟积分红包。积分不涉及真实支付。

1.6.0 桌面客户端会在后台下载并验证新版，完成后提示「重启并更新」。也可稍后提醒或从设置中检查更新。旧版需先手动升级一次。

1.5.0 新增 SQLite、离线待发队列、送达与已读回执、多设备草稿同步、两步验证、可选加密消息、加密备份和群会议。请先了解 [加密与账号安全](PRIVACY.md)。升级前请阅读 [迁移与恢复](STORAGE.md)。另见 [开发计划](TODO.md)。

## 发送 Meme

在单聊或群聊中点开笑脸，选择 **Meme**，点击图片即可发送。点「＋ 添加」可一次导入多张 PNG、JPG、WebP 或 GIF，每张最多 10 MB。点「管理」可移除自定义图片。

自定义图库按账号保存在当前浏览器或客户端中，清除站点数据会移除图库。发送时才会上传图片，移除图库中的图片不会撤回已发消息。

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

打开 [本机网页版](http://127.0.0.1:8080)，注册后即可聊天。网页和二维码组件在编译时嵌入服务端，扫码仍在浏览器本地进行。修改网页后需重新构建。已有实例请先停服备份，用 [迁移检查](STORAGE.md) 验证原数据目录的副本，不需要转换已有 SQLite 表。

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

## 管理后台

后台默认关闭。启用时先注册并登录预定的管理员账号，随后在同一浏览器访问站点的 `/api/state`，复制响应中的 `me` 值（用户 ID，不是昵称或登录账号）。建议为管理员启用[两步验证](PRIVACY.md#两步验证)。

将 `MYCHAT_ADMIN_USER_IDS` 设置为该 ID，多个管理员用逗号分隔，然后重启服务。手动启动时设置同名环境变量；systemd 部署可用 `sudo systemctl edit mychat`，在覆盖配置的 `[Service]` 下添加 `Environment="MYCHAT_ADMIN_USER_IDS=替换成实际用户ID"`，然后重启 `mychat`。误填账号名、未知 ID 或已停用的账号会使启动失败，清空配置后可恢复不带后台的运行方式。

管理员登录聊天首页后访问同一站点的 `/admin/`。可搜索用户、启用或停用非管理员账号，也可撤销该用户的所有现有会话。停用不删除历史数据；启用后必须重新登录。成功的账号变更会写入服务日志。

看板每 15 秒刷新，展示版本和运行时间、进程 CPU/内存、数据卷容量、HTTP 请求和 5xx、用户与会话、消息类型、已登记的附件数量和体积。指标只反映当前实例，不保存时序历史，不提供聊天正文、文件名或附件内容。生产环境请通过 HTTPS 访问；公开的 `/healthz` 仍只返回基本健康状态。接口与统计口径见 [管理 API](API.md#管理后台接口)。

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

将 `dist` 中的安装包、ZIP、两个 `.sig` 文件和校验清单复制到服务器独立目录，设置 `MYCHAT_DOWNLOADS` 为其绝对路径并重启服务，即可在首页提供下载。默认隐藏下载入口。Windows 需要 .NET Framework 4.8 和 WebView2。自行分发时请处理代码签名和公证。

## 数据与限制

适合小规模单实例使用。注册默认开放，仅锁形入口单独加密正文和附件，普通消息未做端到端加密。数据目录包含账号、消息和附件，请限制访问、定期停服备份，勿放入公开目录或提交到 Git。示例 systemd 服务使用 `/var/lib/mychat`，与上面手动运行的目录不同。
