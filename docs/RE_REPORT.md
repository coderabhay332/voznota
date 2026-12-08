# Otter.ai — Complete Reverse Engineering Report

> Full technical dissection of Otter.ai's web app, Android APK, and OtterPilot bot infrastructure.
> Used as reference architecture for VozNota.

---

## 1. Web App / API Layer

### App Info
- **Version:** 4.9.0
- **Build commit:** `9f47e1dfd5cfe8571e199683425def274b5c58c9`
- **Framework:** Next.js (client-rendered SPA)
- **API proxy:** `https://otter.ai/forward/api/v1/`
- **Backend company:** AISense Inc.

### Key Endpoints
| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/user` | Get user profile |
| GET | `/api/v1/my_agenda` | Fetch calendar events with meeting URLs |
| POST | `/api/v1/manage_virtual_assistant` | **Bot control — start/stop/extend** |
| POST | `/api/v1/update_agenda_settings` | Bot auto-join config |
| POST | `/api/v1/speech_start` | Start a recording session |
| POST | `/api/v1/speech_finish` | End a recording session |
| GET | `/api/v1/speeches` | List all recordings |
| GET | `/api/v1/speech` | Get single recording with transcript |
| POST | `/api/v1/upload_audio` | Upload audio file |
| GET | `/api/v1/update_calendar_meeting_settings` | Per-meeting bot override |

### Infrastructure
- **Audio storage:** `speech-prod.s3.us-west-2.amazonaws.com`
- **WebSocket (live):** `wss://ws.aisense.com/api/v2/client`
- **WebSocket (session):** `wss://session-server.otter.ai/api/v2/client/session`
- **STT engine:** Kaldi (custom, English-biased) — `f_kaldi` in every transcript segment
- **Payments:** Stripe — `pk_live_[REDACTED]`
- **Auth:** Django sessions + CSRF + Google/Apple/Microsoft OAuth
- **Feature flags:** Statsig
- **Analytics:** Amplitude + RudderStack + Braze
- **Environments:** prod (`api.aisense.com`), staging (`api-staging.aisense.com`), qa (`api-qa.aisense.com`)

---

## 2. OtterPilot Bot Architecture

### Bot Control API
**`POST /api/v1/manage_virtual_assistant`**

```json
// Join a live meeting by URL (ad-hoc)
{
  "conf_url": "https://meet.google.com/xxx-yyy-zzz",
  "action": "start",
  "meeting_len": 60
}

// Join via calendar event (auto-join)
{
  "calendar_meeting_id": 12345,
  "action": "start"
}

// Stop bot
{
  "speech_id": "abc123",
  "action": "stop"
}

// Extend session
{
  "speech_id": "abc123",
  "action": "extend"
}
```

**`POST /api/v1/update_agenda_settings`** — Global bot settings:
```json
{
  "raw_profile_auto_start_type": "always",   // "always" | "off" | "scheduled"
  "auto_share": true,
  "auto_share_for_va": true,
  "auto_snapshot_enabled": true,
  "va_email_to_host": true,
  "pre_meeting_disclaimer": true,
  "auto_share_in_meeting_chat": true
}
```

### `postSpeechStart` — Full Param List (from ApiService.java line 365)
```java
postSpeechStart(
  otid,                 // unique recording ID
  speechId,            // speech ID
  startTime,           // unix timestamp
  title,               // recording title
  appid,               // "otter-android" / "otter-web"
  uuid,                // device UUID
  cv,                  // client version
  network,             // "wifi" / "cellular"
  eventId,             // calendar event ID
  groupId,             // workspace group ID
  folderId,            // folder ID
  language,            // "en-US" / "pt-BR" etc
  country,             // "US" / "BR" etc
  selfEnroll,          // voice profile enrollment
  calendarMeetingId,   // links recording to calendar event
  meetingOtid,         // unique bot session ID
  ignoreMeetingEvent,  // force-join without calendar
  shareeContactEmails, // email consent notice to attendees (LGPD!)
  lidEnabled           // Language ID auto-detection (Kaldi feature)
)
```

