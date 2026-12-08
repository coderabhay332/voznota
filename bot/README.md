# VozNota Meeting Bot

Headless Chrome bot that joins Google Meet meetings and streams audio to Amazon Transcribe (pt-BR).

## Architecture

```
Calendar Event → manage_virtual_assistant API
                        ↓
              Docker Container (per meeting)
                        ↓
              Playwright + Chromium (headless)
                        ↓
              Join Google Meet as "VozNota"
                        ↓
              Inject Web Audio API → capture mixed audio
                        ↓
              MediaRecorder (audio/webm, 100ms chunks)
                        ↓
              WebSocket → Backend API
                        ↓
              Amazon Transcribe Streaming (pt-BR)
                        ↓
              Real-time transcript segments → DB
                        ↓
              Meeting ends → Claude summary (Bedrock)
```

## How OtterPilot Does It (Reversed)

Otter uses **caption scraping** (not audio capture):
1. Enables Google CC captions via Shift+C
2. Injects MutationObserver on `[aria-live]` DOM elements
3. Extracts speaker name from `.NWpY1d` / `.xoMHSc` CSS classes
4. Reads caption text changes in real-time
5. Saves to DB every 1 second

**Problem:** Google's CC engine is English-biased → 40-50% PT-BR accuracy.

**VozNota fix:** Capture raw audio → Amazon Transcribe (pt-BR) → 90-95% accuracy.

## Files

- `Dockerfile` — container image for the bot
- `docker-compose.yml` — local dev + prod deployment
- `src/runBot.ts` — main Playwright bot logic
- `src/audioCapture.ts` — Web Audio API injection for audio capture
- `src/launchBot.ts` — Docker container spawner (one per meeting)
- `src/server.ts` — Express API server
- `src/transcribe.ts` — Amazon Transcribe Streaming integration
- `src/summarize.ts` — Claude Bedrock summary generation
- `src/storage.ts` — PostgreSQL storage layer
- `scripts/generate-auth.js` — Generate Google session cookies for bot account
- `prisma/schema.prisma` — Database schema
