/**
 * Servidor do lançador de bots:
 *  a) API REST (/bot/*) — protegida por X-API-Key (só o backend deve chamá-la)
 *  b) WebSocket /bot-audio?meetingId=X — recebe o áudio WebM dos containers
 */

import "dotenv/config";
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { WebSocketServer, type WebSocket } from "ws";
import { isValidMeetUrl, startBotSession, stopBot } from "./launchBot.js";
import { verifySessionToken } from "./botAuth.js";
import { notifyAttendees, restoreAutoJoinTimers, syncCalendar } from "./calendarSync.js";
import { storage, type AutoStartType } from "./storage.js";
import { startTranscription } from "./transcribe.js";

const PORT = Number(process.env.PORT) || 3002;
const API_KEY = process.env.BOT_LAUNCHER_API_KEY || "";
const AUTO_START_TYPES: AutoStartType[] = ["always", "off", "scheduled"];

if (!API_KEY) {
  console.error("BOT_LAUNCHER_API_KEY não configurada. Encerrando.");
  process.exit(1);
}

const app = express();
// Atrás de proxy, defina TRUST_PROXY; o lançador normalmente fica só na rede interna.
if (process.env.TRUST_PROXY) app.set("trust proxy", Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
app.disable("x-powered-by");
app.use(express.json({ limit: "100kb" }));

const limiter = (limit: number) =>
  rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: "Muitas requisições" });
    },
  });

function requireApiKey(req: Request, res: Response, next: NextFunction) {
  const given = Buffer.from(String(req.header("x-api-key") ?? ""));
  const expected = Buffer.from(API_KEY);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    res.status(401).json({ error: "Não autorizado" });
    return;
  }
  next();
}

const asyncRoute =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.use("/bot", limiter(300), requireApiKey);

// POST /internal/session/:meeting_id/status { status: "in_meeting" | "ended" | "error", error? }
// Chamado pelo container do bot com o token da própria reunião (sem acesso ao banco).
const BOT_REPORTABLE = ["in_meeting", "ended", "error"] as const;
app.post(
  "/internal/session/:meeting_id/status",
  limiter(60),
  asyncRoute(async (req, res) => {
    const meetingId = String(req.params.meeting_id);
    const token = /^Bearer (.+)$/.exec(req.header("authorization") ?? "")?.[1];
    if (!verifySessionToken(API_KEY, meetingId, token)) {
      res.status(401).json({ error: "Não autorizado" });
      return;
    }
    const status = req.body?.status;
    if (!BOT_REPORTABLE.includes(status)) {
      res.status(400).json({ error: "status inválido" });
      return;
    }
    const session = await storage.getBotSession(meetingId);
    if (!session) {
      res.status(404).json({ error: "Reunião não encontrada" });
      return;
    }
    // Estados finais não regridem (ex.: /bot/stop já encerrou).
    if (session.status === "ended" || session.status === "error") {
      res.json({ status: session.status });
      return;
    }
    const now = new Date();
    if (status === "in_meeting") {
      await storage.updateBotSession(meetingId, { status, joinedAt: now });
    } else if (status === "ended") {
      await storage.updateBotSession(meetingId, { status, endedAt: now });
    } else {
      const msg = typeof req.body?.error === "string" ? req.body.error.slice(0, 500) : "Erro no bot";
      await storage.updateBotSession(meetingId, { status, error: msg, endedAt: now });
    }
    res.json({ status });
  })
);

// POST /bot/start { conf_url, calendar_meeting_id?, user_id?, meeting_len?, access_token? }
app.post(
  "/bot/start",
  asyncRoute(async (req, res) => {
    const { conf_url, calendar_meeting_id, user_id, meeting_len, access_token, bot_display_name } = req.body ?? {};
    if (typeof conf_url !== "string" || !isValidMeetUrl(conf_url)) {
      res.status(400).json({ error: "conf_url deve ser um link do Google Meet" });
      return;
    }

    // Aviso LGPD aos participantes, quando a reunião vem da agenda do usuário.
    if (user_id && calendar_meeting_id && typeof access_token === "string") {
      const settings = await storage.getUserSettings(String(user_id));
      const event = await storage.getCalendarEvent(String(user_id), String(calendar_meeting_id));
      if (settings.lgpdConsentEmails && event) {
        await notifyAttendees(access_token, event).catch((err) =>
          console.error("[Server] Falha ao enviar aviso LGPD:", err)
        );
      }
    }

    const meetingId = await startBotSession({
      confUrl: conf_url,
      userId: user_id ? String(user_id) : undefined,
      calendarMeetingId: calendar_meeting_id ? String(calendar_meeting_id) : undefined,
      meetingLenMinutes: Number(meeting_len) || undefined,
      botDisplayName: bot_display_name ? String(bot_display_name) : undefined,
    });
    const session = await storage.getBotSession(meetingId);
    res.status(201).json({ meeting_id: meetingId, status: session?.status ?? "joining" });
  })
);

// POST /bot/stop { meeting_id }
app.post(
  "/bot/stop",
  asyncRoute(async (req, res) => {
    const meetingId = req.body?.meeting_id;
    if (typeof meetingId !== "string") {
      res.status(400).json({ error: "meeting_id é obrigatório" });
      return;
    }
    const session = await storage.getBotSession(meetingId);
    if (!session) {
      res.status(404).json({ error: "Reunião não encontrada" });
      return;
    }
    const stopped = await stopBot(meetingId);
    if (session.status !== "ended" && session.status !== "error") {
      await storage.updateBotSession(meetingId, { status: "ended", endedAt: new Date() });
    }
    res.json({ meeting_id: meetingId, status: "ended", container_stopped: stopped });
  })
);