### Key Params Decoded
| Param | Meaning | VozNota |
|---|---|---|
| `lidEnabled` | Language IDentification — auto-detect spoken language | Set `false`, hardcode `pt-BR` |
| `shareeContactEmails` | Email all meeting attendees a consent notice | Same — required for LGPD compliance |
| `meetingOtid` | Unique ID for bot session lifecycle | Generate UUID per bot session |
| `calendarMeetingId` | Links recording to Google Calendar event | Same — Google Calendar integration |
| `ignoreMeetingEvent` | Join without calendar trigger (manual join) | Expose as "join by URL" feature |

### Bot Display Name
From JS bundle `3jtl0m9jl3dbs.js`:
```js
e.s(["$", 0, "Notetaker", "w", 0, "Notetaker (Otter.ai)"])
```
This is what participants see in the Meet participant list. VozNota uses: `"VozNota"` or `"Assistente VozNota"`.

### Auto-Start Config Object (`NetworkMeetingAutoStartInfo`)
```kotlin
data class NetworkMeetingAutoStartInfo(
  @Json(name = "account_level_type") val accountLevelType: String?,     // "pro"|"team"|"free"
  @Json(name = "zoom_number_disabled") val zoomNumberDisabled: Boolean?, // Zoom phone dial-in
  @Json(name = "meeting_level_enabled") val meetingLevelEnabled: Boolean?, // per-meeting override
  @Json(name = "primary_recorder") val primaryRecorder: NetworkMeetingPrimaryRecorder?,
  @Json(name = "va_blocked_by_domain") val assistantBlockedByDomain: Boolean? // IT admin block
)
```

### VirtualAssistantAction Enum (from VirtualAssistantAction.java)
```java
public enum VirtualAssistantAction {
    Extend("extend"),
    Snapshot("snapshot"),
    Start("start"),
    Stop("stop"),
    Transcribe("transcribe");
}
```

---

## 3. Bot Join Flow — Step by Step

```
1. User connects Google Calendar
2. GET /api/v1/my_agenda?start_ts=X&end_ts=Y&sync_calendar=true
   → Returns CalendarMeetingItems with conf_url (meet.google.com URLs)
3. 5 minutes before meeting: server triggers bot
4. POST /api/v1/manage_virtual_assistant { conf_url, action: "start", meeting_len: 60 }
5. Server spawns Docker container:
   docker.createContainer({
     Image: "meetingbot-bot",
     AutoRemove: true,
     Env: ["MEETING_URL=...", "MEETING_ID=..."]
   })
6. Inside container — Playwright:
   chromium.launch({ headless: true, args: [
     "--use-fake-ui-for-media-stream",
     "--use-fake-device-for-media-stream",
     "--disable-blink-features=AutomationControlled",
     "--no-sandbox"
   ]})
7. Load auth.json (persistent Google session cookies)
8. page.goto(meetingUrl)
9. Click "Turn off microphone" + "Turn off camera"
10. Click "Join now" / "Ask to join" / "Continue without mic & camera"
11. Wait for Leave call button (confirmed in meeting)
12. POST /api/v1/speech_start { calendarMeetingId, meetingOtid, lidEnabled, shareeContactEmails }
13. Shift+C → enable Google CC captions
14. Inject MutationObserver:
    - Watch [aria-live] elements
    - Extract speaker (.NWpY1d / .xoMHSc CSS classes)
    - Fire window.onCaption(speaker, text)
    - Save to DB every 1 second
15. Detect meeting end (Leave banner) → POST /manage_virtual_assistant { action: "stop" }
16. POST /api/v1/speech_finish
17. Generate summary
18. Push to user via WebSocket
19. Container AutoRemove: true → self-destructs
```

### Anti-Detection Techniques
- `--use-fake-ui-for-media-stream` — bypass mic/camera permission popups
- `--use-fake-device-for-media-stream` — fake mic device so Meet doesn't block
- `puppeteer-extra-plugin-stealth` — masks `navigator.webdriver` flag
- `--disable-blink-features=AutomationControlled`
- Persistent Google session cookies (`auth.json`) — avoid fresh login detection
- Stable datacenter IP — avoids login anomaly alerts
- Real Google account with history (not fresh account)

---

## 4. Android APK RE

### APK Info
- **Package:** `com.aisense.otter`
- **ABI:** arm64-v8a
- **Size:** 26MB
- **Build variant:** `productionRelease`
- **Git commit:** `db7336e39251dab5ec11b6ab2362ea6b2b56becf`
- **Kotlin version:** 2.4.0
- **Decompiled:** 31,987 Java files, 226,101 methods (jadx 1.5.7)

