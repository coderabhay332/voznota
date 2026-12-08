# VozNota — System Architecture

## High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                        Android App (Kotlin)                         │
│                                                                     │
│  ┌──────────┐  ┌──────────────┐  ┌──────────┐  ┌───────────────┐  │
│  │  Compose │  │AudioRecord   │  │  Room DB │  │  Retrofit     │  │
│  │    UI    │  │  Service     │  │ (local)  │  │  API Client   │  │
│  └────┬─────┘  └──────┬───────┘  └────┬─────┘  └──────┬────────┘  │
│       │               │               │               │            │
│       └───────────────┴───────────────┴───────────────┘            │
│                               │                                     │
└───────────────────────────────┼─────────────────────────────────────┘
                                │ HTTPS / WebSocket
                ┌───────────────┴────────────────┐
                │                                │
        ┌───────┴────────┐              ┌────────┴───────┐
        │  VozNota API   │              │  Amazon        │
        │  (Node.js/TS)  │              │  Transcribe    │
        │  AWS ECS       │              │  Streaming     │
        └───────┬────────┘              └────────────────┘
                │
    ┌───────────┼───────────────────┐
    │           │                   │
┌───┴────┐ ┌───┴──────┐  ┌────────┴──────┐
│  RDS   │ │    S3    │  │  Bedrock      │
│(Postgres│ │  Audio  │  │  Claude 3.5   │
│ +meta) │ │  Store  │  │  Haiku (PT-BR)│
└────────┘ └──────────┘  └───────────────┘
```

## Component Details

### Android App
- **Language**: Kotlin
- **UI**: Jetpack Compose
- **DI**: Hilt
- **Local DB**: Room (offline-first)
- **Networking**: Retrofit + OkHttp
- **Background**: WorkManager + Foreground Service
- **Audio**: AudioRecord API (PCM 16kHz mono)
- **Streaming STT**: Amazon Transcribe Streaming SDK for Android
- **Auth**: Google Sign-In SDK + JWT
- **Payments**: Google Play Billing Library 6+
- **Analytics**: Mixpanel
- **Crash**: Firebase Crashlytics

### Backend (Node.js / TypeScript)
- **Runtime**: Node.js 20 LTS
- **Framework**: Express.js
- **ORM**: Prisma (PostgreSQL)
- **Auth**: JWT (access + refresh tokens)
- **Queue**: Amazon SQS (async Transcribe jobs)
- **Deploy**: AWS ECS Fargate
- **API Gateway**: AWS ALB

### AWS Services
| Service | Usage |
|---|---|
| Amazon Transcribe | PT-BR STT — streaming (live) + batch (upload) |
| Amazon Bedrock (Claude 3.5 Haiku) | PT-BR summaries, action items, AI chat |
| Amazon S3 | Audio file storage |
| Amazon RDS (PostgreSQL 15) | User data, recordings metadata, transcripts |
| Amazon ECS Fargate | Backend API containers |
| Amazon SQS | Async transcription job queue |
| Amazon CloudFront | Static asset CDN |
| Amazon Cognito | Optional: managed auth |
| Amazon SES | Transactional email (PT-BR) |
| AWS Certificate Manager | SSL/TLS |

### Regions
- **Primary**: `sa-east-1` (São Paulo) — data sovereignty for Brazil
- **Transcribe**: `sa-east-1` (pt-BR supported)
- **Bedrock**: `us-east-1` (Claude available) → cross-region call acceptable for summaries

---

## Data Flow: Live Recording

```
1. User taps "Gravar"
2. POST /recordings/start → { id, wsConfig }
3. AudioRecordService.start() — foreground service, WakeLock
4. AudioRecordThread: AudioRecord(16kHz, MONO, PCM_16BIT)
5. TranscribeStreamingAsyncClient.startStreamTranscription(pt-BR)
6. PCM chunks (100ms) → Transcribe stream → partial TranscriptEvents
7. App renders live text via StateFlow → Compose recomposition
8. User taps "Parar"
9. Close Transcribe stream
10. POST /recordings/:id/finish
11. Backend: save final transcript → SQS → Claude summary job
12. FCM push: "Resumo pronto!"
```

## Data Flow: Audio Upload

```
1. User picks file from gallery/WhatsApp/Files
2. POST /recordings/start?mode=upload → { id, s3PresignedUrl }
3. App uploads directly to S3 (multipart for >5MB, resumable)
4. POST /recordings/:id/finish → { s3Key }
5. Backend: StartTranscriptionJob(s3Key, pt-BR, diarization=true)
6. SQS consumer polls Transcribe → COMPLETED
7. Parse output JSON → save TranscriptSegment[] to DB
8. Claude on Bedrock: summarize transcript → save Summary
9. Claude on Bedrock: extract action items → save ActionItem[]
10. FCM push → app fetches full recording
```

## Security

- All audio encrypted at rest (S3 SSE-S3)
- All transit over TLS 1.3
- JWT access tokens: 15min expiry, refresh tokens: 30 days
- S3 audio never publicly accessible — always served via presigned URLs (1hr expiry)
- GDPR/LGPD: user can delete account + all data via API
