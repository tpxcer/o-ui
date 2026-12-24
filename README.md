<p align="center">
  <img src="src/logo.png" width="88" height="88" alt="o-ui 标志">
</p>

<h1 align="center">o-ui</h1>
<p align="center"><strong>让世界触手可及</strong></p>
<p align="center">面向独立 VPS 的 Xray 管理面板，一键创建节点，集中管理客户端、在线 IP、流量和服务器维护。</p>

<p align="center">
  <a href="https://github.com/tpxcer/o-ui/releases/latest"><img src="https://img.shields.io/github/v/release/tpxcer/o-ui?label=Release&color=6688ee" alt="最新正式版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0-blue" alt="GPL-3.0 许可证"></a>
  <img src="https://img.shields.io/badge/Linux-amd64%20%7C%20arm64-64748b" alt="Linux amd64 与 arm64">
  <img src="https://img.shields.io/badge/语言-简体中文%20%7C%20English-10b981" alt="简体中文与英文">
  <a href="https://t.me/tpxcer"><img src="https://img.shields.io/badge/Telegram-讨论群-26A5E4?logo=telegram&logoColor=white" alt="Telegram 讨论群"></a>
</p>

<p align="center">
  <a href="#界面预览">界面预览</a> · <a href="#项目特点">项目特点</a> · <a href="#快速安装">快速安装</a> · <a href="docs/guide.md">使用指南</a> · <a href="https://github.com/tpxcer/o-ui/releases">版本记录</a> · <a href="https://t.me/tpxcer">讨论群</a>
</p>

## 界面预览

以下截图展示当前界面，使用本机隔离演示数据拍摄；服务器、设备及流量均为虚构，不包含生产信息或节点凭据。首页预览随 GitHub 的深浅色偏好切换。

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/dashboard-light.png">
  <img src="docs/images/dashboard-dark.png" width="1440" alt="o-ui 首页：Obsidian Prism 深浅双主题、实时网速曲线、CPU与内存、服务器套餐、Xray状态、双像素宠物及运行统计">
</picture>

<table>
  <tr>
    <th>入站列表</th>
    <th>客户端管理</th>
  </tr>
  <tr>
    <td><img src="docs/images/inbounds.png" width="720" alt="入站列表：四种节点、在线心跳绿点、独立流量统计与启停开关"></td>
    <td><img src="docs/images/clients.png" width="720" alt="客户端列表：在线状态、流量与统计周期、IP 与订阅、到期时间及 TG 上线通知"></td>
  </tr>
</table>

<details>
  <summary>查看登录页、每节点统计周期设置与手机界面</summary>
  <p>登录页与全部功能页共享深浅主题、字符波与双像素小宠物；在节点内部可单独选择不重置、每日、每周或每月统计周期；界面同时适配手机。</p>
  <img src="docs/images/login-dark.png" width="780" alt="o-ui 登录页：全屏字符波、深浅主题同步与双像素宠物">
  <img src="docs/images/traffic-cycle.png" width="780" alt="编辑入站：单个节点的流量统计重置周期设置">
  <img src="docs/images/mobile.png" width="300" alt="o-ui 手机端首页：纵向资源卡片、双像素宠物与可折叠导航">
</details>

## 项目特点

### 创建节点，保存即应用

- 一键创建 **VLESS + TCP + REALITY、VLESS + XHTTP + REALITY、VLESS + XHTTP + TLS、Hysteria2** 四种入站。
- 保存时先由官方 Xray 核心预检，再应用配置；预检或新核心启动失败时保留或恢复原运行配置，并显示原因。
- 自动处理受支持的主机防火墙端口规则，显示放行结果，失败时可单独重试。支持 UFW、firewalld，以及指定布局的原生 nftables；未知拦截规则会明确报告。云安全组需另行配置。
- TLS 入站可直接复用已生效的面板 HTTPS 证书；REALITY 支持 Vision 开关及可选的 Mihomo 兼容设置。

### 每个节点独立统计

- 节点编辑窗口内单独选择**不重置、每日、每周、每月**；单入站客户端继承该入站的统计周期，多入站客户端显示共享累计用量。
- 按服务器时间每日零点、每周一零点、每月 1 日零点切换周期；**只重置展示统计，累计流量限额用量保持不变**。
- 实时速度上传蓝色、下载绿色；在线显示心跳动效，不在线只显示最近上线时间，并隐藏速度。
- 支持客户端流量上限、到期时间和同时在线 IP 上限；入站与客户端记录均可拖动排序。

