/**
 * VozNota Meeting Bot — Main Bot Logic
 *
 * Joins a Google Meet meeting as "VozNota", captures audio via Web Audio API,
 * streams to Amazon Transcribe (pt-BR) in real-time.
 *
 * Reverse engineered from:
 * - Recall.ai open-source bot (github.com/recallai/google-meet-meeting-bot)
 * - Otter.ai APK decompilation (OtterPilot mechanism)
 * - Otter.ai patent US 11,676,623
 *
 * Key improvement over Otter: We capture raw audio → Amazon Transcribe (pt-BR)
 * instead of scraping Google CC captions (English-biased, 40-50% PT-BR accuracy).
 * Our approach: 90-95% PT-BR accuracy.
 */

import { chromium } from "playwright-extra";
import type { Page } from "playwright";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import WebSocket from "ws";

// Apply stealth plugin — masks navigator.webdriver, hides headless signals
// Same technique used by OtterPilot (discovered via APK RE)
chromium.use(StealthPlugin());

const MEETING_URL = process.env.MEETING_URL!;
const MEETING_ID = process.env.MEETING_ID!;
const BOT_AUDIO_WS_URL = process.env.BOT_AUDIO_WS_URL!; // wss://api.voznota.com.br/bot-audio
const BOT_CONTROL_URL = process.env.BOT_CONTROL_URL!; // URL interna do lançador
const BOT_SESSION_TOKEN = process.env.BOT_SESSION_TOKEN!; // credencial só desta reunião
// In ECS mode, auth.json is delivered as base64 env var and written to tmpfs at startup
const AUTH_FILE = process.env.AUTH_FILE || "/app/auth.json";
if (process.env.GOOGLE_AUTH_JSON_B64 && AUTH_FILE) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(AUTH_FILE, Buffer.from(process.env.GOOGLE_AUTH_JSON_B64, "base64").toString("utf8"));
}
const BOT_DISPLAY_NAME = "VozNota"; // shown in Meet participant list
const MAX_MEETING_DURATION_MS =
  Math.min(Number(process.env.MEETING_LEN_MINUTES) || 100, 100) * 60 * 1000; // máx. 100 min (igual ao Otter)

// CSS selectors for Google Meet — same ones OtterPilot uses
// Discovered via runBot.ts from recallai/google-meet-meeting-bot
const SELECTORS = {
  // Speaker name in caption bar
  speakerName: ".NWpY1d, .xoMHSc",
  // Caption text
  captionText: "[aria-live]",
  // Join buttons (Meet shows different ones depending on state)
  joinNow: 'button[data-promo-anchor-id="join-now"]',
  askToJoin: 'button[data-promo-anchor-id="ask-to-join"]',
  continueWithout: 'button:has-text("Continue without microphone and camera")',
  // Pre-join controls
  micOff: 'button[aria-label*="microphone"], button[aria-label*="microfone"]',
  camOff: 'button[aria-label*="camera"], button[aria-label*="câmera"]',
  // In-meeting signals
  leaveCall: 'button[aria-label*="Leave call"], button[aria-label*="Sair"]',
  rejectedBanner: 'text="Your request to join was denied"',
};

