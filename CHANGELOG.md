# 变更日志 (CHANGELOG) — ATLAS (ATLAS Tools Learning And Science)

本文件记录 **ATLAS**（校园公益学术 AI 助手 · IB CAS 独立项目）从需求定义、架构演进到代码交付的全部版本历史。

---

## [v1.4.1] - 2026-12-02 — 全站安全审计与纵深加固

### 新增 (Added)
- **内存滑动窗口速率限制器（[src/lib/rate-limit.ts](src/lib/rate-limit.ts)）**：
  - 新增有界内存限流模块（`checkRateLimit` / `isRateLimited` / `recordRateLimitHit` / `resetRateLimit` / `getClientIp`），按客户端 IP 与邮箱账号维度防护暴力破解与高频刷接口，并在 Map 超过阈值时自动清理过期条目防止内存泄漏。
- **OTP 失败尝试计数（[prisma/schema.prisma](prisma/schema.prisma)）**：
  - `EmailVerification` 新增 `attempts Int @default(0)` 字段，限制单条 6 位验证码最多尝试 5 次。

### 变更与安全加固 (Security & Changed)
- **消除硬编码回退密钥与口令并收紧认证边界（[src/lib/security.ts](src/lib/security.ts)、[src/app/api/auth/route.ts](src/app/api/auth/route.ts)、[src/app/api/admin/route.ts](src/app/api/admin/route.ts)）**：
  - 移除 `SESSION_SIGNING_SECRET`（`"atlas-dev-signing-secret-change-in-production"`）与 `ADMIN_DASHBOARD_CODE`（`"atlas-admin-2026"`）的硬编码回退值；生产环境缺失强签名密钥时直接 Fail-Closed 抛出异常，非生产环境使用单进程随机生成的临时密钥；未配置管理员口令时禁用管理员登录。
  - 移除 `verifyAdminRequest` 中未经限流的 `X-Admin-Code` 请求头鉴权回退，统一仅认可签名 `HttpOnly` Cookie（`atlas_admin`）。
  - 停止在 `REGISTER_BIND` / `LOGIN` / `RESET_PASSWORD` 的 JSON 响应体中返回 `sessionToken`，并移除 `extractSessionToken` / `authenticateUser` 对请求体 `sessionToken` 回退参数的接收，彻底收口至 `HttpOnly` Cookie 与 `Bearer` 请求头。
  - 为 `ADMIN_LOGIN`（8 次/15 分钟/IP）、`SEND_OTP`（5 次/15 分钟/IP）、`LOGIN`（15 次/15 分钟/IP 及单账号连续失败 5 次锁定）、`REGISTER_BIND`（10 次/15 分钟/IP）、`RESET_PASSWORD`（10 次/15 分钟/IP）及 `/api/appeal`（[src/app/api/appeal/route.ts](src/app/api/appeal/route.ts)，20 次/分钟/用户）补全限流；OTP 校验改用恒定时间比对 `safeEqualStrings` 并在失败 5 次后作废验证码。
  - 管理员邀请码生成熵增至 40 bit（`randomBytes(5)`，含唯一冲突重试），并对 `UNFREEZE_USER` / `BOOST_QUOTA` 补全空 ID 与用户存在性校验、`ADD_DOMAIN` 描述长度截断及 `CLEAR_PROVIDER_CONFIG` 供应商白名单校验。
- **SSRF 防护、上游账单与对话安全加固（[src/lib/providers.ts](src/lib/providers.ts)、[src/lib/moderation.ts](src/lib/moderation.ts)、[src/app/api/chat/route.ts](src/app/api/chat/route.ts)）**：
  - 新增 `validateProviderBaseUrl()`（校验并在 `SAVE_PROVIDER_CONFIG` 及每次上游 `fetch` 前执行），强制拦截云厂商元数据地址（`169.254.169.254` 等）、内网私网 IP 段及生产环境非 HTTPS 端点。
  - 为 OpenAI / DeepSeek / Custom 对话请求补齐服务端 `max_tokens` 上限（常规 `2048`、推理模型 `4096`），并在 `/api/chat` 增加单用户并发请求锁（`activeChatUsers`，覆盖非流式、SSE 完成及 `cancel()` 断开），防止并发竞态（TOCTOU）穿透每日配额与全站熔断阈值；同步限制 `history` 总字符上限（12,000）与 `rpmWindowMap` 定期清理。
  - 第 1 层与第 2 层内容安全审核（`runLayer2AISemanticModerator`）扩展至检查多轮对话 `history` 中的历史用户提问，防止通过上下文历史夹带违规指令绕过审核。