### 一个客户端，多个入站

- 新建或编辑客户端时可多选关联入站，**共享启停、到期时间、累计流量额度和同时在线 IP 上限**；增加关联保留原身份、订阅地址和累计用量。
- 一条订阅包含该客户端在本机的全部已应用且可用节点：通用 Base64 返回多条链接，Clash/Mihomo 提供多代理选择组，Xray JSON 在多节点时返回完整配置数组，单节点保持原对象格式。
- 连接信息弹窗逐节点提供链接、二维码、复制和图片下载；订阅二维码使用通用格式，Clash/Mihomo 与 Xray JSON 提供复制按钮。
- 删除入站先解除关联，仍有关联入站的客户端及其订阅保留；反向代理客户端仍限一个 VLESS 入站。

### 路由与出站诊断

- 路由列表的匹配条件显示已知的**入站名称和客户端名称**，便于核对转发对象；无法对应的标识保留原值。
- 编辑路由规则时，选择目标入站后用户勾选项自动筛选为**关联该入站的客户端**；切换入站不会静默移除已选错配用户，而是保留提示并支持明确清除。
- 配置了代理出站的客户端，名称后显示黄色 **“链式代理”** 图标与文字；点击跳转到“Xray 设置 → 出站”，定位并高亮对应条目。标记依据已保存路由，实际连接仍按路由条件匹配。
- 出站列表的 **⚡** 按钮可测试连接；添加或编辑出站时，也可直接测试**尚未保存的输入**，包括高级 JSON 配置，就地显示耗时或失败原因。
- 测试由服务器使用当前选中且已安装的官方 Xray 独立运行，经目标出站访问“基础配置 → 出站测试 URL”；不保存配置、不重启业务核心。修改输入或关闭弹窗会取消当前测试，单次最长 12 秒。

### 在线 IP 与封禁管理

- 点击客户端的“在线 IP / 上限”，在同一个弹窗内查看 IP、直接设置当前客户端的 **IP 上限**；**0 表示不限**。
- 在 **面板设置 → 常规 → IP 超限宽限期（秒）** 设置全局等待时间，默认 30 秒，填 0 跳过等待。每 10 秒检查一次，切换 Wi-Fi 和移动数据时短暂超限会显示黄色提示，宽限期内恢复正常就不会封禁。
- 持续超限时保留最新连接的 IP，最早连接的 IP 首次封禁 **1 分钟**，第二次 **3 分钟**，第三次起 **10 分钟**。每个客户端每轮最多计一次，30 分钟内没有新的自动封禁就重置次数。出现空位时可提前解封。
- 点击具体 IP 可选择 **10 分钟、30 分钟、1 小时、24 小时、7 天或永久**封禁，显示来源、倒计时和完整到期时间；没有设置上限也能手动封禁。
- **手动解封直接取消封禁、恢复正常状态**；仍然超限时会按上限规则再次判定。
- 同一客户端的在线 IP 跨关联入站去重。封禁按“源 IP + 入站端口 / 协议”作用于操作时全部已启用的关联端口，共享这些端口的其他客户端也会受影响，操作前会明确提示范围。

<img src="docs/images/ip-management.png" width="820" alt="在线 IP 管理弹窗：直接设置 IP 上限、查看在线与封禁状态、选择封禁时长或手动解封；均为虚构数据">

### 管理与维护集中完成