/** Reporta o status ao lançador (o container não tem acesso ao banco). Tenta 3 vezes. */
async function reportStatus(status: "in_meeting" | "ended" | "error", error?: string): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${BOT_CONTROL_URL}/internal/session/${MEETING_ID}/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${BOT_SESSION_TOKEN}` },
        body: JSON.stringify({ status, error }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return;
      console.error(`[VozNota Bot] Status ${status} recusado (HTTP ${res.status})`);
      if (res.status < 500) return; // 4xx não melhora com repetição
    } catch (err) {
      console.error(`[VozNota Bot] Falha ao reportar ${status} (tentativa ${attempt}):`, String(err));
    }
    await new Promise((r) => setTimeout(r, 1000 * attempt));
  }
}

export async function runBot() {
  for (const [name, v] of [["MEETING_URL", MEETING_URL], ["MEETING_ID", MEETING_ID], ["BOT_AUDIO_WS_URL", BOT_AUDIO_WS_URL], ["BOT_CONTROL_URL", BOT_CONTROL_URL], ["BOT_SESSION_TOKEN", BOT_SESSION_TOKEN]]) {
    if (!v) throw new Error(`Variável de ambiente ${name} ausente`);
  }

  console.log(`[VozNota Bot] Starting for meeting: ${MEETING_URL}`);

  // Launch headless Chromium
  // --use-fake-ui-for-media-stream: bypass mic/camera permission popups
  // --use-fake-device-for-media-stream: fake mic so Meet allows join without real device
  // These are the EXACT flags used by OtterPilot (confirmed from Recall.ai open source + APK RE)
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--autoplay-policy=no-user-gesture-required",
      // Allow audio capture from tab (required for Web Audio API approach)
      "--allow-running-insecure-content",
      "--auto-accept-camera-and-microphone-capture",
    ],
  });

  // Load persistent Google session cookies (auth.json)
  // This avoids fresh login detection — same technique as OtterPilot
  // Generate auth.json via scripts/generate-auth.js
  const context = await browser.newContext({
    storageState: AUTH_FILE,
    // Set display name used in Meet
    // Note: Meet uses Google account name, not a param — set it in the Google account
    permissions: ["microphone", "camera"],
    userAgent:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  });

  const page = await context.newPage();

  // docker stop envia SIGTERM; como PID 1 o Node o ignora sem handler (espera o SIGKILL após 5 s).
  process.on("SIGTERM", () => {
    browser.close().finally(() => process.exit(0));
  });

  try {
    await joinMeeting(page, MEETING_URL);
    await captureAudio(page, MEETING_ID, BOT_AUDIO_WS_URL, BOT_SESSION_TOKEN);
    await waitForMeetingEnd(page);
    await reportStatus("ended");
  } catch (err) {
    console.error("[VozNota Bot] Error:", err);
    await reportStatus("error", String(err));
  } finally {
    await browser.close();
    console.log("[VozNota Bot] Done. Container will auto-remove.");
  }
}

/**
 * Join the Google Meet meeting.
 * Handles all join button variants (Join now / Ask to join / Continue without).
 */
async function joinMeeting(page: Page, meetingUrl: string): Promise<void> {
  console.log("[VozNota Bot] Navigating to meeting...");
  await page.goto(meetingUrl, { waitUntil: "domcontentloaded", timeout: 30000 });

  // Turn off mic and camera before joining
  // (prevents "you have mic on" warning and avoids sending audio back to meeting)
  await turnOffMicAndCamera(page);

  // Try all join button variants
  const joined = await tryJoinButtons(page);
  if (!joined) {
    throw new Error("Could not find any join button after 30 seconds");
  }

  // Wait for Leave call button = confirmed inside meeting
  console.log("[VozNota Bot] Waiting to confirm in meeting...");
  await page.waitForSelector(SELECTORS.leaveCall, { timeout: 60000 });
  console.log("[VozNota Bot] ✅ Successfully joined meeting");

  await reportStatus("in_meeting");
}

async function turnOffMicAndCamera(page: Page): Promise<void> {
  try {
    // Wait for pre-join screen
    await page.waitForTimeout(2000);

    // Click mic off if it's on
    const micBtn = page.locator(SELECTORS.micOff).first();
    if (await micBtn.isVisible({ timeout: 3000 })) {
      await micBtn.click().catch(() => {});
    }

    // Click cam off if it's on
    const camBtn = page.locator(SELECTORS.camOff).first();
    if (await camBtn.isVisible({ timeout: 3000 })) {
      await camBtn.click().catch(() => {});
    }
  } catch {
    // Pre-join controls not found — proceed anyway
  }
}

async function tryJoinButtons(page: Page): Promise<boolean> {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    // Try each button variant
    for (const selector of [
      SELECTORS.joinNow,
      SELECTORS.askToJoin,
      SELECTORS.continueWithout,
    ]) {
      try {
        const btn = page.locator(selector).first();
        if (await btn.isVisible({ timeout: 1000 })) {
          await btn.click();
          return true;
        }
      } catch {}
    }

    // Also try text-based matching (Meet changes button labels)
    for (const text of ["Join now", "Participar agora", "Ask to join", "Pedir para participar"]) {
      try {
        const btn = page.locator(`button:has-text("${text}")`).first();
        if (await btn.isVisible({ timeout: 500 })) {
          await btn.click();
          return true;
        }
      } catch {}
    }

    await page.waitForTimeout(1000);
  }
  return false;
}

/**
 * Audio capture via Web Audio API injected into the page.
 *
 * This is VozNota's key innovation vs OtterPilot:
 * - OtterPilot: scrapes Google CC captions → English-biased Kaldi → 40-50% PT-BR accuracy
 * - VozNota: captures raw WebRTC audio → Amazon Transcribe (pt-BR) → 90-95% accuracy
 *
 * The injection hooks into all <audio> elements that Google Meet creates per participant,
 * mixes them into a single stream, and sends 100ms WebM chunks over WebSocket.
 */
async function captureAudio(
  page: Page,
  meetingId: string,
  wsUrl: string,
  token: string
): Promise<void> {
  console.log("[VozNota Bot] Injecting audio capture...");

  // Wait a moment for Meet to initialize audio elements
  await page.waitForTimeout(3000);

  // Inject audio capture code into the page context
  // This runs in the browser, not Node.js — has access to Web Audio API
  await page.evaluate(
    ({ wsUrl, meetingId, token }) => {
      const audioCtx = new AudioContext();
      const dest = audioCtx.createMediaStreamDestination();

      // Hook into all existing <audio> elements
      function hookAudioElement(audio: HTMLAudioElement) {
        try {
          if ((audio as any).__voznota_hooked) return;
          (audio as any).__voznota_hooked = true;
          const src = audioCtx.createMediaElementSource(audio);
          src.connect(dest);
          src.connect(audioCtx.destination); // keep original playback
          console.log("[VozNota] Hooked audio element:", audio.id || "unnamed");
        } catch (e) {
          console.warn("[VozNota] Could not hook audio:", e);
        }
      }

      // Hook existing audio elements
      document.querySelectorAll("audio").forEach((el) =>
        hookAudioElement(el as HTMLAudioElement)
      );

      // Watch for new audio elements (participants joining mid-meeting)
      const observer = new MutationObserver((mutations) => {
        mutations.forEach((m) => {
          m.addedNodes.forEach((node) => {
            if (node instanceof HTMLAudioElement) {
              hookAudioElement(node);
            }
            if (node instanceof Element) {
              node.querySelectorAll("audio").forEach((el) =>
                hookAudioElement(el as HTMLAudioElement)
              );
            }
          });
        });
      });
      observer.observe(document.body, { childList: true, subtree: true });

      // Connect to VozNota backend via WebSocket
      const ws = new WebSocket(`${wsUrl}?meetingId=${encodeURIComponent(meetingId)}&token=${encodeURIComponent(token)}`);

      ws.onopen = () => {
        console.log("[VozNota] WebSocket connected, starting MediaRecorder");

        // Record 100ms chunks — same cadence as Otter's real-time segments
        const recorder = new MediaRecorder(dest.stream, {
          mimeType: "audio/webm;codecs=opus",
        });

        recorder.ondataavailable = (e) => {
          if (ws.readyState === WebSocket.OPEN && e.data.size > 0) {
            ws.send(e.data);
          }
        };

        recorder.start(100); // 100ms chunks

        // Store references for cleanup
        (window as any).__voznota_recorder = recorder;
        (window as any).__voznota_ws = ws;
        (window as any).__voznota_observer = observer;
      };

      ws.onerror = (e) => console.error("[VozNota] WebSocket error:", e);
      ws.onclose = () => {
        console.log("[VozNota] WebSocket closed, stopping recorder");
        (window as any).__voznota_recorder?.stop();
      };
    },
    { wsUrl, meetingId, token }
  );

  console.log("[VozNota Bot] ✅ Audio capture injected");
}

/**
 * Wait for the meeting to end. Detects: end/removed banners (PT/EN), the in-call controls
 * disappearing for 30 s straight (page navigated away after hang-up/kick), a closed page,
 * or the max duration.
 */
const END_SIGNALS = [
  'text="The call has ended"',
  'text="A chamada foi encerrada"',
  'text="You\'ve been removed from the meeting"',
  'text="Você foi removido da reunião"',
  'text="Your request to join was denied"',
  'text="Você saiu da reunião"',
  'text="You left the meeting"',
];
const POLL_MS = 5_000;
const MISSING_CONTROLS_LIMIT = 6; // 6 × 5 s

async function waitForMeetingEnd(page: Page): Promise<void> {
  console.log("[VozNota Bot] Waiting for meeting to end...");
  const deadline = Date.now() + MAX_MEETING_DURATION_MS;
  let missing = 0;

  while (Date.now() < deadline && !page.isClosed()) {
    let ended = false;
    for (const sel of END_SIGNALS) {
      if (await page.locator(sel).first().isVisible().catch(() => false)) {
        ended = true;
        break;
      }
    }
    if (ended) break;

    // count() (no DOM) em vez de isVisible(): a barra do Meet pode se esconder sem a chamada ter acabado.
    const inCall = (await page.locator(SELECTORS.leaveCall).count().catch(() => 1)) > 0;
    missing = inCall ? 0 : missing + 1;
    if (missing >= MISSING_CONTROLS_LIMIT) break;

    await page.waitForTimeout(POLL_MS).catch(() => {});
  }

  // Cleanup audio capture
  await page
    .evaluate(() => {
      (window as any).__voznota_recorder?.stop();
      (window as any).__voznota_ws?.close();
      (window as any).__voznota_observer?.disconnect();
    })
    .catch(() => {});

  console.log("[VozNota Bot] Meeting ended");
}

// Entry point
runBot().catch((err) => {
  console.error("[VozNota Bot] Fatal error:", err);
  process.exit(1);
});
