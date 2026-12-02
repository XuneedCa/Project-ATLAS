<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo-light.svg" />
  <img src="./assets/logo-light.svg" alt="ATLAS Logo" width="112" height="112" />
</picture>

# ATLAS

**ATLAS Tools Learning And Science**

A Campus Public-Welfare Academic AI Assistant Platform (Independent IB CAS Project)

[![Next.js](https://img.shields.io/badge/Next.js-15-13161B?style=flat-square&logo=nextdotjs)](https://nextjs.org/)
[![Prisma](https://img.shields.io/badge/Prisma-SQLite-4C82B6?style=flat-square&logo=prisma)](https://www.prisma.io/)
[![Docker](https://img.shields.io/badge/Docker-Ready-2D6094?style=flat-square&logo=docker)](./docker-compose.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-5E6670?style=flat-square)](./LICENSE)

[中文](./README.md) · **English**

</div>

---

## Overview

**ATLAS** is a campus public-welfare academic AI platform built as an independent **IB CAS** (Creativity & Service) project. It provides students with a **direct-access, quota-controlled, zero-privacy-retention, and academically honest** workspace for daily coursework—including literature review, concept explanations, LaTeX math derivations, and code debugging.

By combining campus email domain allowlists, 1:1 invite-code binding, a multi-provider streaming gateway, a 3-layer content moderation pipeline, and a "burn-after-review" false-positive appeal queue, ATLAS addresses both student accessibility and institutional compliance.

---

## Key Features

### 1. Unified Multi-Provider Streaming Gateway
- Normalized SSE streaming across **Google Gemini**, **DeepSeek** (with collapsible reasoning trace), **OpenAI**, **Anthropic Claude**, and any **OpenAI-compatible endpoint** (OpenRouter, Qwen, SiliconFlow, Ollama, etc.).
- Admins can fetch live upstream model catalogs, selectively publish models to students, and configure per-model billing multipliers (`0.1×` – `50×`) from `/admin`.
- Supports hot-reloading provider API keys and base URLs in the admin panel without restarting the server.

### 2. Privacy by Design (Zero Prompt Persistence)
- **No chat logs on the server**: `UsageLog` only stores anonymized metadata (request count, token usage, status, and satisfaction feedback). Conversations live strictly in the user's browser.
- **No retention on blocks**: Blocked prompts are discarded immediately in memory without touching the database.
- **Burn-after-review appeals**: Only when a student **explicitly clicks `👎` to authorize an appeal** (e.g., for legitimate IB History or Biology discussions) is that single snippet temporarily placed in `AppealQueue`. Once reviewed by an admin, `promptSnippet` is immediately wiped (`null`).

### 3. 3-Layer Moderation & IB Academic Integrity Guardrail
1. **Layer 1 — Local Keyword & Regex Filter (0ms)**: In-memory matching against high-risk patterns, pre-checked against an admin-curated **Academic Whitelist** to minimize false positives.
2. **Layer 2 — Lightweight AI Semantic Moderator**: Fast JSON classification evaluating both the current prompt and multi-turn conversation history to catch obfuscation, euphemisms, and context-smuggling.
3. **Layer 3 — Safety Settings & Socratic System Prompt**: Enforces strict provider safety thresholds and injects a server-side `systemInstruction` that guides students step-by-step instead of writing full IA / EE / TOK essays for them.
4. **3-Strike Auto-Freeze**: Accounts reaching the daily strike limit (default: 3) are automatically frozen for 24 hours.

### 4. Campus Access Control & Anti-Abuse
- **Split-Domain Email Input**: Prefix input paired with an allowlisted `@domain` dropdown, enforced on both client and server.
- **Verify Invite Before Sending OTP**: The backend verifies an `UNUSED` invite code before dispatching any 6-digit email verification code, preventing SMTP quota abuse. OTP verification uses constant-time comparison and caps attempts at 5.
- **1:1 Binding & Single-Session Lock**: Invite codes permanently bind to one account upon registration. Signed `HttpOnly` cookies paired with `activeSessionId` prevent credential sharing across devices.

### 5. Weighted Token Percentage Billing & Circuit Breaker
- Uses a **daily weighted token budget** (default `50,000` weighted tokens/day, configurable in `/admin`) displayed as a percentage bar; blocked requests and empty upstream errors are not billed.
- Protected by per-user rate limiting (default `10 RPM`), per-user concurrency locks (preventing TOCTOU quota bypass), and a site-wide daily token circuit breaker (`GLOBAL_DAILY_TOKEN_LIMIT`).

### 6. Dedicated `/admin` CAS Dashboard
- Clean separation between the student workspace (`/`) and admin console (`/admin`), each with independent Neo-Swiss light/dark themes.
- Tracks active students, total requests, token throughput, and **student satisfaction (`👍` ratio)** with one-click CSV export for IB CAS reporting.

---

## Hybrid Cloud & Security Architecture

ATLAS supports two deployment topologies controlled via `GEMINI_BASE_URL`:

- **Topology A (Mainland China Server + Cloudflare Worker)**: Students connect to a low-latency domestic node; Gemini requests are signed with `X-Internal-Auth` and relayed through [`cloudflare-worker/worker.js`](./cloudflare-worker/worker.js).
- **Topology B (Hong Kong / Singapore Direct Node)**: Single-node Docker deployment connecting directly to upstream AI APIs.

```mermaid
flowchart LR
    Student["Student Browser (/)"] -->|HTTPS + HttpOnly Cookie| Next["ATLAS Next.js Server\nAuth / Rate Limit / Concurrency Lock / Billing"]
    Next --> L1["1. Local Filter + Academic Whitelist"]
    L1 --> L2["2. AI Semantic Moderator"]
    L2 --> L3["3. Socratic System Prompt"]
    L3 -->|Topology B Direct| Upstream["Gemini / DeepSeek / OpenAI / Claude"]
    L3 -->|Topology A X-Internal-Auth| CF["Cloudflare Worker"] --> Upstream
    Next -.->|Anonymized Metrics Only| DB[("SQLite (Prisma)")]
```

---

## Quick Start

### Option 1: Docker Compose (Recommended)

```bash
# 1. Clone the repository
git clone https://github.com/XuneedCa/Project-ATLAS.git
cd Project-ATLAS

# 2. Configure environment variables
cp .env.example .env
```

Edit `.env` and make sure to set strong production secrets:
- `SESSION_SIGNING_SECRET`: A random string of 32+ characters (the server fails closed in production if missing)
- `ADMIN_DASHBOARD_CODE`: Passcode for `/admin`
- Configure at least one provider API key (`GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `CUSTOM_OPENAI_*`), or configure providers dynamically inside `/admin`

```bash
# 3. Build and start (listens on port 3000)
docker compose up -d --build

# 4. Inspect logs
docker compose logs -f atlas-web
```

Access:
- Student Workspace: `http://localhost:3000/`
- Admin Console: `http://localhost:3000/admin` (fetch the model catalog and enable models for students under the **Model Management** tab)

### Option 2: Local Development

Requires **Node.js 20+**:

```bash
npm install
cp .env.example .env
npx prisma generate
npm run db:push
npm run dev
```

Useful scripts:
- `npm run typecheck` — Run TypeScript type checking
- `npm run build` — Generate Prisma Client and build Next.js
- `npm run db:studio` — Inspect the local SQLite database via Prisma Studio

### Option 3: Zero-Setup Frontend Demo

Open [`index.html`](./index.html) directly in any browser to explore the offline interactive demo, including the Neo-Swiss UI, allowlisted email input, and KaTeX rendering.

---

## Project Structure

```text
atlas/
├── assets/                   # Vector logos (light & dark SVG)
├── cloudflare-worker/        # Edge SSE relay worker for Topology A
├── prisma/
│   └── schema.prisma         # 9 SQLite models (zero chat content persisted)
├── src/
│   ├── app/
│   │   ├── route.ts          # Student entry (/)
│   │   ├── admin/route.ts    # Admin console entry (/admin)
│   │   └── api/              # auth / chat / appeal / models / bootstrap / admin / health
│   └── lib/
│       ├── providers.ts      # Multi-provider streaming gateway & SSRF protection
│       ├── moderation.ts     # 3-layer moderation & IB integrity guardrail
│       ├── security.ts       # scrypt hashing, HMAC sessions & cookie auth
│       ├── rate-limit.ts     # In-memory sliding-window rate limiter
│       ├── settings.ts       # System prompt, model catalog & weighted token billing
│       ├── mailer.ts         # SMTP OTP delivery
│       └── bootstrap.ts      # Database seeding & quota migration
├── index.html                # Student SPA
├── admin.html                # Admin SPA
├── docker-compose.yml        # Container orchestration
├── Dockerfile                # Multi-stage production image
└── .env.example              # Environment variable template
```

---

## Documentation

- [PRD.md](./PRD.md) — Product requirements and system architecture (Chinese)
- [HANDOVER.md](./HANDOVER.md) — Engineering handover guide, Git workflow, and security boundaries (Chinese)
- [CHANGELOG.md](./CHANGELOG.md) — Full version history from v0.1.0 to v1.4.1 (Chinese)

---

## Roadmap

- [ ] **Coursework RAG Retrieval**: Subject-specific vector search over IB Data Booklets and study guides
- [ ] **Multimodal Formula OCR**: Upload handwritten notes or problem photos to extract LaTeX and start guided derivations
- [ ] **Read-Only CAS Supervisor View**: Dedicated read-only analytics view for IB CAS advisors

---

## License

Released under the [MIT License](./LICENSE).
