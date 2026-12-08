/**
 * Lançador de bots — Docker (dev) ou ECS RunTask (prod).
 *
 * BOT_DISPATCH_MODE=ecs    → produção: um ECS Task por reunião, sem socket Docker.
 *                             Launcher roda em Fargate (sem /var/run/docker.sock).
 * BOT_DISPATCH_MODE=docker → dev local: Dockerode, igual ao original.
 *
 * Mudanças chave vs. original:
 *  - ECS mode: sem privilégio de root no host (sem Docker socket)
 *  - Google bot account pool: sorteia uma conta por reunião (round-robin)
 *    em vez de um único auth.json estático
 *  - auth.json passado inline como base64 via env var do ECS Task
 */

import path from "node:path";
import { randomUUID } from "node:crypto";
import { sessionToken } from "./botAuth.js";
import { storage } from "./storage.js";

const DISPATCH_MODE = process.env.BOT_DISPATCH_MODE ?? "docker";
const AWS_REGION    = process.env.AWS_REGION ?? "sa-east-1";
const API_KEY       = process.env.BOT_LAUNCHER_API_KEY ?? "";
const BOT_AUDIO_WS  = process.env.BOT_AUDIO_WS_URL ?? "";
const BOT_CTRL_URL  = process.env.BOT_CONTROL_URL  ?? "";

// ECS config (usado somente em modo ECS)
const ECS_CLUSTER  = process.env.BOT_ECS_CLUSTER ?? "";
const TASK_DEF     = process.env.BOT_TASK_DEFINITION ?? "voznota-bot";
const BOT_SUBNETS  = (process.env.BOT_SUBNETS ?? "").split(",").filter(Boolean);
const BOT_SG       = process.env.BOT_SECURITY_GROUP ?? "";

// Google bot account pool: ARNs do Secrets Manager separados por vírgula
// Cada secret: { "email": "...", "auth_json_b64": "<base64 do auth.json>" }
const BOT_ACCOUNT_ARNS = (process.env.GOOGLE_BOT_ACCOUNT_ARNS ?? "").split(",").filter(Boolean);

// Docker config (usado somente em modo Docker)
const BOT_IMAGE     = process.env.BOT_IMAGE || "voznota-bot";
const MEET_URL_RE   = /^https:\/\/meet\.google\.com\/[a-z0-9-]+(\?[^\s]*)?$/i;
const MEETING_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Contador round-robin para o pool de contas (por instância do launcher)
let accountIdx = 0;

/** Map meetingId → ECS task ARN (para StopTask) */
const ecsTaskArns = new Map<string, string>();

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

export interface StartSessionParams {
  confUrl: string;
  userId?: string;
  calendarMeetingId?: string;
  meetingLenMinutes?: number;
}

/** Cria a sessão no banco e lança o bot (ECS ou Docker). Retorna o meetingId. */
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
    if (DISPATCH_MODE === "ecs") {
      await startBotECS(meetingId, params);
    } else {
      await launchBot(params.confUrl, meetingId, { meetingLenMinutes: params.meetingLenMinutes });
    }
  } catch (err) {
    await storage
      .updateBotSession(meetingId, { status: "error", error: String(err), endedAt: new Date() })
      .catch(() => {});
    throw err;
  }
  return meetingId;
}

