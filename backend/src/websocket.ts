/**
 * WebSocket de entrega em tempo real ao app (espelha wss://ws.aisense.com/api/v2/client).
 *
 * Conexão:  wss://HOST/api/v2/client?token=<JWT>
 * Cliente → servidor:  { "type": "subscribe" | "unsubscribe", "meetingId": "..." }
 * Servidor → cliente:
 *   { type: "transcript_segment", meetingId, speakerLabel, text, startTime }
 *   { type: "summary_ready",      meetingId, summary }
 *   { type: "bot_status",         meetingId, status }
 *
 * O bot grava no PostgreSQL (outro processo), então o servidor consulta o banco
 * a cada segundo apenas para as reuniões inscritas.
 */

import type http from "node:http";
import jwt from "jsonwebtoken";
import { WebSocketServer, type WebSocket } from "ws";
import { prisma } from "./db.js";

const WS_PATH = "/api/v2/client";
const POLL_MS = 1000;
const PING_MS = 30_000;
const MAX_SUBSCRIPTIONS = 20;

interface Subscription {
  lastSegmentId: number;
  lastStatus: string | null;
  summarySent: boolean;
}

interface Client {
  ws: WebSocket;
  userId: string;
  subs: Map<string, Subscription>;
  alive: boolean;
}

export function attachWebSocket(server: http.Server, jwtSecret: string): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const clients = new Set<Client>();

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "", "http://localhost");
    if (url.pathname !== WS_PATH) return; // outros handlers de upgrade (se houver) cuidam do resto

    const deny = (code: number, msg: string) => {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    const token = url.searchParams.get("token");
    if (!token) return deny(401, "Unauthorized");
    let uid: string;
    try {
      const payload = jwt.verify(token, jwtSecret, { algorithms: ["HS256"] });
      if (typeof payload === "string" || !payload.sub) return deny(401, "Unauthorized");
      uid = payload.sub;
    } catch {
      return deny(401, "Unauthorized");
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, uid));
  });

  wss.on("connection", (ws: WebSocket, uid: string) => {
    const client: Client = { ws, userId: uid, subs: new Map(), alive: true };
    clients.add(client);

    ws.on("pong", () => (client.alive = true));
    ws.on("close", () => clients.delete(client));
    ws.on("error", () => clients.delete(client));
    ws.on("message", (raw) => {
      handleMessage(client, raw.toString()).catch((err) =>
        console.error("[WS] Erro ao tratar mensagem:", err)
      );
    });
  });

  const send = (client: Client, payload: object) => {
    if (client.ws.readyState === client.ws.OPEN) client.ws.send(JSON.stringify(payload));
  };

  async function handleMessage(client: Client, raw: string) {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return send(client, { type: "error", message: "Mensagem inválida" });
    }
    const meetingId = msg?.meetingId;
    if (typeof meetingId !== "string" || !meetingId) {
      return send(client, { type: "error", message: "meetingId é obrigatório" });
    }

    if (msg.type === "unsubscribe") {
      client.subs.delete(meetingId);
    } else if (msg.type === "subscribe") {
      if (client.subs.size >= MAX_SUBSCRIPTIONS) {
        return send(client, { type: "error", message: "Limite de inscrições atingido" });
      }
      // Só o dono da gravação pode assistir.
      const speech = await prisma.speech.findFirst({
        where: { otid: meetingId, userId: client.userId },
        select: { id: true },
      });
      if (!speech) return send(client, { type: "error", message: "Reunião não encontrada" });
      client.subs.set(meetingId, { lastSegmentId: 0, lastStatus: null, summarySent: false });
    }
  }

  let polling = false;
  const poll = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      for (const client of clients) {
        for (const [meetingId, sub] of client.subs) {
          await pushUpdates(client, meetingId, sub);
        }
      }
    } catch (err) {
      console.error("[WS] Erro no polling:", err);
    } finally {
      polling = false;
    }
  }, POLL_MS);

  async function pushUpdates(client: Client, meetingId: string, sub: Subscription) {
    const session = await prisma.botSession.findUnique({
      where: { meetingId },
      select: { status: true },
    });
    if (session && session.status !== sub.lastStatus) {
      sub.lastStatus = session.status;
      send(client, { type: "bot_status", meetingId, status: session.status });
    }

    const segments = await prisma.transcriptSegment.findMany({
      where: { meetingId, isPartial: false, id: { gt: sub.lastSegmentId } },
      orderBy: { id: "asc" },
      take: 200,
    });
    for (const s of segments) {
      sub.lastSegmentId = s.id;
      send(client, {
        type: "transcript_segment",
        meetingId,
        speakerLabel: s.speakerLabel,
        text: s.text,
        startTime: s.startTime,
      });
    }

    if (!sub.summarySent) {
      const summary = await prisma.meetingSummary.findUnique({ where: { meetingId } });
      if (summary) {
        sub.summarySent = true;
        send(client, {
          type: "summary_ready",
          meetingId,
          summary: {
            summary: summary.summary,
            keyPoints: summary.keyPoints,
            actionItems: summary.actionItems,
            decisions: summary.decisions,
            language: summary.language,
          },
        });
      }
    }
  }

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) {
        client.ws.terminate();
        clients.delete(client);
        continue;
      }
      client.alive = false;
      client.ws.ping();
    }
  }, PING_MS);

  wss.on("close", () => {
    clearInterval(poll);
    clearInterval(heartbeat);
  });
  server.on("close", () => wss.close());

  return wss;
}