| 能力 | 提供什么 |
| --- | --- |
| 访问保护 | 独立管理员登录、双重验证、自定义访问路径、HTTPS 访问与敏感信息显隐；面板与 Xray 默认不使用 MPTCP 监听（CVE-2026-98432），旧版核心同样生效 |
| 服务器监控 | 网速曲线、CPU、内存、交换空间、磁盘及负载；切换节点流量与网卡总速度，查看自有 Xray 的资源占用 |
| HTTPS 与续签 | ACME 域名或 IP 证书、HTTP-01 / Cloudflare DNS 验证、自动续期、强制重新申请；签发成功自动部署并配置面板 HTTPS，同端口 HTTP 自动跳转 HTTPS；续签后复用面板证书的 HY2 / XHTTP-TLS 入站自动换用新证书 |
| 官方核心管理 | 下载与校验官方 Xray，确认切换后直接用新版本重启生效，可切回上一版本；不兼容的旧版本（v26.5.3 以下）自动标注并禁止选择；开机后自动恢复上次运行的核心；面板与核心独立管理 |
| 路由与 DNS | 可视化路由、出站、负载均衡和 DNS；路由条件名称显示、按入站联动筛选用户、链式代理定位、出站连接测试与高级 JSON 编辑，另支持 VLESS 反向代理与 WARP 出站配置 |
| 分享与订阅 | 多入站节点链接与二维码，单客户端 Base64 / Clash-Mihomo / Xray JSON 聚合订阅；Clash 订阅的 REALITY 节点自动开启 X25519MLKEM768，兼容 Xray v26.9.8 及以上；支持重置和撤销订阅地址，客户端列表同时显示全局停用状态 |
| Telegram | 登录、客户端上线与离线、资源与 IP 超限通知、Xray 异常停机和恢复失败提醒；上下线通知注明所用入站的类型与端口，同一次会话多个 IP 合并为一条；服务器名称与公网 IP 标识，日 / 周 / 月报告和备份 |
| 备份与迁移 | 可选密码加密的业务备份，恢复前预览与回退副本；支持导入 OUI / 3x-ui 数据库中的兼容入站及客户端 |
| 安装与升级 | Linux 一键安装、编号管理菜单、可选 UFW / BBR、网页与命令行更新、面板启动失败回退、[Xray 与全部有效入站监听自检](docs/guide.md#升级自检与异常提醒)；卸载默认保留数据 |
| 界面体验 | 青绿蓝圆环图标、Obsidian Prism 风格深空黑曜 / 白昼冷晶双主题磨砂切面、全页与登录页交互字符波、状态联动双像素小宠物（Clawd 与 Cat，支持点击互动且尊重减少动效）、版本旁悬停更新说明、手机适配、统一弹窗、IP 显隐、简体中文与英文 |

删除客户端时，仅同步删除本次涉及且已无其他客户端的入站；仍有客户端的共享入站保留，确认框会列明删除范围。

后端使用 **Go + SQLite**，前端使用 **TypeScript + Vite**。服务器运行发布包无需安装 Node.js，也不依赖旧 x-ui 服务。

## 支持的入站

| 类型 | 协议与传输 | 说明 |
| --- | --- | --- |
| REALITY | VLESS / TCP / REALITY | 可选择是否使用 XTLS Vision 流控 |
| XHTTP-REALITY | VLESS / XHTTP / REALITY | 支持 XHTTP 路径与模式配置 |
| XHTTP-TLS | VLESS / XHTTP / TLS | 支持复用面板证书 |
| HY2 | Hysteria2 / UDP / TLS | 支持复用面板证书及可选端口跳跃 |

出站另提供 VLESS、VMess、Trojan、Shadowsocks、Hysteria2、SOCKS、HTTP、直连、阻断及 WARP 等配置；出站支持范围与入站预设不同。

## 快速安装

适用于使用 **systemd** 的 Linux，发布架构为 **amd64（x86_64）** 与 **arm64（aarch64）**。以 root 运行：

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/tpxcer/o-ui/main/install.sh)
```

也可从 [Releases](https://github.com/tpxcer/o-ui/releases/latest) 下载 `install.sh` 与 `SHA256SUMS`，核对后执行：

```bash
curl -fLO https://github.com/tpxcer/o-ui/releases/latest/download/install.sh
curl -fLO https://github.com/tpxcer/o-ui/releases/latest/download/SHA256SUMS
sha256sum -c --ignore-missing SHA256SUMS && sudo bash install.sh
```

安装器依次询问语言、端口、访问路径、管理员、HTTPS 证书，以及可选的 BBR 与防火墙；首次安装可确认安装整套 UFW，先放行当前 SSH、面板及证书验证所需端口，再启用入站策略。已有防火墙规则时保留现状，不覆盖接管。

安装后显示 HTTPS 访问地址与登录信息，登录后首页地址以 `/panel/` 结尾；有自定义访问路径时保留在其前面。运行 `o-ui` 可进入管理菜单。

```bash
o-ui                       # 打开管理菜单
o-ui status                # 查看服务状态
o-ui update                # 更新面板，保留数据
o-ui cert                  # 配置证书与自动续期
o-ui cert renew --force    # 手动强制续期
o-ui log                   # 查看日志
```

安装脚本会尝试安装官方 Xray 最新正式版，已有核心选择保持不变。不同核心版本与客户端的兼容性可能不同，可在面板首页“切换版本”里选择其他版本，确认后立即生效，见下方[客户端兼容](#使用说明)。

卸载入口位于 **`o-ui` → `6）面板管理` → `8）卸载`**，确认后移除程序与服务，默认保留数据和证书。也可直接运行：

```bash
o-ui uninstall             # 卸载程序与服务，保留数据、证书和配置
o-ui uninstall --purge     # 输入 DELETE 确认后，彻底删除数据、证书、配置和服务用户
```

彻底卸载前请先导出并妥善保存备份。

完整问答、HTTP-01 临停网站的确认与恢复机制、离线安装、目录与权限、备份恢复和管理命令见 **[安装与使用指南](docs/guide.md)**。

## 从 OUI / 3x-ui 迁移

在“**备份和恢复**”中选择原面板导出的 `x-ui.db`，填写分享主机，核对预览后确认导入。支持范围内保留原有端口、客户端身份、REALITY 参数、启停与限额及累计用量，便于继续使用已有节点链接。

不支持的入站会列明跳过原因；原面板管理员、Telegram 和路由设置不导入。原证书位于 `/root` 等受限目录时，可在入站编辑里改为复用面板证书。迁移前应备份并协调旧核心监听端口，详细范围见[迁移说明](docs/guide.md#业务备份和恢复)。

## 使用说明

- 每个订阅地址对应**一个客户端在本机的全部可用节点**；多台 VPS 仍分别管理。使用前需在“面板设置 → 订阅”开启全局订阅服务，同时开启该客户端的订阅选项。订阅地址应作为凭据保管。
- 升级前请保留业务备份。新版多入站关联字段及入站账本不能直接由旧版程序读取，回退须使用升级前备份；入站独立统计从升级后首次采样起算，包含协议开销，原客户端累计额度用量保留。
- 多台 VPS 可共用 Telegram 机器人发送带服务器标识的通知；目前同一机器人不支持多台面板同时长轮询管理指令。
- IP 上限依赖防火墙助手，在线 IP 数不等于设备数；流量统计按采样累计，不作为精确计费依据。
- HTTP-01 需要公网可达的 80/TCP；DNS 验证无需占用该端口。临停网站仅在用户确认具体目标后执行，续期部署可能造成面板及代理短暂重连。
- **客户端兼容**：Xray v26.9.8 起 REALITY 要求客户端支持 X25519MLKEM768。o-ui 生成的链接固定使用 chrome 指纹，官方 Xray 客户端与较新的 v2rayN 可直接使用；小火箭需在“设置 → TCP → 指纹”选择带 X25519MLKEM768 的指纹；Clash / Mihomo 刷新 o-ui 的 Clash 订阅即可。常用客户端不通时，在“切换版本”里选回 v26.7.28 可立即恢复。
- **服务器安全**：Linux 内核 TCP 漏洞 CVE-2026-98432 在开启 MPTCP 监听时可被远程拿 root。o-ui 已默认关闭自身与 Xray 的 MPTCP 监听，仍建议尽快更新系统内核（Debian 13 修复于 6.12.113，Debian 12 修复于 6.1.190）。

## 本地开发

需要 Node.js 22.18+ 与 Go 1.26.9+，在项目目录运行：

```bash
npm ci
npm run dev:core
```

另开终端运行 `npm run dev`，浏览器打开 `http://127.0.0.1:5178/`；首次自行设置管理员。

```bash
npm test
npm run build
go test ./...
go test -race ./...
go vet ./...
```

## 交流与反馈

使用问题、建议和功能讨论欢迎加入 [Telegram 讨论群](https://t.me/tpxcer)；可复现的缺陷请在 [GitHub Issues](https://github.com/tpxcer/o-ui/issues) 提交。请勿在群里或 Issue 中贴出节点链接、订阅地址、面板访问路径等凭据。

## 许可与来源

本项目源码采用 **[GNU GPL-3.0](LICENSE)**。Xray 核心与 Geo 数据按各自许可从官方来源下载，前端与 Go 依赖的许可随发布包提供。

[来源与依赖](SOURCES.md) · [安全边界](安全边界.md) · [安装与使用指南](docs/guide.md) · [问题反馈](https://github.com/tpxcer/o-ui/issues)
