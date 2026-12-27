<div align="center">
  <img src="docs/preview/logo.png" alt="Henna Mail" width="180" />
  <h1>Henna Mail</h1>
  <p><b>边缘邮箱分发系统</b> · Cloudflare Workers · 全栈 TypeScript</p>
</div>

一个跑在 Cloudflare Workers 上的邮箱分发系统：收信（Email Routing）+ 发信（多服务商可插拔）+ 账号分发（邀请码 / 批量开户）+ 规则分发（Telegram / Webhook / 外部邮箱转发）。

参考设计：[Cloud Mail](https://github.com/maillab/cloud-mail) / [doc.skymail.ink](https://doc.skymail.ink)。本项目为独立实现，全栈 TypeScript。

![登录页 · 云层背景](docs/preview/09-login.png)

<details>
<summary>更多界面预览（点击展开）</summary>

| 收件箱 | 写信 |
|---|---|
| ![收件箱](docs/preview/01-inbox.png) | ![写信](docs/preview/02-compose.png) |
| 邮箱地址 | 发信服务商 |
| ![邮箱地址](docs/preview/03-addresses.png) | ![发信服务商](docs/preview/04-providers.png) |
| 分发规则 | 分析 |
| ![分发规则](docs/preview/05-rules.png) | ![分析](docs/preview/06-analytics.png) |
| 管理后台 | 系统设置 |
| ![管理后台](docs/preview/07-admin.png) | ![系统设置](docs/preview/08-system.png) |

![移动端](docs/preview/10-mobile.png)

</details>

---

## ⚡ 先看这个：部署完怎么才能真的收发信

> 群里最常出现的一句是「搭好了，能收邮件，发不了邮件」。
> 这不是坏了，**是还差一步**：Henna Mail 负责收信、管地址、管账号，
> 但**信是借 Resend / Brevo 这类发信商送出去的**，得先接一个。

用大白话走一遍，四步：

| 步骤 | 做什么 | 在哪做 |
|---|---|---|
| 1 | 部署上线（这时已经能收信了） | GitHub Actions 或 `scripts/deploy.sh` |
| 2 | 有一个自己的邮箱地址 | 「邮箱 → 邮箱地址」，`admin@域名` 通常已自动建好 |
| 3 | **接发信服务商**：注册 → 建 API Key → 回来添加 | 「站点管理 → 发信服务商」，或直接打开 `/setup` |
| 4 | 到发信商后台验证发件域名（SPF / DKIM / DMARC） | Resend / Brevo 的 Domains 页面 |
| 5 | 给自己发一封测试信 | `/setup` 第 4 步，或写信页 |

站点里有个 **「开始使用」引导页**（`/setup`），四步带打勾，还差什么会直接写出来；
没配好时侧边栏和写信页都会弹提示，配好后引导入口自动收起。

两个容易踩的坑：

- **只配了「自测通道（noop）」**：日志里看着「发送成功」，其实一封信都没出网。加一个真实服务商即可。
- **不知道发给谁**：写信页的「收件人」填对方完整邮箱就行（`friend@gmail.com`），
  下方还有从发信日志自动提取的「最近联系过」可点选。第一次先发给自己另一个邮箱试。

---

## 已验证清单

| 项 | 结果 |
|---|---|
| Worker TypeScript 类型检查（`tsc --noEmit`） | 通过，0 error |
| Worker 打包（esbuild bundle） | 通过，235 KB |
| 前端生产构建（Vite + Tailwind v4） | 通过，CSS 28 KB / JS 97 KB |
| 全套测试（含 Resend webhook 61 项、收信通道 65+30 项、邮件列表 20 项） | 306 passed, 0 failed |
| 界面预览截图 | 10 张（含移动端），UI 区 0 个蓝紫像素 |

冒烟测试覆盖：口令哈希与校验、JWT 签发/验签/过期拒绝、服务商优先级调度、故障自动转移、指定通道（pinned）、全部失败与无通道的兜底报错。

---

## 一、架构选型：为什么是 TypeScript 而不是 JavaScript

| 维度 | TypeScript（选定） | JavaScript |
|---|---|---|
| Workers Bindings | `Env` 接口把 DB / KV / R2 / SEND_EMAIL 全部类型化，写错 binding 名编译期就报错 | 只能在运行时炸 |
| 发信服务商适配器 | `MailProvider` 接口约束 7 个适配器签名一致，新增服务商不可能漏字段 | 靠人肉对齐 |
| Hono 路由 | `c.req.json()` / `c.json()` 端到端类型推导 + RPC 类型共享 | 无 |
| D1 结果 | `T | null` 显式处理空行，配合自定义 `queryOne<T>()` | 隐式 any，拼错列名才发现不了 |
| 规模 | 单仓库多包，重构安全 | 千行以上开始失控 |

结论：**全栈 TS**。JS 唯一优势是省掉构建，但 Workers 本来就走 wrangler 构建（esbuild），这点优势不存在。

## 二、整体架构

```
                          ┌───────────────────────────────────────┐
   浏览器 / 移动端  ─────▶ │  Cloudflare Workers (Hono 4, TS)      │
   Vue3 + Tailwind        │  ├─ /api/*        REST + JWT + RBAC   │
   (静态资源 assets)       │  ├─ /*           SPA 静态托管         │
                          │  ├─ email()      Email Routing 收信    │
   Cloudflare Email  ────▶│  └─ scheduled()  日清 / 配额重置       │
   Routing (MX)           └───────────────┬───────────────────────┘
                                          │
        ┌─────────────────┬───────────────┼────────────────┬──────────────┐
        ▼                 ▼               ▼                ▼              ▼
    D1 (SQLite)        KV              R2            发信服务商        通知出口
    用户/地址/邮件     会话/限流/配置    附件存储        Resend          Telegram
    服务商/规则/日志                                SendGrid          Webhook
                                                   Mailgun           转发邮箱
                                                   Brevo
                                                   Postmark
                                                   Cloudflare Email Service
                                                   noop（自测）
```

### 目录

```
henna/
├── worker/                       # 后端：Cloudflare Workers
│   ├── src/
│   │   ├── index.ts              # fetch / email / scheduled 三入口
│   │   ├── env.ts                # Env bindings 类型
│   │   ├── db/schema.ts          # D1 建表 + 幂等迁移
│   │   ├── lib/                  # jwt / crypto / http / mime / response
│   │   ├── middleware/auth.ts    # JWT 鉴权 + RBAC + API Key
│   │   ├── providers/             # ★ 发信服务商适配器（可插拔）
│   │   │   ├── types.ts          #   MailProvider 统一接口
│   │   │   ├── resend.ts  sendgrid.ts  mailgun.ts
│   │   │   ├── brevo.ts   postmark.ts  cloudflare.ts  noop.ts
│   │   │   └── index.ts          #   注册表 + failover/round-robin/指定
│   │   ├── routes/               # auth / mailbox / message / send
│   │   │                         # provider / rule / admin / openapi
│   │   └── email/receive.ts      # 入站 MIME 解析与落库
│   ├── wrangler.jsonc
│   └── package.json
├── web/                          # 前端：Vue 3 + Vite + Tailwind CSS v4
│   └── src/{views,components,api.ts,store.ts}
├── .github/workflows/deploy.yml  # 部署方式一：GitHub Actions
├── scripts/deploy.sh             # 部署方式二：一键 CLI 脚本
└── scripts/seed.ts               # 可选：灌入演示数据
```

## 三、UI 方案：Tailwind CSS（而非 Element UI）

- Workers 静态资源按体积计费传输，Element Plus 全量组件库 + 主题 CSS 明显更重；Tailwind v4 只产出用到的 utility。
- 需求明确要求**不要蓝紫渐变**，Tailwind v4 的 `@theme` 可以直接改设计令牌（色板、圆角、字体），改一套主题只动一个文件；Element Plus 要覆盖大量 `--el-*` 变量。
- 本系统 90% 界面是列表 / 表单 / 卡片，Tailwind 手写这些比拖组件库更可控。

设计令牌（暖赭 henna 色系，无蓝紫渐变）：

```css
@theme {
  --color-henna-500: #b4462f;   /* 主色 · 海娜赭红 */
  --color-clay-500:  #c97b3c;   /* 辅色 · 陶土橙 */
  --color-ink-900:   #1c1917;   /* 墨底 */
  --color-sand-50:   #faf6f1;   /* 米白底 */
  --color-jade-500:  #3f7d63;   /* 状态色 · 墨绿 */
}
```

## 四、发信服务商：可配置、可切换、可容灾

服务商配置存在 D1 的 `mail_provider` 表（API Key 加密存 KV/D1 secret），运行时动态装配，改配置不需要重新部署。

统一接口：

```ts
export interface MailProvider {
  readonly kind: ProviderKind;          // resend | sendgrid | ...
  send(msg: OutgoingMail, cfg: ProviderConfig, env: Env): Promise<SendResult>;
}
```

调度策略（`mail_provider.strategy`）：

| 策略 | 行为 |
|---|---|
| `priority` | 按 `weight` 降序依次尝试，第一个成功即返回，失败自动 failover 到下一个 |
| `round_robin` | 在启用集合中轮询，平摊配额（Resend 免费 3000/月，可叠加多家） |
| `pinned` | 固定在某一封发信请求上指定 `providerId` |

支持：单发、群发（多收件人逐个投递）、附件（base64 → multipart）、HTML/纯文本双版本、自定义 `from` 域名、发送结果落 `mail_log` 表。

## 五、部署：两种方式，全程非手动

两种方式都**不需要在 Cloudflare Dashboard 点鼠标**，D1 / KV / R2 都是脚本自动创建并回写 ID。

### 方式一 · GitHub Actions（推荐，push 即部署）

工作流已就位：`.github/workflows/deploy.yml`，默认分支推送即触发，无需任何手动操作。

在仓库 `Settings → Secrets and variables → Actions` 配置（**Secrets 或 Variables 均可**，工作流两者都读）：

| 名称 | 说明 | 必填 |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare API 令牌 | ✓ |
| `CLOUDFLARE_ACCOUNT_ID` | 账户 ID | ✓ |
| `ADMIN` | 管理员邮箱，如 `admin@your.domain` | ✓ |
| `DOMAIN` | **直接填域名**，多个用逗号隔开，如 `r0.us.ci,v-1.top` | ✓ |
| `JWT_SECRET` | 会话签名密钥，**随便打一个别人猜不到的字符串即可**（见下方说明） | ✓ |
| `NAME` | Worker 名称，默认 `henna-mail` | |
| `CUSTOM_DOMAIN` | 自定义域名，如 `mail.your.domain` | |
| `D1_DATABASE_ID` | 已有 D1 则填，留空自动创建 | |
| `KV_NAMESPACE_ID` | 已有 KV 则填，留空自动创建 | |
| `R2_BUCKET_NAME` | 附件桶名，**留空自动创建** `henna-mail-r2`；账户没开通 R2 则自动跳过（详见上方） | |

### 🎨 站点主题（运行时换肤）

在「系统设置 → 主题」里改，无需重新构建、无需重新部署。

| 项 | 说明 |
|---|---|
| 主色 | 自动推导 50~700 色阶；过亮时按钮文字自动转深色保证对比度 |
| 点缀色 | 警告 / 提示类标签 |
| 页面底色 | 推导 sand 50~300，页面底色始终最浅 |
| 卡片圆角 | 0~28px |

六个预设：暖赭（默认）/ 陶土 / 墨黑 / 森绿 / 酒红 / 琥珀。
也可以直接填 hex 自由配色，面板会实时显示推导出的 50~700 色阶。

管理员保护：邮箱前缀为 `admin` 的账号（如 `admin@example.com`）恒为管理员，
后台无法降级、邀请码也无法覆盖。若历史上已被降级，**重新登录即自动恢复**
—— 降级后唯一能改回管理员的入口就是后台本身，所以这条自愈写在登录路径上。

原理：Tailwind v4 的 `@theme` 虽是编译期的，但它的值可以是 `var()`。
`--color-henna-500` 指向 `--brand-500`，而 CSS 变量在运行时解析，
所以 JS 改写 `:root` 上的 `--brand-500` 就能实时换肤。
透明度写法（`bg-henna-500/10`）会编译成 `color-mix(... var(--color-henna-500) ...)`，
同样运行时解析，一并生效。

### 🏠 落地页（纯前端）

`landing/index.html` —— **单文件、零依赖、零构建**，双击就能打开。
构建时会复制到 `dist/landing.html`，部署后访问 `/landing.html`；
登录页底部有「返回首页」入口。

调性是 **vibe coding 项目**：诚实、有点自嘲，过程比结果好玩。
标题是「跟 AI 聊出來的信箱系統」，数据条写「1 + 1（我和 AI）」，
而不是「99.9% SLA」那类企业话术。

| 区块 | 内容 |
|---|---|
| Hero | 跟 AI 聊出來的信箱系統 + 真实对话气泡卡片 |
| 数据条 | 1+1 · 8 個通道 · 39 項測試 · $0 |
| 能做什麼 | 6 张卡片（收信 / 發信 / 多地址 / 規則 / 邀請碼 / 全端 TS） |
| 技術棧 | Workers · D1 · KV · R2 · Hono · Vue 3 · Tailwind v4 |
| 怎麼寫出來的 | 6 步循环：說需求 → 它寫 → 推送 → 報紅 → 貼報錯 → 再來 |
| 踩過的坑 | 6 个真实 bug + 修法 |
| 用在哪 | 註冊服務 / 專案告警 / 課程社團 / 分給朋友 |
| 收件匣 | 4 封日常邮件 |
| CTA | 深色横幅，标语「也想試試 vibe coding 嗎」 |

「踩過的坑」那 6 条全是本项目真实遇到并修掉的：
正則改 JSON 寫壞轉義引號、`type="email"` 攔下整個表單、
`JSON.parse` 收到陣列拋異常、登錄頁被套進根佈局、
`$(curl)` 在 `set -e` 下掐斷重試、主題色新舊值順序寫反。

实现要点：

- **背景用 SVG 滤镜**（`feTurbulence` + `feDisplacementMap`）而非 WebGL，
  不支持的设备也不会白屏，且不需要任何 JS
- **favicon 用圆角版**（白底 + 22% 圆角遮罩）内联为 64px PNG；
  外链原图是直角，浏览器标签上会显得硬
- **logo 三处（导航 / CTA / 页脚）都用外链 + `onerror` 回退到内联 base64**，
  离线打开或外链失效都不会变裂图。回退源只在 `<head>` 存一份
- 入场动画三层保险：`IntersectionObserver` + `scroll` 补扫 + 250ms 定时扫描。
  只靠 IO 的话，快速滚动或锚点跳转会让中间元素整段错过回调而**永远不显示**
- 全站暖色（米白 / 暖赭 / 陶土），无金色、无蓝紫

### 🔒 导航权限

| 角色 | 可见页面 |
|---|---|
| 普通用户 | 收件箱 · 写信 · 账户设置 |
| 管理员 | 上面三项 + 邮箱地址 · 发信服务商 · 分发规则 · 发信日志 · 分析 · 管理后台 · 系统设置 |

普通用户直接访问管理路径会被路由守卫送回收件箱；真正的权限由后端
`adminOnly` 中间件保证，前端收窄只是为了不暴露入口。

**登录页不套布局**：`App.vue` 只是根组件（RouterView + 全局 Toast），
侧边栏 / 移动端顶栏 / 写信按钮都在 `Layout.vue` 里由路由挂载。
所以未登录时看到的是干净的登录页，不会有侧边栏残留。

### 📬 收件箱 vs 全部收件箱

这是两个不同的页面，不要搞混：

| 页面 | 路径 | 谁能进 | 看到什么 |
|---|---|---|---|
| **收件箱** | `/` | 所有人 | **只看自己的** |
| **全部收件箱** | `/all` | 仅管理员 | 全站所有人的信，可按用户筛选 |

之前管理员在 `/` 会看到全站所有人的信 —— 既不符合「收件箱」的直觉，
也让自己找不到自己的信。现在**默认一律只看自己的，管理员也不例外**；
要看全部走独立的 `/all`，后端靠 `scope=all` 区分，且仅管理员生效
（普通用户传了也按自己的返回）。

顺带修了个越权：`/message/:id/read` 和 `/:id/star` 之前**完全没校验归属**，
任何人都能改别人的已读和星标状态。现在统一走 `assertOwn`。

### 📥 收信通道：域名不在 Cloudflare 也能收信

Cloudflare Email Routing 要求域名托管在 CF。如果域名在别处，就把下面任意一条
webhook 地址填到发信商，或者用自己的服务器 POST 到「自建接口」——
信照样进收件箱，AI 垃圾侦测、附件、分发规则全部照常生效。

| 来源 | 端点 | 配置要点 |
|---|---|---|
| **Resend** | `/api/inbound/resend` | Webhooks 订阅 `email.received`；事件只给元数据，系统自动回拉 `GET /emails/receiving/:id` 拿正文、`/attachments` 拿附件 |
| **Postmark** | `/api/inbound/postmark` | MX 指向 `inbound.postmarkapp.com`，Server → Inbound 填 webhook URL |
| **SendGrid** | `/api/inbound/sendgrid` | 收信子域 MX 10 → `mx.sendgrid.net`，Settings → Inbound Parse；建议勾 raw MIME |
| **Mailgun** | `/api/inbound/mailgun` | Routes → `forward()` 到该 URL；表单 / JSON 两种格式都吃 |
| **Brevo** | `/api/inbound/brevo` | 接收子域加两条 MX，再建 `type=inbound` webhook（设置页可一键创建） |
| **自建接口** | `/api/inbound/generic` | POST 一段 JSON 即可，给脚本 / n8n / 自己的服务器用 |

**两条路径共用同一套入库逻辑**：解析成统一的 `InboundMail` 后，归属匹配、AI 分类、
附件落库、规则分发、全局推送全部复用 `ingestInbound`，不是另写一套。

几个容易踩的坑，都处理了：

- **认证**：URL 带 `?key=`（默认复用 `JWT_SECRET`，开箱即用），也支持 `X-Inbound-Key` / `Bearer`；设置页可生成独立密钥单独轮换
- **幂等**：Postmark 最多重试 10 次、SendGrid 重试 3 天。用 `message_id` / `external_id` 去重，重复投递返回 `duplicate` 且不重复入库
- **永远回 200**：地址无人认领也回 200，否则会引发重试风暴；日志里记一笔便于排查
- **子地址**：`box+news@domain` 会自动去掉 `+tag` 再匹配归属（Postmark 的 MailboxHash 同理）
- **Resend 没配 API Key**：仍会入库，只存元数据并写明原因；留空时自动复用已配置的 Resend 发信服务商 Key
- **webhook 挂了**：可开「定时拉取」（每日随维护任务执行），或点「立即拉取」走 `GET /emails/receiving` 补信

**Brevo 有两处和别家不同**，都处理了：

- **批量**：webhook 顶层是 `items` 数组，一次 POST 可能带多封，解析器逐封归一，不是只取第一封
- **附件不含内容**：`Attachments[]` 只给 `DownloadToken`，系统自动调 `GET https://api.brevo.com/v3/inbound/attachments/:token` 下载（用 Brevo API Key，留空则复用已配置的 Brevo 发信服务商）。没配 Key 时仍入库，日志里写明「附件未下载」，不会丢信
- **自带 `Spam.Score`**（rspamd）：只写进判定原因作参考，**不覆盖 Workers AI 的裁决**，避免两家口径不一致造成误杀
- **不签 webhook**：除 `?key=` 外，还吃 `X-Inbound-Key`、Bearer、Basic（密码部分）和 URL 内嵌 `user:pass` —— 对应 Brevo 官方给的几种加固方式
- **建 webhook 要调 API**：设置页提供「一键创建」，调 `POST /v3/webhooks`（`type=inbound`、`events=["inboundEmailProcessed"]`、`domain=接收子域`），先查重避免重复创建；账户需已开通 Inbound Parsing

设置页在 **站点管理 → 收信通道**，含各家 DNS / 后台配置指引、curl 示例、Brevo 一键创建、
端到端测试（正常邮件 / 垃圾邮件各一封）和最近 30 条入站日志。

### 🛡 垃圾邮件侦测（Workers AI）

收信链路上的旁路分类，**AI 挂了不影响收信**。

| 环节 | 行为 |
|---|---|
| 调用 | 原生 `[ai] binding = "AI"` → 无绑定时走 Cloudflare REST → 再不行用内置启发式规则 |
| 模型 | 默认 `@cf/meta/llama-3.1-8b-instruct`，可在设置页改 |
| 判定 | 模型返回 `{spam, score, reason}`，用**站点阈值**（默认 0.7）裁决，不信模型自己的布尔值，减少误杀 |
| 落库 | `is_spam / spam_score / spam_reason / spam_source`，幂等 `ALTER TABLE` 加列 |
| 处置 | `mark`（默认，仅标记）/ `quarantine`（跳过转发推送）/ `reject`（直接丢弃） |
| 界面 | 收件箱新增「垃圾箱」tab、详情显示置信度与判定来源、可手动「不是垃圾」纠正 |

**容错是重点**：模型输出包 markdown 代码块、前后带解释、返回纯文本 `SPAM`、
score 给 0~100、JSON 被截断 —— 解析器全部兼容；实在解不出来就退到启发式规则，
整个 `classifySpam` **永不抛异常**。

垃圾邮件默认不触发 Telegram / Webhook / 外部转发，避免一次垃圾轰炸把通知通道打爆。

如果账户未开通 Workers AI 导致部署失败，在仓库变量设 `AI_BINDING=off` 即可移除
`[ai]` 段（本地部署用环境变量同名）；移除后自动走 REST 兜底或启发式规则，功能不消失。
设置页的「Workers AI · 垃圾邮件侦测」会实时显示当前走的是哪条路径，还能填一段样例文本跑一次真实分类。

### 🗂 页面合并

管理项太多，把相关的合并成带 tab 的汇总页（旧路径保留重定向，不会 404）：

| 页面 | 路径 | 合并了什么 |
|---|---|---|
| **邮箱** | `/mail` | 邮箱地址 · 发信日志 · 分析 |
| **站点管理** | `/manage` | 发信服务商 · 分发规则 · 用户与统计 · 系统设置 |
| **邀请码** | `/invites` | 独立成页（从管理后台拆出） |

邮箱地址 → 发信日志 → 分析本来就是同一条链路（先有地址、用它发信、看效果），
分开成三个菜单项要在侧边栏来回跳。邀请码反过来要独立 —— 它是高频操作，
塞在管理后台里每次都得先翻过一堆统计卡片。

### 🔐 发信只能用自己的地址

`send.ts` 的 guard 里原本给 admin 留了另一条分支：
**只要发件域名在托管列表内就放行**，于是可以用任何人的地址发信。
现在统一按「该地址属于本人」校验，管理员也不例外。

前端同步：写信页的「发件人」下拉走 `/mailbox?scope=mine`，
管理员也不会在下拉里看到别人的邮箱。

### 🎨 logo 只保留信封

原图是「信封 + 下方 `henna` 文字」的组合标。现在**只保留信封图标**，
品牌名由界面文字负责（侧边栏、登录页、落地页导航都已有 `Henna Mail` 字样），
图标里再带一遍会重复。

做法是按行扫描 alpha 通道，定位信封底边（y=249）与文字之间的空白带后裁切。
受影响的产物全部重出：`logo.png` / `logo-512.png` / `favicon.ico` /
`apple-touch-icon.png` / `icon-192.png` / `icon-512.png`。

宽高比从 1.28:1 变成 1.49:1，按 height 显示会变胖，所以前端尺寸同步调小一档
（侧边栏 `h-9 → h-7`，登录页 `h-11/14 → h-10/12`）。

落地页的内联 logo 改成只在 `<head>` 存一份 base64、由脚本赋给三处 `<img>` ——
之前每处各内联一份，文件被撑到 1 MB。

### 🕐 注册时间显示错误（已修）

账户设置页的「注册于」写成了 `fmtTime(me.id && Date.now())` ——
`me.id` 为真时整个表达式等于 `Date.now()`，显示的**永远是打开页面的那一刻**，
每刷新一次时间就跳一次。同时后端 `/me` 压根没返回 `created_at`，
就算前端写对了也拿不到值。

两边都修了：`/me` 补上 `created_at`，前端改用真实值；
并新增 `fmtDate`（含年份），避免跨年后把「去年 12/30」显示成 `12/30`。

### ✉️ 邮箱后缀输入

登录 / 注册时邮箱框只填用户名，域名由站点配置决定：

- **只有一个域名** —— 后缀固定显示在框内右侧，不可选
- **有多个域名** —— 后缀变成下拉，**默认收起**，点箭头展开选择

一旦自己输入了 `@`，就切换为「完整地址」模式：后缀提示收起，以你填的为准，
不会被拼接破坏（要登录外部域名邮箱时有用）。

> 输入框用的是 `type="text"` + `inputmode="email"` 而非 `type="email"`。
> 原生 email 校验会在只填用户名（还没拼后缀）时判定非法并**拦下整个表单提交**，
> 表现为点登录没反应。移动端键盘仍是邮箱布局。

### 🎨 登录页与品牌

未登录时是**左右分栏**：左半边背景，右半边登录面板。

登录背景有三种模式，在「系统设置 → 个性化」里切换：

| 模式 | 说明 |
|---|---|
| `builtin`（默认） | WebGL 云层（Aceternity UI · Cloud Shader），天空/云色、云量、漂移速度都可调；不支持 WebGL 的设备自动回退到 CSS 版晴空 |
| `custom` | 自定义图片，可填在线链接或本地上传（优先写对象存储，无存储时 ≤512KB 内联保存） |
| `api` | 每日一图接口，每次刷新重新请求。注意会向第三方暴露访客 IP |

图片加载失败会自动回退到内置云层，不会白屏。右侧面板的不透明度可调（40%~100%）。

**内置云层**来自 [Aceternity UI 的 Cloud Shader](https://ui.aceternity.com/components/cloud-shader)：
GLSL 里每朵云是非对称包络（顶圆顶、底平），填充域扭曲的 billow 噪声，
再往上采样一次密度近似自阴影，另有薄卷积云条、太阳光晕与远近视差。
尊重系统的「减弱动态效果」设置（开启后云静止），页面不可见时不渲染。

三个预设配色：默认晴空 / 暮色 / 暖赭（品牌色）。

品牌资源在 `web/public/`：

| 文件 | 用途 |
|---|---|
| `logo.png` | 透明底原图 |
| `logo-512.png` | 界面用（登录页、侧边栏、README） |
| `favicon.ico` | 浏览器标签，圆角方形（16/32/48） |
| `apple-touch-icon.png` | iOS 添加到主屏幕（180） |
| `icon-192.png` / `icon-512.png` | PWA 图标，同为圆角 |

换 logo 时用 `logo.png` 覆盖后重新生成其余尺寸即可，圆角半径是图标边长的 22%。

### 🔌 自行绑定 R2（可选，随时可补）

R2 免费额度需要绑卡，所以它是**唯一可选**的资源。不绑也能正常部署。

**想开启附件存储，三步：**

1. Cloudflare 控制台 → **R2** → 创建桶（已有桶可跳过）
2. 仓库 `Settings → Secrets and variables → Actions` 加一项：
   ```
   R2_BUCKET_NAME = 你的桶名
   ```
   （留空则由脚本自动创建 `henna-mail-r2`）
3. 重新运行一次 deploy 工作流

绑定是否生效，登录后在**账户设置**页顶部能看到「附件存储（R2）：已启用 / 未启用」；
未启用时该页会直接给出上面这段操作指引。

> 未启用 R2 时：收到的邮件附件只登记文件名与大小，不保存内容；
> 收信、发信、规则分发、账号分发**全部照常工作**，不报错。

> **D1 / KV / R2 都不用你手动创建**，脚本会自动建：
> 填了 ID 就用你指定的那一个，留空则自动查找同名资源、找不到就新建。
> R2 免费额度需绑卡，账户没开通时会自动跳过并删掉配置段——收信、发信、规则分发照常工作，
> 只是附件只保存文件名等元信息、不保存内容。

> **`DOMAIN` 不用 JSON，直接填域名就行**：`r0.us.ci,v-1.top`。
> 单个域名写 `r0.us.ci` 也可以，空格、分号、顿号都能当分隔符；大小写会自动统一。
> 以前配的 `["r0.us.ci","v-1.top"]` 这种 JSON 数组格式**继续兼容**，不用回去改。
> 连 `["r0.us.ci","v-1".top]` 这种引号点错位的笔误也能自动救回来。
> 归一化在部署前的校验步骤完成（`scripts/normalize-domains.mjs`），
> 真有非法字符会当场报错并告诉你哪里不对——早失败比部署完才发现问题好。

### 方式二 · 一键 CLI 脚本（本地 / 服务器）

```bash
export CLOUDFLARE_API_TOKEN=xxx
export CLOUDFLARE_ACCOUNT_ID=xxx
export JWT_SECRET=web3hennamail      # 随便打，别让别人知道就行
export ADMIN=admin@your.domain
export DOMAIN='r0.us.ci,v-1.top'     # 多个域名用逗号隔开
./scripts/deploy.sh            # 校验 → 构建 → 建资源 → 部署 → 初始化
```

脚本幂等：资源已存在则复用，重复执行安全。

> **关于 `JWT_SECRET`：不用生成 32 位随机串。**
> 它只用来给登录会话签名，值本身多长、多随机并不重要，**关键是只有你自己知道**。
> 直接填 `web3hennamail` 这种随手打的字符串完全够用，也好记。
> 唯一要注意的是部署后别改——改了会让所有已登录用户被迫重新登录。
> 它同时是 `/api/init/<JWT_SECRET>` 这条初始化接口的口令，所以别泄露。

### 部署后的收尾（DNS 侧， unavoidable）

1. Cloudflare 控制台 → 域名 → **Email → Email Routing**，开启并把 MX 指向 Cloudflare。
2. Routing rules 中把目标地址 / Catch-all → **Send to Worker** → 选 `henna-mail`。
3. 访问 `https://<你的域名>/api/init/<JWT_SECRET>` 完成建表（脚本与 Actions 已自动调用，也可手动兜底）。
   用本文的示例值就是：`https://<你的域名>/api/init/web3hennamail`
   若 CI 日志出现 `::warning:: 自动初始化未成功`，多半是 workers.dev 主机名 DNS 还没生效——
   Worker 其实已经部署好了，等 2~3 分钟手动打开上面那个地址即可，不需要重新部署。

## 六、本地开发

```bash
cd worker && npm i && npm run d1:local   # 本地 SQLite 建表
cd worker && npm run dev                 # http://localhost:8787
cd web    && npm i && npm run dev        # http://localhost:5173 (代理 /api 到 8787)
```

首次注册的用户自动成为 `admin`。

## 七、界面预览

顶部已列出全部页面。编号对应关系：

| 编号 | 页面 |
|---|---|
| `01-inbox` | 收件箱 |
| `02-compose` | 写信 · 分发 |
| `03-addresses` | 邮箱地址 |
| `04-providers` | 发信服务商 |
| `05-rules` | 分发规则 |
| `06-analytics` | 分析 |
| `07-admin` | 管理后台 |
| `08-system` | 系统设置 |
| `09-login` | 登录页（云层背景） |
| `10-mobile` | 移动端 |
| `11-sidebar-collapsed` | 侧边栏收起 |
| `12-email-field` | 邮箱后缀输入（单域名 / 多域名收起 / 展开） |
| `13-nav-permission` | 未登录纯净登录页 + 普通用户收窄导航 |
| `14-all-inbox` | 全部收件箱（管理员专用，按用户筛选） |
| `15-mail-hub` / `16-invites` | 邮箱汇总页（地址 / 日志 / 分析）、邀请码独立页 |
| `17-spam-box` / `18-ai-settings` | 垃圾箱、Workers AI 侦测设置 |
| `23-inbound-config` / `24-inbound-log` | 收信通道设置、入站日志 |
| `25-brevo-setup` | Brevo Inbound Parsing 一键创建 webhook |
| `26-setup-guide` | 开始使用引导页（四步带打勾） |
| `27-compose-guide` | 写信页：发不出信时的引导横幅 + 最近联系人 |
| `28-providers-guide` | 服务商空态：注册 / 拿 Key / 验证域名入口 |
| `29-tech-inbox` | 科技外观：深色网格底 + 顶部 HUD 状态条 |
| `30-tech-detail` | 空壳 HTML 邮件回退到纯文本正文 |
| `31-style-settings` | 系统设置：科技夜航 / 清爽浅色 一键切换 |
| `20-landing-hero` / `21-landing-why` / `22-landing-cta` | 落地页（首屏 / 為什麼寫 / CTA） |

预览图由 `tools/shot-mock.mjs` 用 mock 数据渲染，**非线上实例**。
登录页的云层由 `tools/render-shader.py` 在 CPU 上复算同一份 GLSL 后合成
（沙盒内的 Chromium 没有可用的 WebGL）。

## 八、开放 API

所有 `/api/*` 均可用 `Authorization: Bearer <jwt>` 或 `X-Api-Key: <key>` 调用：

```bash
curl -X POST https://<domain>/api/send \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"from":"a@your.domain","to":["b@example.com"],"subject":"hi","html":"<b>hi</b>"}'
```

## 九、测试

```bash
cd worker
npx esbuild src/test/smoke.ts --bundle --format=esm --platform=node --target=node20 --outfile=/tmp/smoke.mjs
node /tmp/smoke.mjs     # 12 passed, 0 failed

# Resend webhook 回归（用官方文档的原始 payload 跑完整路由）
npx esbuild src/test/inbound-resend.ts --bundle --format=esm --platform=node --target=node20 --outfile=/tmp/ir.mjs
node /tmp/ir.mjs        # 36 passed, 0 failed
```

## 九·五、界面风格

**科技夜航**（默认）：深色底 + 极细网格 + 发光边框与激活指示条 + 顶部 HUD 状态条
（`SYS.ONLINE`、托管域名、秒级时钟、节点标识），等宽字体与角标做仪表盘质感。
不用蓝紫渐变，科技感来自结构线与状态信息。

**清爽浅色**：白卡片 + 浅灰底，无 HUD 状态条。

切换方式二选一：

- 侧边栏底部「科技外观 / 清爽浅色」快捷按钮 —— 管理员改全站，普通用户只改自己这台设备
- 系统设置 → 主题 → 顶部两张风格卡片（一键换预设 + 保存）

风格由设置项 `ui_style` 决定。科技外观下即使 setting 表里还留着早期改过的浅色主题色，
也会以深色为准，不会出现「选了科技却还是浅蓝后台」。配色仍可在下面的预设 / 取色器里自由改。

---

## 十、常见问题（来自真实反馈）

### 两个域名分属两个 Resend 账号，加了两个 API Key

**不用担心「哪个域名填哪个接口」——webhook 端点只有一个，两个账号都填同一个 URL：**

```
https://你的域名/api/inbound/resend?key=<收信通道页面显示的密钥>
```

在**每个** Resend 账号的 Webhooks 里各建一条 endpoint，都指向上面这个地址，
只订阅 `email.received`。`MAIL_DOMAINS` 里两个域名照常填，不用做域名到 URL 的分配。

关键在**正文回拉**：`email_id` 只在它所属的那个账号里有效。旧版取 Key 用的是
`ORDER BY id LIMIT 1`，永远只用第一个账号的 Key，第二个账号的信一律 404 →
存成 0 B 空壳信。现在会收集所有已启用的 Resend 服务商 Key（设置页手填的也支持
逗号分隔多个），**逐个试到成功为止**，附件也用同一个 Key 拉。

想省掉试错，可在**站点管理 → 收信通道 → 域名 → 账号映射**填：

```
r0.us.ci=re_账号A, v-1.top=re_账号B
```

命中收件域名时直接用对应账号。留空也没问题，自动试全部。
「立即拉取」和定时拉取会**按账号分别拉各自的列表**，不会漏掉第二个账号的信。
设置页会显示「检测到 N 个 Resend 账号」。

### 邮件收到了却是 0 B，打开显示「没有可显示的正文」

不是发件方没写正文，是**正文还没拉回来**。

Resend 的 `email.received` 只给元数据，正文要另调 `GET /emails/receiving/:id`。
如果当时没配 API Key、或回拉超时，系统会把信存成 0 B 的空壳（主题、发件人、
附件都完整），界面此前还会误导地写「发件方只给了空壳 HTML」。

现在三层都能补回来：

1. **打开邮件详情** → 点「重新拉取正文」（按 `external_id` 单封回拉）
2. **站点管理 → 收信通道 → 立即拉取** → 批量补全，返回里会显示「补回正文 N 封」
3. **配好 API Key 后**，webhook 重放或定时拉取命中重复信时会自动补写正文

底层逻辑：重复投递不再无条件 `return duplicate`，先检查那封信正文是否为空，
空且这次拿到了正文就 `UPDATE` 回去；**查不到原行时一律不覆盖**，避免动到已有正文。

顺带修了入站日志被「重复」刷屏的问题：同一事件 1 小时内只留一条 duplicate 日志。
之前「立即拉取」每次 20 封、cron 每天 20 封、Resend 还会重放，很快就把
最近 30 条日志占满，真正有用的投递记录反而被挤掉。

### 订阅了 Resend 的 `email.received`，邮件还是看不到

这是个真 bug，已修。官方 payload 里 `to` 和 `received_for` 不是一回事：

```json
{
  "type": "email.received",
  "data": {
    "email_id": "56761188-...",
    "from": "onboarding@resend.dev",
    "to": ["delivered@resend.dev"],
    "received_for": ["forwarded@example.com"],
    "message_id": "<111-222-333@email.example.com>",
    "subject": "Sending this example"
  }
}
```

- `data.to` = **Resend 分配给你的入站地址**
- `data.received_for` = **邮件原本发给谁**，取自 `Received` 头的 `for` 子句

旧版只拿 `data.to` 做归属匹配，于是转发过来的每封信都被判
「收件地址无人认领」丢弃 —— 表现就是订阅了事件却一封都看不到，且**只有 Resend 通道有问题**
（Postmark / Brevo 的 webhook 直接给完整收件人，不受影响）。

现在的匹配候选：`to` + `received_for` + `cc` + `bcc`，外加回拉正文时从
`Delivered-To` / `X-Original-To` / `Received: ... for <...>` 头里兜出来的原收件人。
候选只用于「这封信属于谁」，不污染界面上的收件人字段。
`/pull` 主动拉取与 cron 走的是同一个解析器，所以也一并修好。

**把之前丢的信找回来**：到 **站点管理 → 收信通道 → 立即拉取**。
Resend 会把收到的邮件存着，即使 webhook 当时没入库也能补回来；
去重靠 `email_id`，不会重复。

**排查顺序**：入站日志现在会记下每一种「没进门」的情况 ——
`密钥拒绝`、`已忽略`（别的事件类型 / 探测请求）、`已丢弃`（并附上**尝试过的候选地址**）、
`已入库`（附回拉失败 / 未配 Key 的降级原因）。
一个 endpoint 同时订阅 `email.sent` / `email.delivered` 等事件也不会被误当成来信入库。

另外顺手修了两处：Resend 的 `headers` 是对象而不是数组（之前 `Message-ID` 永远取不到）；
`message_id` 带尖括号时会与回拉结果口径不一致（现在统一去掉尖括号）。

### 能收信，但发不了邮件

九成是没接发信服务商。到 **站点管理 → 发信服务商** 加一个 Resend 或 Brevo：

1. 注册后在后台建一个 API Key（Resend：`API Keys`；Brevo：`SMTP & API → API Keys`）
2. 回站点点「添加服务商」，类型选对应的一家，把 Key 粘进去保存
3. 如果之前只加了「自测通道」，把它停用或删掉 —— 它不会真的投递

另外确认自己有邮箱地址（写信页「发件地址」下拉不是空的），且发件地址属于本人：
系统不允许用别人的地址发信，管理员也一样。`/setup` 会把这几项逐条打勾。

### 发出去的信都进垃圾箱

这跟 Henna Mail 无关，信誉分记在发信商那边。按顺序查：

1. **在发信商后台验证发件域名**，把它给的 `SPF` / `DKIM` / `DMARC` 三条 DNS 记录加好，等生效
2. 发件人用你验证过的域名，别用 `workers.dev`、QQ、Gmail 这类不属于自己的地址
3. 第一封发给自己看落点；正文别一上来堆链接、全大写、「免费中奖」这类词
4. 还是收不到，去 Resend / Brevo 的**投递日志**看拒收原因，那里最准

发信服务商页和 `/setup` 里都放了同样的说明卡片。

### 「不能将绑定添加到只有静态资产的 Worker」

这是 **Cloudflare Dashboard 的提示**，不是本项目报错。它出现在你到控制台里，
给一个**只上传了静态文件、没有 Worker 脚本**的项目手动加 D1 / KV / Email Routing 绑定时。

Henna Mail 的 `wrangler-action.toml` 里同时有：

```toml
main = "src/index.ts"     # 真有 Worker 脚本
[assets]
directory = "./dist"      # 前端静态资源
```

所以它是「带脚本的 Workers 项目」，不是纯静态 Worker。而且 **D1 / KV / R2 / AI 绑定都由部署脚本写入配置，
不需要也不应该去面板手动加**。真在别的项目遇到这句，给那个 Worker 补一个 `main` 脚本重新部署即可。

### 有时候邮件看不到

三种最常见的情况，现在界面都会直接告诉你，不再让人对着列表猜：

| 现象 | 原因 | 界面上的提示 |
|---|---|---|
| 只看到前 50 封，更旧的不见了 | 早期列表默认 `limit=50` 且没有加载更多 | 底部「已显示 N / 总数」+「加载更多」按钮 |
| 某些信完全不在收件箱 | Workers AI 判成垃圾后默认隐藏 | 顶部「N 封被判为垃圾已隐藏 · 去垃圾箱」 |
| 信根本没进来 | 收件地址没在「邮箱地址」里登记，被丢弃 | 顶部「近 7 天有 N 封因收件地址未登记未投递 · 查看入站日志」 |
| 点开邮件一片空白 | 发件方只给了空壳 HTML，把真正的纯文本正文盖住了 | 自动回退到 `text_body`；两者都空时明示「没有可显示的正文」 |

后端新增 `/message/meta`，用与列表**完全相同**的筛选条件算总数、隐藏垃圾数、未投递数，
避免「共 N 封」和列表对不上。重复投递现在也会写进入站日志（之前直接 return，排查时一片空白）。
邮件 HTML 在 `v-html` 之前会做一次轻量清洗，去掉脚本、事件属性与 `javascript:` 协议。

### 感觉没 Cloud Mail 通俗

补了 `/setup` 引导页：四步大白话、每步带状态、Resend / Brevo 的注册与拿 Key 链接直接给、
能一键发测试信；写信页顶部也会在「发不出信」时把原因和入口说清楚，不再让人对着空表单猜。

---

## License

MIT