### Key API Classes
- `com.aisense.otter.api.ApiService` — 92 Retrofit endpoints
- `com.aisense.otter.api.feature.myagenda.MyAgendaApiService` — bot + calendar endpoints
- `com.aisense.otter.api.streaming.WebSocketService` — real-time streaming
- `com.aisense.otter.service.AudioRecordService` — foreground recording service

### Room DB — 21 Tables
`Speech`, `Recording`, `HomeFeedSpeech`, `ai_chat_message`, `ai_chat_session`, `Speaker`, `SpeakerLabel`, `Transcript`, `Summary`, `Folder`, `Group`, `Workspace`, `Notification`, `CalendarEvent`, `Integration`, `Vocabulary`, `Tag`, `Annotation`, `Highlight`, `Comment`, `ActionItem`

### WebSocket Protocol
```
Auth: get_jwt_token → speech_start → connect wss://ws.aisense.com/api/v2/client?token=***&userid=Y
Two connection types:
  - "speech" → real-time recording, stream PCM audio → Kaldi segments
  - "speech_update" → collaboration, receive updates from other participants
```

### MyAgendaApiService — Full Interface
```java
// Get calendar + agenda
GET  /api/v1/my_agenda?start_ts&end_ts&sync_calendar   → MyAgendaAssistantResponse
GET  /api/v1/meeting?user_id&otid                       → MyAgendaMeetingResponse

// Bot control
POST /api/v1/manage_virtual_assistant { conf_url, action, meeting_len }  → start live bot
POST /api/v1/manage_virtual_assistant { calendar_meeting_id, action }    → start calendar bot
POST /api/v1/manage_virtual_assistant { speech_id, action }              → stop by speech ID
POST /api/v1/manage_virtual_assistant { speech_otid, action }            → stop by OTID

// Settings
POST /api/v1/update_agenda_settings { auto_share, auto_start_enum, ... }
POST /api/v1/update_agenda_settings { raw_profile_auto_start_type }      → auto-join toggle
POST /api/v1/update_agenda_settings { auto_share_for_va, ... }           → VA share settings
POST /api/v1/update_calendar_meeting_settings { calendar_meeting_id, ... } → per-meeting settings
POST api/v1/update_user_reshare_settings { allow_collaborators_to_share } → workspace share
```

---

## 5. PT-BR Accuracy Test (conducted 2026-12-08)

Live OtterPilot test with Portuguese speech:

| Said | Otter transcribed |
|---|---|
| "alcançar uma meta específica" | "ao cansar uma meta especique" |
| "agente de viagens" | "a gente deviagems" |
| "corretor de imóveis" | "um correr de imoves" |
| "ferramentas" | "fejamentas" |
| "ele toma decisões" | "hedor toma desse son si es" |

**Estimated accuracy: 40–50%** — completely unusable for PT-BR.

Root cause: Otter uses Kaldi with LID (`lidEnabled=true`) but Kaldi's acoustic model is English-biased. Even when it detects Portuguese, it falls back to English phonemes.

**Amazon Transcribe pt-BR on same audio: ~90–95% accuracy** — this is the entire VozNota competitive moat.

---

## 6. Patent US 11,676,623

- **Filed:** February 2022
- **Granted:** June 2023
- **Title:** "Joining virtual meetings as a participant to capture and transcribe audio"

Key claims:
1. Bot joins as "first virtual participant" in a conference
2. Bot configured to capture audio data from the conference
3. Real-time transcription while conversation occurs
4. Calendar-driven auto-join from calendar event URL
5. Server-side bot (not client-side) — scales independently

VozNota replicates the same mechanism but: (a) swaps Kaldi for Amazon Transcribe, (b) hardcodes pt-BR, (c) sends LGPD consent emails.

---

## 7. Infrastructure Cost Model

| Item | Cost per 30-min meeting |
|---|---|
| EC2 t3.medium (30 min) | ~$0.02 |
| Amazon Transcribe pt-BR (30 min × $0.006/min) | $0.18 |
| Claude summary (Bedrock) | ~$0.003 |
| **Total per meeting** | **~$0.20** |

Break-even: 17 meetings/month on Pro plan (R$19.90/mo ≈ $3.50).
At 100 users × 20 meetings = 2,000 meetings → $400 cost vs $700 revenue = 43% margin.