- **生产初始化、OTP 预览与错误脱敏（[src/lib/mailer.ts](src/lib/mailer.ts)、[.env.example](.env.example)、[src/lib/bootstrap.ts](src/lib/bootstrap.ts)、[src/app/api/bootstrap/route.ts](src/app/api/bootstrap/route.ts)、[src/app/api/health/route.ts](src/app/api/health/route.ts)）**：
  - `shouldExposePreviewOtp()` 在 `NODE_ENV === "production"` 时强制返回 `false`，`.env.example` 默认将 `SMTP_DEV_PREVIEW` 设为 `"false"`。
  - `bootstrap.ts` 默认允许域名移除公共邮箱 `qq.com`，且示例邀请码 `STARTER_INVITE_CODES` 仅在非生产环境或显式设置 `SEED_STARTER_INVITES="true"` 时写入。
  - 全量移除各 API 路由 500 响应中的 `detail: String(err)` 以及 `/api/chat` 向学生端暴露的 `.env` 环境变量名和上游原始报错细节，统一仅记录服务端日志。
- **安全响应头与边缘中继加固（[next.config.mjs](next.config.mjs)、[cloudflare-worker/worker.js](cloudflare-worker/worker.js)）**：
  - 在 `next.config.mjs` 为全站路由配置 `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy`、`Permissions-Policy` 与 `Content-Security-Policy`。
  - `cloudflare-worker/worker.js` 移除 CORS 通配符 `*` 默认回退，改用恒定时间字符串比对校验 `X-Internal-Auth`，增加 `model` 标识正则校验并脱敏 502 错误响应。

### 修复 (Fixed)
- 修复 [admin.html](admin.html) 与 [index.html](index.html) 中内联事件处理器（`onclick` / `onsubmit` / `ontoggle`）直接字符串拼接动态参数可能导致的 HTML/JS 上下文 XSS 风险（包括学科白名单词条含单引号触发事件注入的漏洞），统一迁移为 `data-*` 属性与 `this.dataset.*` 读取。
- 修复 [src/lib/security.ts](src/lib/security.ts) 中 `getCookieValue` 遇到畸形百分号编码 Cookie 时抛出未捕获 `URIError` 的问题。
- 修复 [src/app/api/auth/route.ts](src/app/api/auth/route.ts) 中 `RESET_PASSWORD` 未校验账号 `BANNED` 状态与 `expiresAt` 过期时间的漏洞。

---

## [v1.4.0] - 2026-12-01 — 管理员模型筛选与加权 Token 百分制计费、对话交互动效、双端深色模式与 UI 精修

### 新增 (Added)
- **管理员可控的模型目录同步、勾选发布与倍率配置**：
  - [src/lib/providers.ts](src/lib/providers.ts) 与 [src/app/api/admin/route.ts](src/app/api/admin/route.ts)：彻底移除硬编码预设模型回退，改为仅由管理员通过 `POST /api/admin`（`REFRESH_MODELS`）实时向已配置供应商拉取模型并持久化至 SQLite `AppSetting("model_catalog")`；同步新增 `AppSetting("enabled_models")` 勾选白名单与 `AppSetting("model_multipliers")` 自定义倍率，重新拉取上游模型时自动保留既有勾选与倍率设置，防止供应商杂项模型透出到学生端。
  - [cloudflare-worker/worker.js](cloudflare-worker/worker.js)：新增 `GET /models`（带 `X-Internal-Auth` 校验）中继转发，支持拓扑 A 模式下实时拉取 Google Gemini 模型目录。
  - [admin.html](admin.html)：顶部拆分为 **「数据总览与风控」** 与 **「模型管理与勾选」**（`/admin#models`）双页签，新增「拉取模型列表」、按供应商/状态/关键词筛选、分组全选/取消、单模型倍率调节（`0.1`–`50×`）与全局默认每日折算 Token 限额设置。
- **对话重试、停止生成与思考/流式动效**：
  - [index.html](index.html)：新增助手消息「重试」（`retryAssistantMessage()`）与流式生成中「停止」按钮（`abortCurrentStream()` / `#chatStopBtn`）；补齐等待首字与推理阶段的动效（三柱律动条 `.atlas-thinking-bars`、扫光线 `.atlas-sweep-line`、`100ms` 实时计时器与保留手动折叠状态的 `reasoning` 推理区块）、就地 DOM 增量流式渲染（`updateStreamingMessageDom()` + 钴蓝闪烁光标 `.atlas-stream-cursor`）以及输入框聚焦底线展开动效（`.composer-wrap::after`）。
