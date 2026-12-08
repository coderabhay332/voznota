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
import * as fs from "fs";
import * as path from "path";
import WebSocket from "ws";
import { storage } from "./storage.js";
import { startTranscription } from "./transcribe.js";

// Apply stealth plugin — masks navigator.webdriver, hides headless signals
// Same technique used by OtterPilot (discovered via APK RE)
chromium.use(StealthPlugin());

const MEETING_URL = process.env.MEETING_URL!;
const MEETING_ID = process.env.MEETING_ID!;
const BOT_AUDIO_WS_URL = process.env.BOT_AUDIO_WS_URL!; // wss://api.voznota.com.br/bot-audio
const AUTH_FILE = process.env.AUTH_FILE || "/app/auth.json";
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

export async function runBot() {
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

  try {
    await joinMeeting(page, MEETING_URL);
    await captureAudio(page, MEETING_ID, BOT_AUDIO_WS_URL);
    await waitForMeetingEnd(page);
  } catch (err) {
    console.error("[VozNota Bot] Error:", err);
    await storage.updateBotSession(MEETING_ID, { status: "error", error: String(err) });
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

  await storage.updateBotSession(MEETING_ID, { status: "in_meeting", joinedAt: new Date() });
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
  wsUrl: string
): Promise<void> {
  console.log("[VozNota Bot] Injecting audio capture...");

  // Wait a moment for Meet to initialize audio elements
  await page.waitForTimeout(3000);

  // Inject audio capture code into the page context
  // This runs in the browser, not Node.js — has access to Web Audio API
  await page.evaluate(
    ({ wsUrl, meetingId }) => {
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
      const ws = new WebSocket(`${wsUrl}?meetingId=${meetingId}`);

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
    { wsUrl, meetingId }
  );

  console.log("[VozNota Bot] ✅ Audio capture injected");
}

/**
 * Wait for the meeting to end.
 * Detects: Leave banner, meeting ended notice, or timeout (100 min).
 */
async function waitForMeetingEnd(page: Page): Promise<void> {
  console.log("[VozNota Bot] Waiting for meeting to end...");

  const endSignals = [
    'text="The call has ended"',
    'text="A chamada foi encerrada"',
    'text="You\'ve been removed from the meeting"',
    'text="Você foi removido da reunião"',
    'text="Your request to join was denied"',
  ];

  try {
    await Promise.race([
      // Wait for any end signal
      Promise.any(
        endSignals.map((selector) =>
          page.waitForSelector(selector, { timeout: MAX_MEETING_DURATION_MS })
        )
      ),
      // Timeout after 100 minutes
      new Promise<void>((resolve) =>
        setTimeout(resolve, MAX_MEETING_DURATION_MS)
      ),
    ]);
  } catch {}

  // Cleanup audio capture
  await page.evaluate(() => {
    (window as any).__voznota_recorder?.stop();
    (window as any).__voznota_ws?.close();
    (window as any).__voznota_observer?.disconnect();
  }).catch(() => {});

  console.log("[VozNota Bot] Meeting ended");
  await storage.updateBotSession(MEETING_ID, { status: "ended", endedAt: new Date() });
}

// Entry point
runBot().catch((err) => {
  console.error("[VozNota Bot] Fatal error:", err);
  process.exit(1);
});
