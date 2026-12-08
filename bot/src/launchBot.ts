/**
 * Lançador de containers Docker — um container por reunião (como o OtterPilot).
 */

import Docker from "dockerode";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { sessionToken } from "./botAuth.js";
import { storage } from "./storage.js";

const docker = new Docker({
  socketPath: process.env.DOCKER_SOCKET || "/var/run/docker.sock",
});

const BOT_IMAGE = process.env.BOT_IMAGE || "voznota-bot";
const MEET_URL_RE = /^https:\/\/meet\.google\.com\/[a-z0-9-]+(\?[^\s]*)?$/i;
const MEETING_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidMeetUrl(url: string): boolean {
  return MEET_URL_RE.test(url);
}

function containerName(meetingId: string): string {
  return `voznota-bot-${meetingId}`;
}

export interface LaunchOptions {
  /** Duração máxima da reunião em minutos (1–100). */
  meetingLenMinutes?: number;
}

/**
 * Sobe um container do bot para a reunião.
 * Resolve quando o container foi iniciado; os logs continuam sendo
 * acompanhados em segundo plano até o container encerrar (AutoRemove).
 */
export async function launchBot(
  meetingUrl: string,
  meetingId: string,
  options: LaunchOptions = {}
): Promise<void> {
  if (!isValidMeetUrl(meetingUrl)) {
    throw new Error("URL inválida: informe um link do Google Meet (https://meet.google.com/...)");
  }
  if (!MEETING_ID_RE.test(meetingId)) {
    throw new Error("meeting_id inválido");
  }
  const wsUrl = process.env.BOT_AUDIO_WS_URL;
  if (!wsUrl) throw new Error("BOT_AUDIO_WS_URL não configurada");
  const controlUrl = process.env.BOT_CONTROL_URL;
  if (!controlUrl) throw new Error("BOT_CONTROL_URL não configurada");
  const apiKey = process.env.BOT_LAUNCHER_API_KEY;
  if (!apiKey) throw new Error("BOT_LAUNCHER_API_KEY não configurada");

  // Caminho do auth.json no HOST do Docker (o bind é resolvido pelo daemon).
  const hostAuthFile = path.resolve(
    process.env.BOT_AUTH_FILE_HOST || process.env.AUTH_FILE || "./auth.json"
  );
  const len = Math.min(Math.max(Math.floor(options.meetingLenMinutes ?? 100), 1), 100);

  const container = await docker.createContainer({
    Image: BOT_IMAGE,
    name: containerName(meetingId),
    Env: [
      `MEETING_URL=${meetingUrl}`,
      `MEETING_ID=${meetingId}`,
      `BOT_AUDIO_WS_URL=${wsUrl}`,
      `AUTH_FILE=/app/auth.json`,
      `MEETING_LEN_MINUTES=${len}`,
      // O bot NÃO recebe credenciais do banco: reporta status ao lançador com um token só desta reunião.
      `BOT_CONTROL_URL=${controlUrl}`,
      `BOT_SESSION_TOKEN=${sessionToken(apiKey, meetingId)}`,
    ],
    HostConfig: {
      AutoRemove: true,
      Binds: [`${hostAuthFile}:/app/auth.json:ro`],
      ShmSize: 2 * 1024 * 1024 * 1024, // Chromium precisa de /dev/shm grande
      Memory: 2 * 1024 * 1024 * 1024,
      PidsLimit: 512,
      SecurityOpt: ["no-new-privileges:true"],
      CapDrop: ["ALL"],
      NetworkMode: process.env.BOT_DOCKER_NETWORK || "bridge",
    },
    Labels: { "voznota.meeting_id": meetingId },
  });

  await container.start();
  await storage.updateBotSession(meetingId, { status: "joining" });
  console.log(`[Launcher] Container ${containerName(meetingId)} iniciado`);

  followLogs(container, meetingId);
}

function prefixed(out: NodeJS.WriteStream, meetingId: string): NodeJS.WritableStream {
  return {
    write: (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.trim()) out.write(`[bot:${meetingId}] ${line}\n`);
      }
      return true;
    },
  } as unknown as NodeJS.WritableStream;
}

function followLogs(container: Docker.Container, meetingId: string): void {
  container
    .logs({ follow: true, stdout: true, stderr: true })
    .then((stream) => {
      docker.modem.demuxStream(
        stream,
        prefixed(process.stdout, meetingId),
        prefixed(process.stderr, meetingId)
      );
      stream.on("end", () => console.log(`[Launcher] Container da reunião ${meetingId} encerrou`));
      stream.on("error", () => {});
    })
    .catch((err) => {
      // Com AutoRemove o container pode sumir antes dos logs serem anexados.
      console.warn(`[Launcher] Não foi possível seguir logs de ${meetingId}: ${err.message}`);
    });
}

/** Para o container da reunião. Retorna false se ele já não existe. */
export async function stopBot(meetingId: string): Promise<boolean> {
  if (!MEETING_ID_RE.test(meetingId)) return false;
  try {
    await docker.getContainer(containerName(meetingId)).stop({ t: 5 });
    return true;
  } catch (err: any) {
    if (err?.statusCode === 404 || err?.statusCode === 304) return false;
    throw err;
  }
}

export interface StartSessionParams {
  confUrl: string;
  userId?: string;
  calendarMeetingId?: string;
  meetingLenMinutes?: number;
}

/** Cria a sessão no banco e lança o container. Retorna o meetingId. */
export async function startBotSession(params: StartSessionParams): Promise<string> {
  if (!isValidMeetUrl(params.confUrl)) {
    throw new Error("URL inválida: informe um link do Google Meet (https://meet.google.com/...)");
  }
  const meetingId = randomUUID();
  await storage.saveBotSession({
    meetingId,
    userId: params.userId ?? null,
    confUrl: params.confUrl,
    calendarMeetingId: params.calendarMeetingId ?? null,
    status: "pending",
  });
  try {
    await launchBot(params.confUrl, meetingId, { meetingLenMinutes: params.meetingLenMinutes });
  } catch (err) {
    await storage
      .updateBotSession(meetingId, { status: "error", error: String(err), endedAt: new Date() })
      .catch(() => {});
    throw err;
  }
  return meetingId;
}