- **Neo-Swiss 曜石深色模式（双端独立默认策略）**：
  - [admin.html](admin.html) 与 [index.html](index.html)：实装零闪烁 `<head>` 内联主题引导脚本与完整深色变量体系；管理员后台默认深色模式（`atlas_theme_admin`，顶部 `#adminThemeBtn` 切换），学生端默认浅色模式（`atlas_theme_student`，桌面侧栏 `#railThemeBtn` 与移动端顶栏 `#mobThemeBtn` 切换）。

### 变更与优化 (Changed)
- **全站计费升级为「加权 Token 百分制限额」**：
  - [src/lib/settings.ts](src/lib/settings.ts)、[prisma/schema.prisma](prisma/schema.prisma)、[src/lib/bootstrap.ts](src/lib/bootstrap.ts) 与 [src/lib/security.ts](src/lib/security.ts)：废弃旧版按次「点数」规则，启用默认 **50,000 折算 Token/天**（支持后台热配置 `default_daily_token_budget`）与 `computeQuotaPercentage()`（精度 `0.1%`）；通过 `AppSetting("quota_unit_version")` 实现旧版点数邀请码与账号的无损一次性自动迁移（如 `50 → 50,000`、`100 → 100,000`）。
  - [src/app/api/chat/route.ts](src/app/api/chat/route.ts)：发送前校验剩余预算，安全拦截（`BLOCKED`）与零输出异常均不扣费；流式结束后按真实 `totalTokens × tokenMultiplier`（默认轻量 `1×` / 推理 `2×` / 旗舰 `5×`，无 usage 返回时按字符估算兜底）结算，并通过 SSE `done` 事件实时回传最新 `remainingPercent`。
  - [admin.html](admin.html) 与 [index.html](index.html)：管理端账号风控区改用剩余百分比与折算用量展示（追加按钮调整为「追加 +25,000 Token」）；学生端侧栏、窄轨、模型下拉框与 SSE 事件同步切换为百分比与 `× 倍率` 标识。
- **学生端界面精简与 `/unslop` 视觉精修**：
  - [index.html](index.html)：移除对话侧边栏预置「演练场景」示例（`triggerPresetPrompt()`）及学生端 `#refreshModelsBtn` / `refreshModelsList()`（学生端 `/api/bootstrap` 与 `/api/models` 改为仅读取数据库已发布列表，空状态提示更新为「暂无可用模型，请联系管理员在后台同步」）。
  - [index.html](index.html)：完成 `1440×900` 桌面端视觉精修——统一标题字重由 `font-black`（900）调整为 `font-semibold`（600）、收紧首屏副标题中文字距（`0.18em` → `0.02em`）、英文小标改为句首大写（`Scroll` / `Workspace` / `Principles`）、`.bar-deco` 与 `.bento-grid`（`gap: 16px`）及字号对齐 4px 网格；主 CTA「进入学术对话」增加浅纸底 `.hero-action-primary` 拉开与次按钮层级；统一 SVG 线宽至 `1.5` 并替换字符箭头 `↘`；展台切换栏收敛为 `4px`/`3px` 建筑圆角；额度进度条动画由 `width` 改为 GPU 合成的 `transform: scaleX(...)`。
- **仓库安全加固与 Git 初始化**：
  - [.gitignore](.gitignore)：补全 `.env`、`.env.*`（仅保留 `!.env.example`）、`prisma/atlas.db*`、`*.db*`、`*.sqlite*`、`*.tsbuildinfo`、`cloudflare-worker/.dev.vars` 等忽略规则，初始化 SHA-256 本地 Git 仓库并关联远程 `XuneedCa/Project-ATLAS`。

### 修复 (Fixed)
- 修复 [index.html](index.html) 展台「安全拦截与用量」卡片中大号指标数字（如 `100.0%`）溢出截断的问题（调整字号为 `28px`/`30px` 并补充 `min-w-0`）。
- 修复 [index.html](index.html) 桌面端切入 `#chat` 对话页时底部 `#siteFooter` 露边并触发外层滚动条的问题（切换至对话视图时在桌面端隐藏 `#siteFooter`，保持对话台贴合 `100vh`）。
- 修复 [src/lib/providers.ts](src/lib/providers.ts) 语义审核选模型时优先匹配已启用/已同步列表的问题。

