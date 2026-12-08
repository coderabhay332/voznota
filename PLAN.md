# VozNota — Full Product & Business Plan

> **Vision:** The #1 AI meeting transcriber for Brazil — native PT-BR, built for how Brazilians actually work.

---

## 1. The Opportunity

### Market Gap
- **5M Brazilians** already use Otter.ai → proven demand exists
- **46% 1-star reviews** = deeply dissatisfied users, ready to switch
- **100% of complaints** are about English-only UI — a solvable problem
- No credible PT-BR AI transcriber exists at scale

### Why Now
- Amazon Transcribe added pt-BR support with native acoustic models
- Claude on AWS Bedrock handles PT-BR fluently (zero translation cost)
- Brazil AI CAGR: 29.4% — fastest-growing AI market in Latin America
- Pix (instant payment) means zero payment friction for subscriptions

### Competitive Moat
1. **Language-first** — entire app in PT-BR, not translated
2. **Price** — R$19,90/mo vs Otter's R$85+ (5x cheaper)
3. **Local payment** — Pix accepted (Otter only takes international cards)
4. **PT-BR STT accuracy** — Amazon Transcribe beats Otter's English-biased Kaldi on Brazilian Portuguese
5. **WhatsApp integration** — share transcripts directly to WhatsApp (Otter has no WhatsApp feature)

---

## 2. Product Definition

### Core Features (v1.0)

| Feature | Description |
|---|---|
| Live transcription | Real-time PT-BR transcription during meetings |
| Import audio | Upload .mp3/.mp4/.m4a/.wav from phone storage or WhatsApp |
| AI summary | Auto-generated meeting summary in PT-BR |
| Action items | AI extracts tasks + owners from transcript |
| Speaker labels | Automatic speaker diarization (Who said what) |
| Search | Full-text search across all transcripts |
| Share | Share via WhatsApp, email, or link |
| Folders | Organize recordings |
| Offline recording | Record without internet, upload when connected |

### Premium Features (v1.0 paid tier)
- Unlimited recording time (free = 300 min/mo)
- Export to PDF / DOCX / SRT
- Custom vocabulary (names, brands, jargon)
- Priority processing
- Team workspace
- Calendar integration (Google Calendar)

### v2.0 Roadmap
- Real-time collaboration (multiple viewers)
- Zoom / Google Meet / Teams bot integration
- WhatsApp Business API integration
- AI chat with your transcript ("What were the action items?")
- Vocab trainer (learns Brazilian company names, slang)

---

## 3. Tech Architecture

### High-Level Flow

```
Android App
    │
    ├── Record audio (PCM 16kHz mono)
    │       │
    │       ▼
    │   AudioRecordService (Foreground Service)
    │       │
    │       ├── LIVE mode → WebSocket stream → Amazon Transcribe Streaming (pt-BR)
    │       │                                          │
    │       │                               Real-time transcript events
    │       │                                          │
    │       └── UPLOAD mode → S3 presigned URL → Amazon Transcribe Job (async)
    │
    ├── API Server (Node.js / TypeScript)
    │       │
    │       ├── POST /transcriptions/start  → create session, return S3 upload URL
    │       ├── POST /transcriptions/finish → trigger Transcribe job
    │       ├── GET  /transcriptions/:id    → poll status + return transcript
    │       ├── POST /summaries/:id         → invoke Claude on Bedrock → PT-BR summary
    │       └── POST /action-items/:id      → Claude extracts tasks
    │
    └── AWS Services
            ├── Amazon Transcribe (pt-BR) — STT engine
            ├── Amazon Bedrock (Claude 3.5 Haiku) — summaries + AI features
            ├── Amazon S3 — audio + transcript storage
            ├── Amazon RDS (PostgreSQL) — user data, metadata
            └── Amazon Cognito — auth (optional) or custom JWT
```

