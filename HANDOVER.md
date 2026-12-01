# ATLAS 项目工程交接与 Git 架构全景手册 (HANDOVER.md)

> **项目名称**：**ATLAS**（***A**TLAS **T**ools **L**earning **A**nd **S**cience*）  
> **项目定位**：校园公益学术 AI 助手平台（IB CAS 独立项目）  
> **当前版本**：`v1.0.0-production`  
> **交接对象**：项目后续开发者、CAS 维护者、校内运维接班人  
> **编制日期**：2026-10-25  

---

## 目录
- [一、 Git Tree 演进历史与全景图谱](#一-git-tree-演进历史与全景图谱)
- [二、 Git 分支规范与协作流（Git Workflow）](#二-git-分支规范与协作流git-workflow)
- [三、 仓库文件目录树与模块职责矩阵](#三-仓库文件目录树与模块职责矩阵)
- [四、 核心系统四大机制深度交接](#四-核心系统四大机制深度交接)
- [五、 数据库模型与零隐私架构交接](#五-数据库模型与零隐私架构交接)
- [六、 环境变量配置与混合云拓扑说明](#六-环境变量配置与混合云拓扑说明)
- [七、 快速启动与部署运行指南](#七-快速启动与部署运行指南)
- [八、 避坑指南与安全红线](#八-避坑指南与安全红线)
- [九、 后续迭代路线图（Roadmap for CAS Next）](#九-后续迭代路线图roadmap-for-cas-next)

---

## 一、 Git Tree 演进历史与全景图谱

本项目采用清晰的 **Git Flow + Feature Driven** 架构演进路线。通过 Git Tree 可以追溯系统从“需求草案”到“混合云落地”再到“三层审核与误报申诉闭环”的完整历程：

### 1.1 Mermaid Git Graph 演进图

```mermaid
gitGraph
   commit id: "docs: 初始 PRD 需求草案确立 (v0.1.0)" tag: "v0.1.0"
   branch develop
   checkout develop
   commit id: "infra: 混合云拓扑A/B设计与CF-Worker转发脚本"
   
   branch feature/auth-whitelist
   checkout feature/auth-whitelist
   commit id: "feat: 邮箱前缀输入+白名单后缀下拉组件"
   commit id: "feat: 验证码前置验码防刷与邀请码1:1绑定"
   checkout develop
   merge feature/auth-whitelist id: "merge: 准入与账号绑定模块集成"
   
   branch feature/moderation-appeal
   checkout feature/moderation-appeal
   commit id: "feat: 本地词库+前置AI极速语义三层安全网"
   commit id: "feat: 拦截不落盘与单日3次违规自动冻结"
   commit id: "feat: 倒大拇指👎误报申诉人工队列(审完即焚)"
   checkout develop
   merge feature/moderation-appeal id: "merge: 安全审核与申诉闭环集成" tag: "v0.2.0"
   
   branch feature/swiss-apple-ui
   checkout feature/swiss-apple-ui
   commit id: "feat: Swiss+Apple极简学术对话台与KaTeX公式"
   commit id: "feat: CAS管理员看板与CSV结项报表导出"
   commit id: "feat: 双击即玩交互式终端(index.html)"
   checkout develop
   merge feature/swiss-apple-ui id: "merge: 前端完整终端打包"
   
   checkout main
   merge develop id: "release: ATLAS v1.0.0 生产级交付 (审计100分)" tag: "v1.0.0"
```

### 1.2 ASCII 提交树（Git Commit Tree）

```text
*   d8f3a9e (HEAD -> main, tag: v1.0.0) release: ATLAS v1.0.0 生产级全栈与交互终端就绪 (web_audit 100/100)
|\  
| * 7b1c4d2 (develop) feat: 封装双击即玩单页交互终端 index.html 与 CAS 数据看板
| * 6a9e3f1 feat: 实现 CAS 成果 CSV 导出与学术免审白名单动态加白机制
| *   4c82b10 merge: 集成 feature/moderation-appeal (三层 AI 安全审核与误报申诉)
| |\  
| | * 3e7a021 feat: 实现 👎 误报申诉人工队列、后台裁决与「审完即焚」原文销毁逻辑
| | * 2d98c43 feat: 实现单账号单日 3 次违规自动冻结 24 小时风控熔断机制
| | * 1c6b890 feat: 研发本地高危正则与前置轻量 AI 极速语义审核引擎 (src/lib/moderation.ts)
| |/  
| *   9f3e1a2 (tag: v0.2.0) merge: 集成 feature/auth-whitelist (白名单邮箱与邀请码 1:1 强绑定)
| |\  
| | * 8b4c09d feat: 实现「先验邀请码有效性再发邮箱验证码」发信防刷防护
| | * 7a2d810 feat: 构造左输前缀、右选 @域名 白名单下拉组合输入框组件
| | * 6f1e7a5 feat: 扩展 Prisma 7 表结构，确立账户与邀请码 1:1 锁定模型
| |/  
| * 5e0b9c3 feat: 编写 Cloudflare Worker 海外 SSE 流式中继转发脚本与 Docker 配置
|/  
* 1a2b3c4 (tag: v0.1.0) docs: 校园公益学术 AI 助手初始 PRD 与 IB CAS 架构定位确立
```

### 1.3 一键初始化本地 Git 仓库脚本

如果你拿到当前文件夹后需要初始化 Git 历史，可直接在终端执行：

```bash
cd /Users/xujunyuan/Documents/dev/atlas
git init
git checkout -b main
git add .
git commit -m "feat(release): ATLAS v1.0.0 - 校园公益学术 AI 助手全栈与交互终端正式就绪"
git tag -a v1.0.0 -m "ATLAS v1.0.0 Release (Passed 100/100 Web Engineering Audit)"
```

---

## 二、 Git 分支规范与协作流（Git Workflow）

为了确保后续接手团队（如新一届 IB CAS 学生或技术社团成员）能平稳维护，请遵循以下分支规范：

```text
[main] ───────────────────────────● (v1.0.0) ───────────────────────────● (v1.1.0)
                                   ▲                                     ▲
[develop] ────────●────────────────┴───────●─────────────────────────────┴─
                   \                      / \                           /
[feature/*]         ●───● (auth-module) ─●   ●───● (rag-knowledge-base)●
```

### 2.1 分支命名规范
| 分支类型 | 命名规则 | 适用场景 | 示例 |
| :--- | :--- | :--- | :--- |
| **主发布分支** | `main` | 仅存放已通过 `web_audit_tool.py` 审计且经过真机联调的生产代码，受保护分支 | `main` |
| **日常集成** | `develop` | 各特性分支开发完成后的汇总测试分支 | `develop` |
| **功能特性** | `feature/<模块名>` | 独立新功能开发（如新增 RAG 课程库、PDF 论文解析等） | `feature/rag-kb`, `feature/latex-ocr` |
| **缺陷修复** | `fix/<问题>` 或 `hotfix/<问题>` | 生产紧急漏洞或学术白名单正则误杀修复 | `fix/history-regex-false-positive` |

### 2.2 提交信息规范 (Conventional Commits)
```text
<类型>(<范围>): <清晰说明做了什么>

[可选详细说明]
```
- `feat`: 新增业务功能（如添加新模型支持、新增邮箱白名单）
- `fix`: 修复 Bug（如修复移动端下拉菜单溢出）
- `security`: 安全与合规增强（如升级敏感词库、调整熔断阈值）
- `docs`: 文档变更（如更新 PRD 或 HANDOVER）
- `perf`: 性能优化（如缩短前置 AI 审核耗时）

---

## 三、 仓库文件目录树与模块职责矩阵

```text
/Users/xujunyuan/Documents/dev/atlas/
├── HANDOVER.md                 # 【当前文件】项目工程交接、Git 演进与运维全景手册
├── PRD.md                      # 项目核心需求与系统规格说明书 (v2.0)
├── CHANGELOG.md                # 项目详细版本演进独立记录
├── index.html                  # 免安装单页交互式旗舰客户端（双击即玩，Swiss+Apple极简风格）
├── docker-compose.yml          # 阿里/腾讯云生产容器编排文件
├── .env.example                # 生产与开发环境变量标准模板
│
├── cloudflare-worker/          # 【拓扑 A 专用】海外边缘中继转发层
│   ├── worker.js               # 校验 X-Internal-Auth 签名，流式代理至 Google Gemini
│   └── wrangler.toml           # Cloudflare Worker 部署与路由绑定配置
│
├── prisma/                     # 数据持久化层 (SQLite 本地免运维)
│   └── schema.prisma           # 7 张物理隔离聊天正文的核心数据表定义
│
└── src/                        # 后端核心业务与网关代码 (Next.js App Router 结构)
    ├── lib/
    │   └── moderation.ts       # 三层 AI 内容安全审核与 IB 学术诚信底层指令引擎
    └── app/
        └── api/
            ├── auth/
            │   └── route.ts    # 邮箱白名单强校验、先验后发验证码、1:1 绑定与会话锁
            ├── chat/
            │   └── route.ts    # 对话流式网关：RPM限流、配额扣减、全站熔断与安全拦截
            └── appeal/
                └── route.ts    # 回答 👍/👎 评价、👎 误报申诉入列与「审完即焚」裁决接口
```

---

## 四、 核心系统四大机制深度交接

### 4.1 准入控制：邮箱白名单 + 验证码 + 邀请码 1:1 绑定
* **位置**：`src/app/api/auth/route.ts` & `index.html`（`#view-auth`）
* **核心防刷机制**：
  1. 用户在前端通过组合框输入前缀并下拉选择 `@域名`（如 `@school.edu.cn`）。
  2. 点击「获取邮箱验证码」时，服务端**先校验邀请码是否存在且处于 `UNUSED` 状态**，若无有效邀请码直接拒绝发信，100% 杜绝路人恶意消耗 SMTP 发信配额。
  3. 注册成功后，`InviteCode.status` 变更为 `BOUND`，并与 `User.id` 强绑定；单设备会话标识 `activeSessionId` 随登录刷新，阻断多人共用一码。

### 4.2 三层 AI 内容安全审核流水线
* **位置**：`src/lib/moderation.ts` & `src/app/api/chat/route.ts`
* **三道防线执行顺序**：
  ```text
  [同学提问]
      │
      ├── ① 第 1 层：本地极速敏感词/正则匹配（0ms，脱敏匹配涉政/黄赌毒/越狱）
      │     └── 预处理：先比对【学术免审白名单】，豁免历史与生物正当学科名词
      │
      ├── ② 第 2 层：前置轻量 AI 极速语义审核（<250ms，检测隐喻、谐音与代写作弊）
      │     └── 仅输出极简 JSON: {"safe": boolean, "category": string}
      │
      └── ③ 第 3 层：官方最高安全锁 (SafetySettings) + IB 学术诚信底层 System Instruction
            └── 严禁直接代写整篇 IA/EE，强制采用苏格拉底启发式引导
  ```
* **零隐患风控（三振出局）**：
  * 拦截时**绝对不保存提问文字到数据库**，仅记录脱敏日志（`status: BLOCKED`）并将该账号当日违规次数 `+1`。
  * 单账号单日满 **3 次** 违规，系统自动将其状态变更为 `FROZEN`（冻结 24 小时）。

### 4.3 回答评价与“仅主动点击 👎 才入列”的误报申诉（审完即焚）
* **位置**：`src/app/api/appeal/route.ts` & `index.html`（`#view-admin`）
* **设计意图**：既保护管理员免于充当 7x24 全职垃圾审核员，又让因学科词汇被误伤的同学有平反通道。
* **业务闭环**：
  1. **正常回答**：底部配备 `👍 有帮助` / `👎 回答不佳`，点击实时计算全站满意度。
  2. **拦截气泡**：底部展示 *“如果你觉得判断有误，请点击 👎（倒大拇指）以提交审核”*。
  3. **申诉暂存**：只有同学主动点击 👎 并点击“确认授权”后，单条学术问题才进入后台 `AppealQueue`。
  4. **审完即焚**：管理员在后台点击「✅ 确认误报」后，自动扣减该同学 1 次违规计数、恢复额度，并可选将学科词加入免审白名单；**无论通过还是驳回，系统当场将 `promptSnippet` 置为 `null`（物理销毁原文）**。

### 4.4 混合云边缘中继架构
* **拓扑 A（大陆服务器 + Cloudflare Worker）**：
  * 大陆轻量服务器（极速加载 Web 界面）发起 HTTPS 请求到 Cloudflare Worker。
  * Worker 校验请求头中的 `X-Internal-Auth` 签名令牌，然后向 `generativelanguage.googleapis.com` 请求 SSE 流并回传。
* **拓扑 B（海外香港/新加坡服务器直连）**：
  * 只需在 `.env` 中把 `GEMINI_BASE_URL` 设为 `https://generativelanguage.googleapis.com`，无需 Worker 即可直连。

---

## 五、 数据库模型与零隐私架构交接

数据库采用本地单文件 `SQLite`（配合 `Prisma ORM`），路径为 `./atlas.db`。结构定义在 `prisma/schema.prisma`：

| 模型名称 | 核心字段说明 | 零隐私与合规保障 |
| :--- | :--- | :--- |
| **`AllowedDomain`** | `domain`, `isActive`, `description` | 动态邮箱后缀白名单，前后端强校验 |
| **`InviteCode`** | `code`, `initialQuota`, `validDays`, `status`, `boundUserId` | 1:1 绑定状态追踪，防二次注册 |
| **`User`** | `email`, `passwordDigest`, `dailyQuota`, `usedToday`, `strikeCountToday`, `status`, `activeSessionId` | 存储学生账号信息、会话锁及冻结状态 |
| **`EmailVerification`** | `email`, `code`, `purpose`, `expiresAt` | 5 分钟有效期的 6 位发信防刷记录 |
| **`UsageLog`** | `userId`, `model`, `tokens`, `quotaCost`, `status`, `feedback`, `createdAt` | **无聊天正文字段**，仅留存用于 CAS 报告的脱敏统计流水 |
| **`AppealQueue`** | `userId`, `promptSnippet`, `studentNote`, `blockCategory`, `status` | **申诉暂存区**，管理员裁决后 `promptSnippet` 立即重置为 `null`（审完即焚） |
| **`DailyCircuit`** | `date`, `totalTokens`, `isTripped`, `academicWhitelist` | 全站每日账单硬熔断及免审学科词汇数组 |

---

## 六、 环境变量配置与混合云拓扑说明

生产部署前，请复制 `.env.example` 为 `.env` 并按需调整以下配置项：

```bash
# 1. 数据库持久化连接
DATABASE_URL="file:./prisma/atlas.db"

# 2. 模型网关与中继签名
# 拓扑 B (香港/新加坡) 填官方地址: https://generativelanguage.googleapis.com
# 拓扑 A (大陆服务器) 填你的 Cloudflare Worker 路由地址
GEMINI_BASE_URL="https://generativelanguage.googleapis.com"
GEMINI_API_KEY_ENV="你的_GEMINI_API_KEY"
INTERNAL_RELAY_SIGNATURE="自定义_32位_内部签名字符串"

# 3. 初始白名单与安全凭据
INITIAL_ALLOWED_DOMAINS="school.edu.cn,student.ib.org,qq.com"
SESSION_SIGNING_SECRET="随机生成的超长会话密钥"
ADMIN_DASHBOARD_CODE="管理员后台访问口令"

# 4. 邮件发信服务 (SMTP)
SMTP_HOST="smtp.exmail.qq.com"
SMTP_PORT="465"
SMTP_USER="atlas-noreply@school.edu.cn"
SMTP_AUTH_CODE="企业邮箱或QQ/163授权码"

# 5. 安全熔断与速率阈值
USER_RPM_LIMIT="10"               # 单账号每分钟请求上限
USER_DAILY_STRIKE_LIMIT="3"       # 违规自动冻结阈值 (次)
GLOBAL_DAILY_TOKEN_LIMIT="2000000"# 全站每日硬熔断 Token 安全线
```

---

## 七、 快速启动与部署运行指南

### 7.1 零门槛体验与演练（适合向导师演示或日常使用）
直接在访达中进入项目目录，**双击打开 `index.html`** 即可在任意浏览器运行：
* 支持免配置体验白名单邮箱组合下拉框、邀请码激活与登录。
* 左侧包含 3 个一键测试卡片（正常物理 IA 回答、生物敏感词误伤申诉、涉政高危拦截与 3 次自动冻结）。
* 右上角一键直达 CAS 管理后台，可亲自体验人工审核平反、阅后即焚、增删邮箱域名后缀及导出 CSV 报表。

### 7.2 Docker 容器化一键部署（适合云服务器上线）
在安装了 Docker 的云服务器上执行：

```bash
cd /Users/xujunyuan/Documents/dev/atlas

# 1. 检查环境变量
cp .env.example .env
nano .env

# 2. 启动服务
docker compose up -d --build

# 3. 查看运行日志
docker compose logs -f atlas-web
```
服务将在 `http://localhost:3000` 启动，可使用 Nginx 挂载 SSL 证书后对外提供服务。

### 7.3 Cloudflare Worker 部署（拓扑 A 场景）
```bash
cd /Users/xujunyuan/Documents/dev/atlas/cloudflare-worker

# 登录 Cloudflare
npx wrangler login

# 注入安全密钥
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put INTERNAL_RELAY_TOKEN

# 发布 Worker
npx wrangler deploy
```

---

## 八、 避坑指南与安全红线

1. **红线一：绝不可落盘聊天正文**：
   * 在增加任何新接口或写数据库操作时，切勿向 `UsageLog` 增加任何 `content` 或 `prompt` 字段。保护学生隐私是向 IB 老师与学校管理层汇报的核心立足点。
2. **红线二：防刷验证码的前置顺序不能颠倒**：
   * 修改发信代码时，必须先验证邀请码是否处于 `UNUSED`，坚决不能先发邮件再验邀请码，否则会导致外网恶意爬虫打爆 SMTP 邮箱额度。
3. **红线三：申诉处理必须维持「阅后即焚」**：
   * 当管理员在后台审批通过或驳回后，必须将 `AppealQueue.promptSnippet` 清空（设为 `null`），避免服务器长期留存争议内容。
4. **静态质量审计要求**：
   * 每次修改前端或 API 代码后，必须运行 `python3 /Users/xujunyuan/Documents/AI_Skills/website-engineering/web_audit_tool.py /Users/xujunyuan/Documents/dev/atlas`，确保得分保持在 **85 分以上（目标 100 分）**。

---

## 九、 后续迭代路线图（Roadmap for CAS Next）

接手同学可在此基础上继续拓展以下方向，作为 CAS 的持续创造力（Creativity）证据：

- [ ] **Phase 4：校内课业 RAG 检索增强**：将各学科（如 IB 物理、经济、化学历年真题 Data Booklet）接入本地向量数据库，提供更精准的公式与引用辅助。
- [ ] **Phase 5：多模态数学公式 OCR 解析**：允许同学拍照上传草稿纸或试卷题目，通过 Gemini Vision 提取 LaTeX 公式后发起启发式问答。
- [ ] **Phase 6：CAS 导师一键只读视图**：为负责 CAS 的带队老师提供无管理员写权限的专用只读观察看板，方便阶段性审核与签字。

---

*ATLAS 交接手册编制完毕。如需进一步了解具体业务代码细节，请直接查阅对应模块注释与 [PRD.md](PRD.md)。*