---

## [v1.3.0] - 2026-11-30 — Next.js 全栈后端落地、多供应商流式网关与前后台双页拆分

### 新增 (Added)
- **Next.js 15 全栈工程骨架与容器配置**：
  - 补齐 [package.json](package.json)、[tsconfig.json](tsconfig.json)、[next.config.mjs](next.config.mjs)（`output: "standalone"`）、[Dockerfile](Dockerfile) 与 [.gitignore](.gitignore)。
- **Prisma SQLite 真实持久化与安全基础设施**：
  - 扩展 [prisma/schema.prisma](prisma/schema.prisma)：保留 7 张零聊天正文表并新增 `User.lastResetDate`（UTC+8 零点重置）、`UsageLog.provider`、`ProviderConfig`（多供应商 Key/端点热配置）与 `AppSetting`（系统提示词热配置），补充 [prisma/seed.ts](prisma/seed.ts) 与 [src/lib/bootstrap.ts](src/lib/bootstrap.ts)。
  - 新增 [src/lib/prisma.ts](src/lib/prisma.ts)、[src/lib/time.ts](src/lib/time.ts)、[src/lib/security.ts](src/lib/security.ts)（`scrypt` 随机盐密码哈希、HMAC-SHA256 `HttpOnly` 会话锁与管理员口令鉴权）与 [src/lib/mailer.ts](src/lib/mailer.ts)（SMTP 发信及本地开发预览模式）。
- **多供应商 SSE 流式网关与实时模型拉取**：
  - 新增 [src/lib/providers.ts](src/lib/providers.ts)，统一归一化 SSE 协议并支持 Google Gemini（直连及 Cloudflare Worker `X-Internal-Auth` 中继）、DeepSeek（含 `reasoning_content` 推理过程折叠展示）、OpenAI、Anthropic Claude 及自定义 OpenAI 兼容端点。
  - 实现从各已配置供应商 `/models` 接口实时拉取可用模型并自动推断扣点权重（带 5 分钟缓存、单飞请求去重及预设回退）。
- **用户端与管理员控制台双页拆分及完整 API**：
  - 拆分为独立学生端 `/`（[src/app/route.ts](src/app/route.ts) → [index.html](index.html)）与独立管理员后台 `/admin`（[src/app/admin/route.ts](src/app/admin/route.ts) → [admin.html](admin.html)），学生端彻底移除管理员入口、视图与 JS 逻辑。
  - 新增 [src/app/api/health/route.ts](src/app/api/health/route.ts)、[src/app/api/bootstrap/route.ts](src/app/api/bootstrap/route.ts)、[src/app/api/models/route.ts](src/app/api/models/route.ts)、[src/app/api/admin/route.ts](src/app/api/admin/route.ts) 与 [src/app/api/admin/export/route.ts](src/app/api/admin/export/route.ts)。
  - `/admin` 支持口令解锁、多供应商 API Key / Base URL 在线热配置（密钥脱敏回显）、系统提示词在线编辑（支持 `{{model}}` 动态注入、恢复默认与未保存草稿防覆盖）、误判申诉「审完即焚」、学科白名单词条增删、域名白名单、邀请码生成/作废、账号解封/追加额度及 CAS CSV 报表导出。

### 变更与优化 (Changed)
- **后端核心接口持久化重构**：将 [src/app/api/auth/route.ts](src/app/api/auth/route.ts)、[src/app/api/chat/route.ts](src/app/api/chat/route.ts)、[src/app/api/appeal/route.ts](src/app/api/appeal/route.ts) 从内存演示数据重构为真实的 Prisma SQLite 事务读写，并接通多供应商实时 SSE 流式响应与原子配额扣减/失败退点。
- **前端联调接线**：[index.html](index.html) 联机模式下自动拉取 `/api/bootstrap`、按供应商分组渲染模型下拉框（支持手动「刷新」）、实时流式渲染 Markdown/KaTeX/代码块与推理过程，并保留 `file://` 离线演示回退。
- **重写默认系统提示词**：重构 [src/lib/moderation.ts](src/lib/moderation.ts) 的 `DEFAULT_SYSTEM_PROMPT` 并新增 [src/lib/settings.ts](src/lib/settings.ts)，去掉生硬人设包装、中英混杂公文腔与 Emoji 堆砌，支持每次请求动态注入当前底层模型 `{{model}}`。