### Why Amazon Transcribe over Whisper
| Factor | Amazon Transcribe (pt-BR) | Whisper API |
|---|---|---|
| PT-BR accuracy | Native acoustic model | Multilingual, English-biased |
| Cost | $0.006/min | $0.006/min (same) |
| AWS credits | ✅ Covered | ❌ Not covered |
| Speaker diarization | ✅ Built-in | ❌ Needs extra model |
| Streaming (live) | ✅ Native | ❌ Batch only |
| Custom vocabulary | ✅ Native | ❌ Not supported |
| Self-host option | ✅ AWS region lock | ❌ OpenAI dependency |

### Why Claude on Bedrock over GPT-4
- AWS credits cover 100% of cost → $0 marginal
- Claude 3.5 Haiku: excellent PT-BR quality, fast, cheap
- Same AWS account = no cross-cloud latency
- Data stays in AWS Brazil (compliance friendly)

---

## 4. Database Schema

### PostgreSQL (Server-side)

```sql
-- Users
CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email VARCHAR(255) UNIQUE NOT NULL,
    name VARCHAR(255),
    avatar_url TEXT,
    plan VARCHAR(50) DEFAULT 'free',  -- free | premium | business
    plan_expires_at TIMESTAMPTZ,
    minutes_used INTEGER DEFAULT 0,
    minutes_limit INTEGER DEFAULT 300,
    google_id VARCHAR(255),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Recordings (called "falas" in PT-BR UI)
CREATE TABLE recordings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    title VARCHAR(500) DEFAULT 'Nova gravação',
    language VARCHAR(10) DEFAULT 'pt-BR',
    duration_seconds INTEGER,
    audio_s3_key TEXT,
    audio_url TEXT,
    status VARCHAR(50) DEFAULT 'pending',
    -- pending | processing | completed | failed
    transcribe_job_id VARCHAR(255),  -- Amazon Transcribe job name
    process_finished BOOLEAN DEFAULT FALSE,
    upload_finished BOOLEAN DEFAULT FALSE,
    is_deleted BOOLEAN DEFAULT FALSE,
    deleted_at TIMESTAMPTZ,
    folder_id UUID REFERENCES folders(id),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Transcript segments
CREATE TABLE transcript_segments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    recording_id UUID REFERENCES recordings(id) ON DELETE CASCADE,
    speaker_label VARCHAR(50),    -- spk_0, spk_1, etc.
    speaker_name VARCHAR(255),    -- user-assigned name
    start_time FLOAT NOT NULL,    -- seconds
    end_time FLOAT NOT NULL,
    text TEXT NOT NULL,
    confidence FLOAT,
    sequence_num INTEGER,
    edited BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- AI Summaries
CREATE TABLE summaries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    recording_id UUID REFERENCES recordings(id) ON DELETE CASCADE,
    summary_text TEXT,
    short_summary TEXT,
    language VARCHAR(10) DEFAULT 'pt-BR',
    model_used VARCHAR(100),   -- claude-3-5-haiku-...
    generated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Action items
CREATE TABLE action_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    recording_id UUID REFERENCES recordings(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    assignee VARCHAR(255),
    due_date DATE,
    completed BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Speakers
CREATE TABLE speakers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    is_self BOOLEAN DEFAULT FALSE,
    voice_sample_s3_key TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Folders
CREATE TABLE folders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Custom vocabulary
CREATE TABLE custom_vocabulary (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    phrase VARCHAR(500) NOT NULL,
    type VARCHAR(50),   -- name | acronym | brand | jargon
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Subscriptions
CREATE TABLE subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    plan VARCHAR(50) NOT NULL,
    billing_cycle VARCHAR(20),  -- monthly | annual
    amount_brl DECIMAL(10,2),
    payment_method VARCHAR(50), -- pix | google_play | card
    google_play_token TEXT,
    stripe_subscription_id TEXT,
    pix_payment_id TEXT,
    status VARCHAR(50),         -- active | cancelled | expired | trial
    started_at TIMESTAMPTZ DEFAULT NOW(),
    expires_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ
);
```

### Room Database (Android local)

