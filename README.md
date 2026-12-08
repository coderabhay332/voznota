# 🎙️ VozNota — AI Meeting Transcriber for Brazil

> **Otter.ai for Brazil.** Native PT-BR AI transcription, summaries, and meeting notes — built for the 150M+ Brazilian smartphone users that Otter.ai ignores.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Platform: Android](https://img.shields.io/badge/Platform-Android-green.svg)]()
[![Language: PT-BR](https://img.shields.io/badge/Language-PT--BR-blue.svg)]()
[![STT: Amazon Transcribe](https://img.shields.io/badge/STT-Amazon%20Transcribe-orange.svg)]()
[![AI: Claude on Bedrock](https://img.shields.io/badge/AI-Claude%20on%20Bedrock-purple.svg)]()

---

## 🎯 Why VozNota Exists

Otter.ai has **5M installs in Brazil** with a **46% 1-star rating**. The top complaint across hundreds of PT-BR reviews:

> *"seria ótimo se tivesse português brasileiro"* — 24 👍  
> *"em inglês não me adianta de absolutamente nada"* — 29 👍

Otter.ai was founded in 2016. These reviews are from 2019. **They never fixed it.**

Brazil is the **4th largest app download market** in the world ($1.7B revenue 2024, growing to $24.7B by 2033 at 14.3% CAGR). Android dominates at 85%+ market share. No native PT-BR AI transcriber exists at scale.

VozNota fills that gap.

---

## 📊 Market Data

| Metric | Value |
|---|---|
| Brazil smartphone users | 150M+ |
| Android market share | ~85% |
| Otter.ai Brazil installs | 5M+ |
| Otter.ai Brazil 1★ rating | 46% |
| Primary complaint | English-only UI |
| App market CAGR (Brazil) | 14.3% |
| Target pricing | R$19,90/mo (~$3.50 USD) |
| Otter.ai price for Brazilians | R$85+/mo (5x more expensive) |

---

## 🏗️ Tech Stack

| Layer | Technology | Why |
|---|---|---|
| **Mobile** | Kotlin + Jetpack Compose | Native Android, best performance |
| **STT** | Amazon Transcribe (pt-BR) | Native PT-BR acoustic model, $0.006/min, speaker diarization |
| **AI Summaries** | Claude 3.5 Haiku on AWS Bedrock | PT-BR summaries, action items, $0 (covered by credits) |
| **Backend** | Node.js + TypeScript on AWS | Scalable, AWS-native |
| **Database** | PostgreSQL (RDS) + Room (local) | Offline-first + cloud sync |
| **Audio Storage** | Amazon S3 | Same as Otter.ai — battle-tested |
| **Auth** | Google OAuth + email/password | Brazilians live in Google ecosystem |
| **Payments** | Pix (via Stripe BR) + Google Play IAP | Pix = required for Brazil trust |
| **Push** | Firebase Cloud Messaging | Standard Android |
| **Analytics** | Mixpanel | Product analytics |

---

## 📁 Repository Structure

```
voznota/
├── README.md                    ← You are here
├── PLAN.md                      ← Full product & business plan
├── docs/
│   ├── ARCHITECTURE.md          ← System architecture & data flow
│   ├── API_SPEC.md              ← Backend REST API specification
│   ├── DATABASE_SCHEMA.md       ← Full Room DB + PostgreSQL schema
│   ├── RECORDING_FLOW.md        ← End-to-end recording & transcription flow
│   ├── COMPETITIVE_RESEARCH.md  ← Otter.ai RE findings + competitive analysis
│   └── GTM.md                   ← Go-to-market playbook for Brazil
├── android/                     ← Android app (Kotlin + Compose)
├── backend/                     ← Node.js API server
└── infra/                       ← AWS CDK / Terraform
```

---

## 🚀 Quick Start

> *App scaffold coming soon. See [PLAN.md](PLAN.md) for roadmap.*

---

## 📄 License

MIT © 2026 VozNota / Medhee Labs Pvt Ltd