// ---------------------------------------------------------------------------
// ECS dispatch — produção
// ---------------------------------------------------------------------------
async function startBotECS(meetingId: string, params: StartSessionParams): Promise<void> {
  // Importação lazy — SDK não precisa estar instalado no modo Docker
  const { ECSClient, RunTaskCommand } = await import("@aws-sdk/client-ecs");
  const { SecretsManagerClient, GetSecretValueCommand } = await import("@aws-sdk/client-secrets-manager");

  const ecsClient = new ECSClient({ region: AWS_REGION });
  const smClient  = new SecretsManagerClient({ region: AWS_REGION });

  if (BOT_ACCOUNT_ARNS.length === 0) {
    throw new Error("GOOGLE_BOT_ACCOUNT_ARNS não configurado");
  }

  // Sorteia conta do pool round-robin
  const arn        = BOT_ACCOUNT_ARNS[accountIdx % BOT_ACCOUNT_ARNS.length];
  accountIdx++;
  const secretResp = await smClient.send(new GetSecretValueCommand({ SecretId: arn }));
  const account    = JSON.parse(secretResp.SecretString ?? "{}") as {
    email: string;
    auth_json_b64: string;
  };

  if (!account.auth_json_b64 || !account.email) {
    throw new Error(`Conta bot mal configurada no secret ${arn}`);
  }

  const token = sessionToken(API_KEY, meetingId);
  const len   = Math.min(Math.max(Math.floor(params.meetingLenMinutes ?? 100), 1), 100);

  if (!BOT_AUDIO_WS) throw new Error("BOT_AUDIO_WS_URL não configurada");
  if (!BOT_CTRL_URL) throw new Error("BOT_CONTROL_URL não configurada");
  if (!ECS_CLUSTER)  throw new Error("BOT_ECS_CLUSTER não configurado");
  if (BOT_SUBNETS.length === 0) throw new Error("BOT_SUBNETS não configurado");
  if (!BOT_SG)       throw new Error("BOT_SECURITY_GROUP não configurado");

  const result = await ecsClient.send(new RunTaskCommand({
    cluster:        ECS_CLUSTER,
    taskDefinition: TASK_DEF,
    launchType:     "EC2",
    count:          1,
    networkConfiguration: {
      awsvpcConfiguration: {
        subnets:        BOT_SUBNETS,
        securityGroups: [BOT_SG],
        assignPublicIp: "DISABLED",
      },
    },
    overrides: {
      containerOverrides: [{
        name: "bot",
        environment: [
          { name: "MEETING_URL",           value: params.confUrl },
          { name: "MEETING_ID",            value: meetingId },
          { name: "BOT_AUDIO_WS_URL",      value: BOT_AUDIO_WS },
          { name: "AUTH_FILE",             value: "/tmp/auth.json" },
          { name: "MEETING_LEN_MINUTES",   value: String(len) },
          { name: "BOT_CONTROL_URL",       value: BOT_CTRL_URL },
          { name: "BOT_SESSION_TOKEN",     value: token },
          // auth.json entregue inline como base64 — bot grava em /tmp/auth.json na inicialização
          { name: "GOOGLE_AUTH_JSON_B64",  value: account.auth_json_b64 },
          { name: "GOOGLE_BOT_EMAIL",      value: account.email },
        ],
      }],
    },
    tags: [
      { key: "voznota:meetingId", value: meetingId },
      { key: "voznota:managed",   value: "true" },
    ],
  }));

  const taskArn = result.tasks?.[0]?.taskArn;
  if (!taskArn) {
    const failure = result.failures?.[0];
    throw new Error(`ECS RunTask falhou: ${failure?.reason ?? "desconhecido"} (${failure?.arn ?? ""})`);
  }

  ecsTaskArns.set(meetingId, taskArn);
  await storage.updateBotSession(meetingId, { status: "joining" });
  console.log(`[ECS] Task lançada para reunião ${meetingId}: ${taskArn}`);
}

// ---------------------------------------------------------------------------
// Docker dispatch — desenvolvimento local (original preservado)
// ---------------------------------------------------------------------------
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

  const { default: Docker } = await import("dockerode");
  const docker = new Docker({
    socketPath: process.env.DOCKER_SOCKET || "/var/run/docker.sock",
  });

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

  followLogs(container, meetingId, docker);
}

function followLogs(container: any, meetingId: string, docker: any): void {
  container
    .logs({ follow: true, stdout: true, stderr: true })
    .then((stream: any) => {
      const prefixed = (out: NodeJS.WriteStream): NodeJS.WritableStream => ({
        write: (chunk: Buffer) => {
          for (const line of chunk.toString("utf8").split("\n")) {
            if (line.trim()) out.write(`[bot:${meetingId}] ${line}\n`);
          }
          return true;
        },
      } as unknown as NodeJS.WritableStream);
      docker.modem.demuxStream(stream, prefixed(process.stdout), prefixed(process.stderr));
      stream.on("end", () => console.log(`[Launcher] Container da reunião ${meetingId} encerrou`));
      stream.on("error", () => {});
    })
    .catch((err: any) => {
      console.warn(`[Launcher] Não foi possível seguir logs de ${meetingId}: ${err.message}`);
    });
}

/** Para o bot da reunião (ECS task ou Docker container). Retorna false se não existe. */
export async function stopBot(meetingId: string): Promise<boolean> {
  if (!MEETING_ID_RE.test(meetingId)) return false;

  if (DISPATCH_MODE === "ecs") {
    const taskArn = ecsTaskArns.get(meetingId);
    if (!taskArn) return false;
    try {
      const { ECSClient, StopTaskCommand } = await import("@aws-sdk/client-ecs");
      const ecsClient = new ECSClient({ region: AWS_REGION });
      await ecsClient.send(new StopTaskCommand({
        cluster: ECS_CLUSTER,
        task:    taskArn,
        reason:  "Parado pelo usuário",
      }));
      ecsTaskArns.delete(meetingId);
      return true;
    } catch (err: any) {
      console.error(`[ECS] StopTask falhou para ${meetingId}:`, err);
      return false;
    }
  } else {
    const { default: Docker } = await import("dockerode");
    const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET || "/var/run/docker.sock" });
    try {
      await docker.getContainer(containerName(meetingId)).stop({ t: 5 });
      return true;
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.statusCode === 304) return false;
      throw err;
    }
  }
}