### 修复 (Fixed)
- 修复 [src/lib/security.ts](src/lib/security.ts) 中 `buildCookieHeader` 在非 HTTPS 本地/局域网部署下误设 `Secure` 标记导致 `/admin` 解锁与登录态 Cookie 被浏览器丢弃的问题。
- 修复 [src/lib/providers.ts](src/lib/providers.ts) 与 [src/lib/moderation.ts](src/lib/moderation.ts) 中第 2 层语义审核固定优先请求 Gemini 且共用超时导致直连超时拖慢其他可用供应商的问题，改为优先复用当前对话供应商并隔离单供应商超时。
- 修复 [admin.html](admin.html) 保存供应商配置时阻塞等待 `/api/models?refresh=1` 且未禁用提交按钮导致的重复并发请求问题，并补全 `#providerStatusPanel` 离线可见性与 `#systemPromptEditor` 脏标记防覆盖保护。
- 修复 [cloudflare-worker/worker.js](cloudflare-worker/worker.js) 非流式模式下的 `?key=` URL 查询参数拼接分隔符问题。

---

## [v1.2.0] - 2026-11-29 — Neo-Swiss 学术测绘风格重构与校园自然口吻文案升级

### 变更与重塑 (Changed)
- **依据 `frontend-design` 与参考站结构重写 [index.html](index.html) 视觉体系**：
  - **去掉模板化强装饰元素**：移除所有标题末尾装饰句点 `.`、`+` 十字准星、`SPEC.01 //` 军事编号前缀、方括号英文标签及高饱和刺眼橙红。
  - **构建可折叠左侧固定导航栏与四段式节奏**：桌面端采用 `64px / 212px` 可折叠白色细线侧栏配深黑进入对话按钮（移动端自动切换顶部精简栏）；首页由深色天体子午线 Canvas 首屏、三屏交互式工作台展台、非对称 Bento 原则矩阵与校园节点收尾构成，辅以 45° 制图斜线纹理与制图钴蓝（`#4C82B6`）点缀。
  - **字体与排版优化**：选用 `Jost` + `Noto Sans SC` + `IBM Plex Mono`，为学术对话流设定 `760px` 居中阅读列宽与 `1.85` 行高，保留 KaTeX 公式渲染并对用户输入执行 `escapeHtml()` XSS 转义。
- **两轮校园产品口吻文案校准**：
  - 先移除 AI 机翻公文腔与假大空黑话，再按 `humanizer` 规范收口过度口语化叠词与破折号，统一校准为克制、平实、适合 IB 同学与 CAS 导师阅读的产品说明书口吻，并保持先验邀请码再发验证码、三层安全拦截、零正文落盘与审完即焚机制完整可用。

---

## [v1.1.0] - 2026-11-08 — 纯正瑞士国际主义设计风格 (Swiss International Style) 视觉重构

### 变更与重塑 (Changed)
- **对标 `openfrp.net/#home` 全面重构 [index.html](index.html) 视觉与排版架构**：
  - **摒弃伪瑞士 SaaS 样式**：彻底移除原版中的 `rounded-2xl` 圆角卡片、柔和阴影、浅色状态胶囊与装饰性 Emoji。
  - **实装外露建筑级网格（Exposed 1px Structural Grid）**：全站采用 `0px` 直角几何分割、1px 贯穿式实线边框与十字基准标（`+` Crosshair markers）。
  - **新增 `#home` 首屏与 `SPEC.01 ~ SPEC.04` 规格矩阵**：引入非对称巨幅无衬线标题（`免翻直连、合规、启发.`，带瑞士标志性句点 `.`）、`SCROLL // SPECIFICATIONS ↓` 引导及 `SPEC.01 // ACCESS CONTROL.` 至 `SPEC.04 // ZERO PRIVACY.` 四宫格技术规格卡片。
  - **瑞士分栏式对话台与后台**：将对话消息重构为左栏元数据（`MSG.01 // ATLAS`）+ 右栏正文的 12 列严密网格，采用纸张灰白（`#F4F4F0`）、碳黑（`#0A0A0A`）与瑞士国际橙（`#FF3300`）高对比度配色及色块反转交互。

---

## [v1.0.0] - 2026-10-21 — 初始全功能可运行版交付 (100/100 审计通过)

