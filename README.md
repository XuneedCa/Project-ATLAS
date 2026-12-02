<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo-light.svg" />
  <img src="./assets/logo-light.svg" alt="ATLAS Logo" width="112" height="112" />
</picture>

# ATLAS

**ATLAS Tools Learning And Science**

面向校园的公益学术 AI 助手平台（IB CAS 独立项目）

[![Next.js](https://img.shields.io/badge/Next.js-15-13161B?style=flat-square&logo=nextdotjs)](https://nextjs.org/)
[![Prisma](https://img.shields.io/badge/Prisma-SQLite-4C82B6?style=flat-square&logo=prisma)](https://www.prisma.io/)
[![Docker](https://img.shields.io/badge/Docker-Ready-2D6094?style=flat-square&logo=docker)](./docker-compose.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-5E6670?style=flat-square)](./LICENSE)

**中文** · [English](./README_EN.md)

</div>

---

## 项目简介

**ATLAS** 是一个面向高中校内同学的公益性 **IB CAS**（Creativity & Service）独立项目，旨在提供一个**校内直连、额度可控、隐私零留存、符合学术诚信**的 AI 学术辅助平台。

学生使用校园白名单邮箱与专属邀请码一对一绑定后，即可在统一界面内调用多供应商大模型，辅助完成文献梳理、概念解析、公式推导（KaTeX）与代码排查。系统在服务端不保存任何日常对话正文，并内置三层内容安全审核与「审完即焚」的误报申诉闭环。

---

## 核心特性

### 1. 多模型统一流式网关
- 统一归一化 SSE 流式输出，支持 **Google Gemini**、**DeepSeek**（含推理过程折叠展示）、**OpenAI**、**Anthropic Claude** 及任意 **OpenAI 兼容端点**（OpenRouter / Qwen / SiliconFlow / Ollama 等）。
- 管理员可在 `/admin` 后台实时拉取上游模型目录、勾选发布至学生端，并独立配置每个模型的扣费倍率（`0.1×` – `50×`）。
- 支持多供应商 API Key 与端点在线热更新，无需重启服务。

### 2. Privacy by Design（零正文落盘）
- **日常对话不落盘**：服务端 `UsageLog` 仅记录脱敏后的调用次数、Token 消耗、状态与满意度评价，**绝不存储任何聊天正文或提问文本**；对话历史仅保存在用户本地浏览器。
- **拦截不留痕**：触发安全拦截的违规提问在服务端直接丢弃，不写入数据库。
- **误报申诉「审完即焚」**：仅当同学认为属于历史、生物等正常学术探讨而**主动点击 `👎` 授权申诉**时，单条文本才会临时进入 `AppealQueue`；管理员裁决（平反或驳回）后，系统立即将该文本置为 `null` 物理销毁。

### 3. 三层安全防线与 IB 学术诚信护栏
1. **第 1 层 — 本地极速过滤（0ms）**：内存级敏感词与越狱指令正则预检，先比对管理员维护的「学术免审白名单」以减少学科误伤。
2. **第 2 层 — 前置 AI 语义审核**：调用轻量模型对当前提问及多轮对话历史进行极速 JSON 语义分类，识别隐喻、谐音与上下文夹带绕过。
3. **第 3 层 — 原生安全锁与苏格拉底引导**：开启底层最高安全阈值，并在服务端强制注入学术诚信 `systemInstruction`，引导 AI 协助拆解思路、推导步骤与排查 Bug，拒绝直接代写整篇 IA / EE / TOK 论文。
4. **三振自动冻结**：单账号单日累计触发拦截达阈值（默认 3 次）自动冻结 24 小时。

### 4. 校园准入控制与防刷闭环
- **分段式白名单邮箱**：前端采用「前缀输入 + `@域名` 白名单下拉选择」，前后端双重校验允许注册的校园域名后缀。
- **先验码、再发信**：请求发送 6 位邮箱验证码（OTP）前，服务端先校验邀请码是否处于 `UNUSED` 状态，防止恶意消耗 SMTP 额度；OTP 限制最多尝试 5 次并采用恒定时间比对。
- **1:1 永久绑定与单设备锁**：注册成功后邀请码即刻绑定并失效；通过 `HttpOnly` 签名 Cookie 与 `activeSessionId` 限制同一时间单设备在线，防止账号外借。

### 5. 加权 Token 百分制计费与硬熔断
- 采用**每日折算 Token 预算**（默认 `50,000` / 天，支持后台调整）与百分比进度展示；安全拦截与零输出异常不扣费。
- 内置单用户每分钟请求限流（默认 `10 RPM`）、单用户并发请求锁（防竞态穿透配额）以及全站每日 Token 硬熔断阈值（`GLOBAL_DAILY_TOKEN_LIMIT`）。

### 6. 独立 `/admin` CAS 管理看板
- 学生端（`/`）与管理端（`/admin`）彻底分离，支持双端独立的 Neo-Swiss 浅色 / 曜石深色主题。
- 提供累计服务人数、总请求量、Token 吞吐、**同学回答满意度（`👍` 好评率）**统计，支持一键导出 CSV 报表用于 IB CAS 结项汇报。

---

## 混合云与安全架构

系统支持两种部署拓扑，通过环境变量 `GEMINI_BASE_URL` 切换：

- **拓扑 A（大陆服务器 + Cloudflare Worker）**：国内同学直连大陆轻量服务器获得低延迟体验；Gemini 请求由后端附加 `X-Internal-Auth` 签名经 [`cloudflare-worker/worker.js`](./cloudflare-worker/worker.js) 边缘中继转发。
- **拓扑 B（香港 / 新加坡服务器直连）**：海外节点无需备案，Docker 单机直接访问各上游模型官方 API。

```mermaid
flowchart LR
    Student["学生浏览器 (/)"] -->|HTTPS + HttpOnly Cookie| Next["ATLAS Next.js 服务端\n鉴权 / 限流 / 并发锁 / 计费"]
    Next --> L1["1. 本地词库 + 学术白名单"]
    L1 --> L2["2. 前置 AI 语义审核"]
    L2 --> L3["3. 系统提示词注入"]
    L3 -->|拓扑 B 直连| Upstream["Gemini / DeepSeek / OpenAI / Claude"]
    L3 -->|拓扑 A X-Internal-Auth| CF["Cloudflare Worker"] --> Upstream
    Next -.->|仅脱敏流水 / 无正文| DB[("SQLite (Prisma)")]
```

---

## 快速开始

### 方式一：Docker Compose 一键部署（推荐）

```bash
# 1. 克隆仓库并进入目录
git clone https://github.com/XuneedCa/Project-ATLAS.git
cd Project-ATLAS

# 2. 复制并填写环境变量
cp .env.example .env
```

编辑 `.env`，**生产环境请务必设置强随机值**：
- `SESSION_SIGNING_SECRET`：32 位以上随机签名密钥（生产环境缺失将拒绝启动）
- `ADMIN_DASHBOARD_CODE`：`/admin` 管理员后台访问口令
- 至少配置一个模型供应商 Key（如 `GEMINI_API_KEY`、`DEEPSEEK_API_KEY`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY` 或 `CUSTOM_OPENAI_*`），也可启动后在 `/admin` 内热配置

```bash
# 3. 构建并启动服务（默认监听 3000 端口）
docker compose up -d --build

# 4. 查看运行日志
docker compose logs -f atlas-web
```

启动后访问：
- 学生端：`http://localhost:3000/`
- 管理后台：`http://localhost:3000/admin`（首次进入后请在「模型管理与勾选」页签点击「拉取模型列表」并勾选需要向学生开放的模型）

### 方式二：本地开发启动

环境要求：**Node.js 20+**

```bash
npm install
cp .env.example .env
npx prisma generate
npm run db:push
npm run dev
```

常用脚本：
- `npm run typecheck` — TypeScript 静态类型检查
- `npm run build` — 生成 Prisma Client 并构建 Next.js 生产产物
- `npm run db:studio` — 打开 Prisma Studio 查看本地 SQLite 数据

### 方式三：零配置前端演练

无需启动后端，直接在浏览器中打开 [`index.html`](./index.html) 即可进入离线演示模式，体验 Neo-Swiss 交互界面、白名单邮箱组合输入、KaTeX 公式排版与管理端交互逻辑。

---

## 仓库结构

```text
atlas/
├── assets/                   # 项目矢量 Logo（深浅双色 SVG）
├── cloudflare-worker/        # 拓扑 A 海外边缘流式中继 Worker
├── prisma/
│   └── schema.prisma         # 9 张 SQLite 数据表（物理隔离聊天正文）
├── src/
│   ├── app/
│   │   ├── route.ts          # 学生端入口 (/)
│   │   ├── admin/route.ts    # 管理员后台入口 (/admin)
│   │   └── api/              # auth / chat / appeal / models / bootstrap / admin / health
│   └── lib/
│       ├── providers.ts      # 多供应商统一流式网关与 SSRF 校验
│       ├── moderation.ts     # 三层内容安全审核与 IB 学术诚信护栏
│       ├── security.ts       # scrypt 密码摘要、HMAC 会话签发与 Cookie 鉴权
│       ├── rate-limit.ts     # 内存滑动窗口限流器
│       ├── settings.ts       # 系统提示词、模型目录与加权 Token 计费
│       ├── mailer.ts         # SMTP 验证码发信
│       └── bootstrap.ts      # 数据库初始化与旧版配额无损迁移
├── index.html                # 学生端单页前端
├── admin.html                # 管理后台单页前端
├── docker-compose.yml        # 容器编排配置
├── Dockerfile                # 多阶段生产镜像构建
└── .env.example              # 环境变量标准模板
```

---

## 项目文档

- [PRD.md](./PRD.md) — 需求背景、核心业务闭环与系统规格说明
- [HANDOVER.md](./HANDOVER.md) — 工程交接手册、Git 工作流与安全红线
- [CHANGELOG.md](./CHANGELOG.md) — 从 v0.1.0 到 v1.4.1 的完整版本演进记录

---

## 后续规划 (Roadmap)

- [ ] **校内课业 RAG 检索增强**：接入学科历年资料与 Data Booklet 向量检索，辅助精准公式与文献引用
- [ ] **多模态题目图片 / 公式 OCR**：支持拍照上传草稿或试卷，提取 LaTeX 公式后发起启发式推导
- [ ] **CAS 导师只读观察视图**：为带队导师提供无写权限的只读数据看板，便于阶段性审阅

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