```kotlin
// Recording.kt
@Entity(tableName = "Recording")
data class Recording(
    @PrimaryKey val otid: String,
    val speechId: String,
    val filename: String,
    val title: String,
    val startTime: Long,
    val endTime: Long?,
    val samples: Int,
    val uploadedSamples: Int,
    val finished: Boolean,
    val uploadFinished: Boolean,
    val folderId: String?,
    val synced: Boolean,
    val mimeType: String,
    val recordingState: String,  // Stopped | Recording | Uploading | Synced
    val s3UploadData: String?    // JSON: resumable multipart upload state
)

// TranscriptSegment.kt
@Entity(tableName = "TranscriptSegment")
data class TranscriptSegment(
    @PrimaryKey val uuid: String,
    val recordingId: String,
    val speakerId: String?,
    val speakerName: String?,
    val startTime: Float,
    val endTime: Float,
    val text: String,
    val confidence: Float?,
    val edited: Boolean = false
)

// HomeFeedRecording.kt
@Entity(tableName = "HomeFeedRecording")
data class HomeFeedRecording(
    @PrimaryKey val otid: String,
    val title: String,
    val duration: Int,
    val createdAt: Long,
    val ownerName: String,
    val speakerCount: Int,
    val wordCount: Int,
    val hasSummary: Boolean,
    val processFinished: Boolean
)

// AiChatMessage.kt
@Entity(tableName = "AiChatMessage")
data class AiChatMessage(
    @PrimaryKey val uuid: String,
    val sessionUuid: String,
    val isBot: Boolean,
    val text: String,
    val createdAt: Long,
    val rating: Int?,
    val finished: Boolean
)
```

---

## 5. API Specification

### Base URL
```
Production:  https://api.voznota.com.br
Staging:     https://api-staging.voznota.com.br
```

### Authentication
All endpoints require `Authorization: Bearer <jwt>` except `/auth/*`.

### Endpoints

#### Auth
```
POST /auth/register          Register new user
POST /auth/login             Email/password login
POST /auth/google            Google OAuth login
POST /auth/refresh           Refresh JWT
POST /auth/logout            Logout + invalidate token
POST /auth/forgot-password   Send reset email
POST /auth/reset-password    Set new password
```

#### Recordings
```
GET    /recordings                       List user recordings
POST   /recordings/start                 Create session, get S3 upload URL + WS URL
POST   /recordings/:id/finish            Finalize session, trigger Transcribe
GET    /recordings/:id                   Get recording + transcript + summary
PATCH  /recordings/:id                   Update title, folder
DELETE /recordings/:id                   Soft delete
POST   /recordings/:id/restore           Restore from trash
DELETE /recordings/:id/permanent         Hard delete
GET    /recordings/trash                 List trash
DELETE /recordings/trash                 Empty trash
```

#### Transcripts
```
GET    /recordings/:id/transcript        Get full transcript segments
PATCH  /recordings/:id/transcript/:uuid  Edit a segment
POST   /recordings/:id/speaker/:uuid     Assign speaker to segment
POST   /recordings/:id/redo-speakers     Re-run speaker diarization
```

#### AI Features
```
GET    /recordings/:id/summary           Get AI summary (triggers if missing)
GET    /recordings/:id/action-items      Get extracted action items
PATCH  /recordings/:id/action-items/:id  Update action item
POST   /recordings/:id/chat              Chat with transcript (AI Q&A)
```

#### Speakers
```
GET    /speakers                List user speakers
POST   /speakers                Create speaker
PATCH  /speakers/:id            Rename speaker
DELETE /speakers/:id            Delete speaker
```

#### Folders
```
GET    /folders                 List folders
POST   /folders                 Create folder
PATCH  /folders/:id             Rename
DELETE /folders/:id             Delete folder
POST   /folders/:id/recordings  Add recording to folder
DELETE /folders/:id/recordings/:recordingId  Remove from folder
```

#### Vocabulary
```
GET    /vocabulary              Get custom vocab list
POST   /vocabulary              Add phrase
DELETE /vocabulary/:id          Remove phrase
```

#### Billing
```
GET    /billing/plans           List available plans (with BRL prices)
GET    /billing/subscription    Current subscription status
POST   /billing/subscribe/pix           Create Pix payment
POST   /billing/subscribe/google-play   Verify Google Play purchase
POST   /billing/cancel                  Cancel subscription
```

#### Search
```
POST   /search                  Full-text search across transcripts
```