### 新增 (Added)
- **品牌与递归代号确立**：正式定名为 **ATLAS**（递归展开：***A**TLAS **T**ools **L**earning **A**nd **S**cience*，意为“ATLAS 赋能学习与科学”）。
- **免安装全功能交互式终端（[index.html](index.html)）**：
  - 采用 Swiss Style 网格排版与 Apple 极简设计语言，支持双击直接运行并一键切换【准入绑定】、【学术对话台】、【CAS 管理后台】三大视图。
  - 实装“左输邮箱前缀 + 右选 `@域名` 白名单下拉框”组合输入组件，自动截断非法 `@` 输入。
  - 内置“先校验邀请码有效性与域名白名单，再发送 6 位邮箱验证码”防刷交互与校园收件箱模拟弹窗。
  - 内置苏格拉底式 IB 学术启发流式回答、KaTeX 数学公式渲染、正常回答 `👍/👎` 满意度评价及被拦截提示下方的 `👎 提交误报审核` 弹窗流程。
  - 实装 CAS 管理后台：支持查看核心成果指标、一键导出 CSV 结项报表、处理 `👎` 误报申诉（支持一键平反+加入学术白名单+🔥阅后即焚销毁原文）、动态增删邮箱域名白名单、批量生成邀请码及解封冻结账号。
- **全栈后端与混合云网关源码**：
  - **[prisma/schema.prisma](prisma/schema.prisma)**：完成 `AllowedDomain`、`InviteCode`、`User`、`EmailVerification`、`UsageLog`、`AppealQueue`、`DailyCircuit` 共 7 张 SQLite 数据表建模，物理隔离日常聊天正文。
  - **[src/lib/moderation.ts](src/lib/moderation.ts)**：完成三层内容安全审核引擎（第 1 层本地敏感词与学术免审白名单豁免 + 第 2 层前置轻量 AI JSON 极速语义分类 + 第 3 层 Google 原生安全锁与 IB 学术诚信 System Prompt）。
  - **[src/app/api/auth/route.ts](src/app/api/auth/route.ts)**、**[src/app/api/chat/route.ts](src/app/api/chat/route.ts)**、**[src/app/api/appeal/route.ts](src/app/api/appeal/route.ts)**：完成四要素 1:1 绑定注册、单设备会话锁、10 RPM 速率限制、Flash(1x)/Pro(5x) 配额扣减、单日 3 次违规自动冻结及申诉裁决“阅后即焚”接口。
  - **[cloudflare-worker/worker.js](cloudflare-worker/worker.js)** & **[docker-compose.yml](docker-compose.yml)**：完成拓扑 A 海外边缘 SSE 流式转发脚本（含 `X-Internal-Auth` 校验）与云服务器容器化编排配置。

### 质量与安全审计 (Audited)
- 通过 `web_audit_tool.py` 五维静态质量与安全扫描，综合得分 **100 / 100 分（PRODUCTION_READY）**，零残缺占位符、零硬编码密钥。

---

## [v0.2.0] - 2026-10-21 — 准入绑定与三层 AI 审核/误报申诉架构升级 ([PRD.md](PRD.md))

### 变更与增强 (Changed & Enhanced)
- **账号与邀请码 1:1 绑定升级**：由最初的“仅凭邀请码登录”升级为“自定义白名单邮箱（前缀输入 + `@后缀` 下拉选择）+ 邮箱验证码 + 密码 + 邀请码”四要素一对一永久绑定注册，并新增邮箱验证码自助找回密码功能。
- **三层 AI 内容安全审核机制**：新增针对涉政、黄赌毒、暴恐违法及 Prompt 越狱指令的前置拦截网；遵循零隐私原则，拦截时**直接丢弃高危原文不落盘**，仅累加当日违规计数（满 3 次自动冻结账号 24 小时）。
- **回答评价与“仅主动点击 👎 才入列”的误报申诉闭环**：
  - 在模型回答下方加入 `👍/👎` 评价按钮，用于统计 CAS 结项报告中的“同学使用满意度”。
  - 在拦截提示下方加入 *“如果你觉得判断有误，请点击 👎（倒大拇指）以提交审核”* 引导；明确采用**仅同学主动点击 👎 授权申诉才进入后台人工审核队列**策略，且管理员裁决后自动销毁暂存提问原文（审完即焚）。

---

## [v0.1.0] - 2026-10-21 — 初始需求基线确立

### 新增 (Added)
- 确立面向高中校内同学的 IB CAS 公益学术 AI 辅助平台定位。
- 规划阿里/腾讯云大陆服务器 + Cloudflare Worker（拓扑 A）与香港/新加坡轻量服务器（拓扑 B）双混合云架构、单用户配额与全局账单硬熔断机制、以及 Privacy by Design 零隐私收集原则。