// GET /bot/status/:meeting_id
app.get(
  "/bot/status/:meeting_id",
  asyncRoute(async (req, res) => {
    const session = await storage.getBotSession(String(req.params.meeting_id));
    if (!session) {
      res.status(404).json({ error: "Reunião não encontrada" });
      return;
    }
    res.json({
      meeting_id: session.meetingId,
      status: session.status,
      joined_at: session.joinedAt ?? null,
      ended_at: session.endedAt ?? null,
      error: session.error ?? null,
    });
  })
);

// POST /bot/settings { user_id, auto_start_type, auto_share?, lgpd_consent_emails? }
app.post(
  "/bot/settings",
  asyncRoute(async (req, res) => {
    const { user_id, auto_start_type, auto_share, lgpd_consent_emails } = req.body ?? {};
    if (typeof user_id !== "string" || !user_id) {
      res.status(400).json({ error: "user_id é obrigatório" });
      return;
    }
    if (auto_start_type !== undefined && !AUTO_START_TYPES.includes(auto_start_type)) {
      res.status(400).json({ error: "auto_start_type deve ser 'always', 'off' ou 'scheduled'" });
      return;
    }
    for (const [name, v] of [
      ["auto_share", auto_share],
      ["lgpd_consent_emails", lgpd_consent_emails],
    ] as const) {
      if (v !== undefined && typeof v !== "boolean") {
        res.status(400).json({ error: `${name} deve ser booleano` });
        return;
      }
    }
    const saved = await storage.saveUserSettings(user_id, {
      ...(auto_start_type !== undefined && { autoStartType: auto_start_type }),
      ...(auto_share !== undefined && { autoShare: auto_share }),
      ...(lgpd_consent_emails !== undefined && { lgpdConsentEmails: lgpd_consent_emails }),
    });
    res.json({
      user_id,
      auto_start_type: saved.autoStartType,
      auto_share: saved.autoShare,
      lgpd_consent_emails: saved.lgpdConsentEmails,
    });
  })
);

// POST /bot/calendar/sync { user_id, access_token } — lista a agenda e agenda entradas automáticas
app.post(
  "/bot/calendar/sync",
  asyncRoute(async (req, res) => {
    const { user_id, access_token } = req.body ?? {};
    if (typeof user_id !== "string" || typeof access_token !== "string") {
      res.status(400).json({ error: "user_id e access_token são obrigatórios" });
      return;
    }
    res.json({ events: await syncCalendar(user_id, access_token) });
  })
);

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error("[Server] Erro:", err);
  const clientError = /inválid|obrigatóri/i.test(err.message);
  res.status(clientError ? 400 : 500).json({
    error: clientError ? err.message : "Erro interno do servidor",
  });
});

// ---------------------------------------------------------------------------
// WebSocket /bot-audio
// ---------------------------------------------------------------------------

/** Converte as mensagens de um WebSocket em um AsyncIterable<Buffer>. */
function websocketToAsyncIterable(ws: WebSocket): AsyncIterable<Buffer> {
  const queue: Buffer[] = [];
  let done = false;
  let wake: (() => void) | null = null;
  const notify = () => {
    wake?.();
    wake = null;
  };

  ws.on("message", (data, isBinary) => {
    if (!isBinary) return;
    queue.push(Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]));
    notify();
  });
  const finish = () => {
    done = true;
    notify();
  };
  ws.on("close", finish);
  ws.on("error", finish);

  return {
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!;
        } else if (done) {
          return;
        } else {
          await new Promise<void>((resolve) => (wake = resolve));
        }
      }
    },
  };
}

const activeStreams = new Set<string>();
const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });

wss.on("connection", (ws: WebSocket, meetingId: string) => {
  console.log(`[Audio] Bot conectado: ${meetingId}`);
  activeStreams.add(meetingId);
  startTranscription(meetingId, websocketToAsyncIterable(ws))
    .catch(async (err) => {
      console.error(`[Audio] Erro na transcrição de ${meetingId}:`, err);
      await storage
        .updateBotSession(meetingId, { error: `Falha na transcrição: ${String(err)}` })
        .catch(() => {});
    })
    .finally(() => {
      activeStreams.delete(meetingId);
      ws.close();
    });
});

const server = http.createServer(app);

server.on("upgrade", async (req, socket, head) => {
  try {
    const url = new URL(req.url ?? "", "http://localhost");
    const meetingId = url.searchParams.get("meetingId") ?? "";
    const reject = (code: number, msg: string) => {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (url.pathname !== "/bot-audio") return reject(404, "Not Found");

    // Só aceita áudio com o token da reunião, em sessões ativas criadas pelo lançador.
    if (!verifySessionToken(API_KEY, meetingId, url.searchParams.get("token"))) {
      return reject(401, "Unauthorized");
    }
    const session = meetingId ? await storage.getBotSession(meetingId) : null;
    if (!session || session.status === "ended" || session.status === "error") {
      return reject(403, "Forbidden");
    }
    if (activeStreams.has(meetingId)) return reject(409, "Conflict");

    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, meetingId));
  } catch {
    socket.destroy();
  }
});

server.listen(PORT, () => {
  console.log(`[Server] Lançador VozNota ouvindo na porta ${PORT}`);
  restoreAutoJoinTimers().catch((err) => console.error("[Server] Falha ao reagendar entradas automáticas:", err));
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    wss.close();
    server.close(() => process.exit(0));
  });
}