---

## 6. Recording & Transcription Flow

### Live Recording (Real-time)

```
1. User taps "Gravar"
   │
2. App calls: POST /recordings/start
   │   Body: { title, language: "pt-BR", mode: "live" }
   │   Response: { id, wsUrl, uploadUrl, token }
   │
3. AudioRecordService starts (Foreground Service)
   │   - Acquires WakeLock + WifiLock
   │   - Shows persistent notification "Gravando..."
   │
4. AudioRecordThread begins PCM capture
   │   - Sample rate: 16,000 Hz
   │   - Channels: Mono
   │   - Format: PCM 16-bit
   │   - Chunk size: 100ms (1,600 samples)
   │
5. TranscribeStreamingClient connects to Amazon Transcribe
   │   - Language: pt-BR
   │   - Media sample rate: 16000
   │   - Encoding: PCM
   │
6. Audio chunks stream to Transcribe → partial results arrive
   │   - App renders live text as it arrives
   │   - Speaker labels: spk_0, spk_1...
   │
7. User taps "Parar"
   │
8. App calls: POST /recordings/:id/finish
   │   Body: { startTime, endTime, totalSamples }
   │
9. Backend saves final transcript to PostgreSQL
   │
10. Claude on Bedrock generates PT-BR summary
    - Prompt: "Resuma esta reunião em português brasileiro..."
    - Model: claude-3-5-haiku (fast + cheap)
    │
11. App polls GET /recordings/:id until processFinished=true
    │
12. Summary + action items displayed to user
```

### Upload Mode (Import existing audio)

```
1. User selects audio file from gallery/WhatsApp
   │
2. App calls: POST /recordings/start
   │   Body: { title, language: "pt-BR", mode: "upload" }
   │   Response: { id, s3PresignedUrl, s3Key }
   │
3. App uploads directly to S3 via presigned URL
   │   - Resumable multipart for files > 5MB
   │   - Progress shown in UI
   │
4. App calls: POST /recordings/:id/finish
   │   Body: { s3Key, durationSeconds }
   │
5. Backend starts Amazon Transcribe Job
   │   - Input: s3://voznota-audio/{s3Key}
   │   - Language: pt-BR
   │   - Settings: { ShowSpeakerLabels: true, MaxSpeakerLabels: 10 }
   │
6. Backend polls Transcribe until JobStatus = COMPLETED
   │
7. Parse Transcribe output JSON → save segments to DB
   │
8. Claude generates summary + action items
   │
9. App receives push notification: "Sua transcrição está pronta!"
   │
10. User opens app → sees full transcript + summary
```

---

## 7. Pricing Strategy

### Plans (BRL)

| Plan | Price | Minutes/mo | Features |
|---|---|---|---|
| **Gratuito** | R$0 | 300 min | Basic transcription, 7-day history |
| **Pro** | R$19,90/mo | 1.800 min | Summaries, action items, export, search |
| **Business** | R$49,90/mo | 6.000 min | Team workspace, calendar sync, priority |
| **Anual Pro** | R$179/ano | 1.800 min/mo | 25% discount vs monthly |

### Unit Economics (at 1,000 Pro users)
| Item | Cost/mo |
|---|---|
| Amazon Transcribe (1,800 min × 1,000 users) | $10,800 |
| Bedrock Claude summaries | ~$180 |
| S3 storage | ~$50 |
| EC2 / RDS | ~$200 |
| **Total COGS** | **~$11,230** |
| **Revenue (R$19,90 × 1,000 × 0.2 USD/BRL)** | **~$3,980** |

> ⚠️ Transcribe cost is the main unit economics challenge. Solution: AWS credits for first 12 months + aggressive free tier funnel to convert users to paid before credits expire. At 10,000 users, server costs scale sub-linearly while revenue scales linearly.

**Break-even**: ~2,800 Pro subscribers (at current AWS pricing without credits).

---

## 8. Go-to-Market

### Phase 1: Launch (Month 1-3)
- **Target**: PT-BR Otter.ai users (search "otter ai portugues" = instant warm audience)
- **Channel 1**: Google Play ASO — keywords: `transcrever reunião`, `voz para texto`, `resumo de reunião IA`, `gravador de reunião`, `transcrição automática`
- **Channel 2**: 20 micro-influencers (productivity/tech, 5K-50K followers) @ R$200-500/post
- **Channel 3**: LinkedIn PT-BR — post "Por que o Otter.ai falha no Brasil" articles
- **Goal**: 500 downloads, 50 paid users

### Phase 2: Growth (Month 4-6)
- **WhatsApp viral loop** — share transcript → recipient downloads app to view full version
- **B2B outreach** — target Brazilian coworking spaces, law firms, journalists
- **Google Ads** — retarget Otter.ai keywords in PT-BR
- **Goal**: 5,000 downloads, 300 paid users

### Phase 3: Scale (Month 7-12)
- **Google Meet / Zoom bot** — auto-join meetings (biggest Otter.ai feature)
- **WhatsApp Business API** — send transcript digests via WhatsApp
- **Enterprise** — HR/legal/journalism verticals
- **Goal**: 20,000 downloads, 2,000 paid users, R$40K MRR

---

## 9. Development Roadmap

### Sprint 1 (Week 1-2): Foundation
- [ ] Android project setup (Kotlin + Compose + Hilt)
- [ ] Room database schema
- [ ] AudioRecordService + AudioRecordThread
- [ ] S3 upload (presigned URLs)
- [ ] Node.js backend skeleton + PostgreSQL schema
- [ ] Amazon Transcribe integration (batch job)

### Sprint 2 (Week 3-4): Core Transcription
- [ ] Amazon Transcribe Streaming (live mode)
- [ ] Real-time transcript display in UI
- [ ] Speaker diarization + rename UI
- [ ] Transcript editing
- [ ] Home feed (list of recordings)

### Sprint 3 (Week 5-6): AI Features
- [ ] Claude on Bedrock — PT-BR summary generation
- [ ] Action item extraction
- [ ] AI chat with transcript
- [ ] Custom vocabulary (Transcribe custom vocab API)

### Sprint 4 (Week 7-8): Polish + Monetization
- [ ] Google Play billing integration
- [ ] Pix payment (Stripe BR)
- [ ] Paywall + plan management UI
- [ ] Push notifications (FCM)
- [ ] Share via WhatsApp

### Sprint 5 (Week 9-10): Launch Prep
- [ ] PT-BR Play Store listing (ASO optimized)
- [ ] Beta testing (50 users)
- [ ] Crash monitoring (Firebase Crashlytics)
- [ ] Analytics (Mixpanel)
- [ ] Launch 🚀

---

## 10. Competitive Intelligence

*Extracted from full reverse engineering of Otter.ai Android APK (`com.aisense.otter`, v4.9.0, 26MB, 47,911 classes)*

### Otter.ai Backend Architecture
- **API**: Django REST at `api.aisense.com` via proxy `otter.ai/forward/api/v1/`
- **STT**: Custom Kaldi (English-biased, confirmed by `f_kaldi` in every transcript segment)
- **Audio storage**: `speech-prod.s3.us-west-2.amazonaws.com`
- **WebSocket**: `wss://ws.aisense.com/api/v2/client`
- **Auth**: Django sessions + CSRF + Google/Apple/Microsoft OAuth
- **Payments**: Stripe

### Otter.ai Pricing Tiers
| Tier | Monthly Minutes |
|---|---|
| Free | 300 min |
| Premium | 1,200 min |
| Team | 6,000 min |

### VozNota Advantages vs Otter.ai
| Factor | Otter.ai | VozNota |
|---|---|---|
| PT-BR UI | ❌ English only | ✅ 100% PT-BR |
| PT-BR STT accuracy | ❌ Kaldi (English-biased) | ✅ Amazon Transcribe (native pt-BR) |
| Brazil pricing | R$85+/mo | R$19,90/mo |
| Pix payment | ❌ | ✅ |
| WhatsApp share | ❌ | ✅ |
| Data sovereignty | US West only | AWS São Paulo (sa-east-1) |

---

*See `docs/` for detailed architecture diagrams, full API spec, and competitive research.*
