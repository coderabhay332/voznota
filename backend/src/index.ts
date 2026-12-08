/**
 * API principal do VozNota. Espelha os endpoints do Otter (manage_virtual_assistant,
 * speeches, my_agenda...) para que o app mobile use o mesmo contrato.
 */

import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import bcrypt from "bcryptjs";
import express, { type NextFunction, type Request, type Response } from "express";
import { expressjwt, type Request as JWTRequest } from "express-jwt";
import helmet from "helmet";
import multer from "multer";
import type { Prisma } from "@prisma/client";
import { google } from "googleapis";
import { PLAN_MINUTES, prisma, type Plan } from "./db.js";
import { decrypt, encrypt } from "./crypto.js";
import { launcher, LauncherError } from "./launcher.js";
import { allowUnverified, isConfigured as playConfigured, PlayVerificationError, verifyPlayPurchase } from "./playBilling.js";
import {
  JWT_AUDIENCE,
  JWT_ISSUER,
  SHORT_TTL_SECONDS,
  isRevoked,
  limits,
  revokeToken as persistRevocation,
  signToken as signJwt,
} from "./security.js";
import { attachWebSocket } from "./websocket.js";

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error("JWT_SECRET ausente ou curto demais (mínimo 32 caracteres). Encerrando.");
  process.exit(1);
}
const PORT = Number(process.env.PORT) || 3000;
const MEET_URL_RE = /^https:\/\/meet\.google\.com\/[a-z0-9-]+(\?[^\s]*)?$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const AUTO_START_TYPES = ["always", "off", "scheduled"];
const ACTIVE_STATUSES = ["pending", "joining", "in_meeting"];
// Dummy hash para igualar o tempo de resposta quando o e-mail não existe.
const DUMMY_HASH = bcrypt.hashSync("voznota-dummy", 10);

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const app = express();
// Atrás de proxy/ALB, defina TRUST_PROXY (nº de proxies confiáveis). Sem isso req.ip é o do proxy
// e o limite de taxa por IP passa a valer para todos os clientes juntos.
if (process.env.TRUST_PROXY) {
  const n = Number(process.env.TRUST_PROXY);
  app.set("trust proxy", Number.isInteger(n) && n >= 0 ? n : process.env.TRUST_PROXY);
}
app.use(helmet());
app.use(limits.global);
app.use(express.json({ limit: "100kb" }));

const asyncRoute =
  (fn: (req: JWTRequest, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req as JWTRequest, res).catch(next);

const requireAuth = expressjwt({
  secret: JWT_SECRET,
  algorithms: ["HS256"],
  issuer: JWT_ISSUER,
  audience: JWT_AUDIENCE,
});
const userId = (req: JWTRequest) => String(req.auth?.sub);

const signToken = (id: string) => signJwt(JWT_SECRET!, id);
// bcrypt ignora tudo após 72 bytes; limita em bytes (não em caracteres) para não truncar em silêncio.
const MAX_PASSWORD_BYTES = 72;

const publicUser = (u: { id: string; email: string; name: string; plan: string; minutesUsed: number; createdAt: Date }) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  plan: u.plan,
  minutes_used: u.minutesUsed,
  minutes_limit: PLAN_MINUTES[u.plan as Plan] ?? PLAN_MINUTES.free,
  created_at: u.createdAt,
});

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Rotas públicas
// ---------------------------------------------------------------------------

app.post(
  "/api/v1/auth/register",
  limits.register,
  asyncRoute(async (req, res) => {
    const { email, password, name } = req.body ?? {};
    if (typeof email !== "string" || !EMAIL_RE.test(email) || email.length > 254) {
      throw new HttpError(400, "E-mail inválido");
    }
    if (typeof password !== "string" || password.length < 8 || Buffer.byteLength(password) > MAX_PASSWORD_BYTES) {
      throw new HttpError(400, "A senha deve ter pelo menos 8 caracteres e no máximo 72 bytes");
    }
    if (password.toLowerCase() === email.trim().toLowerCase()) {
      throw new HttpError(400, "A senha não pode ser igual ao e-mail");
    }
    if (typeof name !== "string" || !name.trim() || name.length > 100) {
      throw new HttpError(400, "Nome é obrigatório");
    }
    const normalized = email.trim().toLowerCase();
    if (await prisma.user.findUnique({ where: { email: normalized } })) {
      throw new HttpError(409, "Este e-mail já está cadastrado");
    }
    const user = await prisma.user.create({
      data: { email: normalized, name: name.trim(), password: await bcrypt.hash(password, 12) },
    });
    res.status(201).json({ token: signToken(user.id), user: publicUser(user) });
  })
);

app.post(
  "/api/v1/auth/login",
  limits.loginIp,
  limits.loginAccount,
  asyncRoute(async (req, res) => {
    const { email, password } = req.body ?? {};
    if (typeof email !== "string" || typeof password !== "string" || password.length > 1024) {
      throw new HttpError(400, "E-mail e senha são obrigatórios");
    }
    const user = await prisma.user.findUnique({ where: { email: email.trim().toLowerCase() } });
    const ok = await bcrypt.compare(password, user?.password ?? DUMMY_HASH);
    if (!user || !ok) throw new HttpError(401, "E-mail ou senha incorretos");
    res.json({ token: signToken(user.id), user: publicUser(user) });
  })
);

// ---------------------------------------------------------------------------
// API estendida: helpers
// ---------------------------------------------------------------------------

const UPLOAD_DIR = process.env.UPLOAD_DIR || "/tmp/voznota_uploads";
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const IMAGE_EXT: Record<string, string> = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_BULK = 500;
const EDIT_LOCK_MS = 30 * 60_000;
const SHARE_TOKEN_RE = /^[a-f0-9]{64}$/;
const OTID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const sha256 = (v: string) => crypto.createHash("sha256").update(v).digest("hex");
const randomToken = () => crypto.randomBytes(32).toString("hex");
const isDev = () => process.env.NODE_ENV !== "production";

/** Lê um parâmetro da query (GET) ou do corpo (POST/PUT). */
const param = (req: Request, name: string): unknown => req.query[name] ?? req.body?.[name];

function reqString(v: unknown, label: string, max = 200): string {
  if (typeof v !== "string" || !v.trim()) throw new HttpError(400, `${label} é obrigatório`);
  if (v.length > max) throw new HttpError(400, `${label} deve ter no máximo ${max} caracteres`);
  return v.trim();
}

function strList(v: unknown, label: string, max = MAX_BULK): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > max || v.some((x) => typeof x !== "string" || !x || x.length > 254)) {
    throw new HttpError(400, `${label} deve ser uma lista com 1 a ${max} itens`);
  }
  return [...new Set(v as string[])];
}

function emailList(v: unknown): string[] {
  const list = strList(v, "emails", 50).map((e) => e.trim().toLowerCase());
  if (list.some((e) => !EMAIL_RE.test(e))) throw new HttpError(400, "Lista de e-mails contém endereço inválido");
  return [...new Set(list)];
}

function pagination(req: Request) {
  const page = Math.max(parseInt(String(req.query.page ?? "1"), 10) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(String(req.query.page_size ?? "20"), 10) || 20, 1), 100);
  return { page, pageSize, skip: (page - 1) * pageSize };
}

type SpeechRow = Awaited<ReturnType<typeof prisma.speech.findFirstOrThrow>>;
const speechJson = (s: SpeechRow) => ({
  otid: s.otid,
  title: s.title,
  language: s.language,
  duration: s.duration,
  status: s.status,
  calendar_meeting_id: s.calendarMeetingId,
  folder_id: s.folderId,
  read_at: s.readAt,
  image_url: s.imageUrl,
  created_at: s.createdAt,
});

async function ownedSpeech(uid: string, otid: unknown) {
  const id = reqString(otid, "otid", 64);
  const speech = await prisma.speech.findFirst({ where: { otid: id, userId: uid } });
  if (!speech) throw new HttpError(404, "Gravação não encontrada");
  return speech;
}

async function ownedFolder(uid: string, folderId: unknown) {
  const folder = await prisma.folder.findFirst({ where: { id: reqString(folderId, "folder_id", 64), userId: uid } });
  if (!folder) throw new HttpError(404, "Pasta não encontrada");
  return folder;
}

async function groupMembership(uid: string, groupId: unknown) {
  const m = await prisma.groupMember.findUnique({
    where: { groupId_userId: { groupId: reqString(groupId, "group_id", 64), userId: uid } },
  });
  if (!m) throw new HttpError(404, "Grupo não encontrado");
  return m;
}

async function groupOwnership(uid: string, groupId: unknown) {
  const m = await groupMembership(uid, groupId);
  if (m.role !== "owner") throw new HttpError(403, "Apenas o dono do grupo pode fazer isso");
  return m;
}

const transcriptJson = (segs: { id: number; speakerLabel: string; text: string; startTime: number; endTime: number }[]) =>
  segs.map((s) => ({
    id: s.id,
    speaker_label: s.speakerLabel,
    text: s.text,
    start_time: s.startTime,
    end_time: s.endTime,
  }));

const finalSegments = (otid: string) =>
  prisma.transcriptSegment.findMany({ where: { meetingId: otid, isPartial: false }, orderBy: { id: "asc" } });

/** Remove do disco um arquivo salvo em UPLOAD_DIR a partir da URL pública. */
function removeUpload(url: string | null | undefined): void {
  if (!url || !url.startsWith("/uploads/")) return;
  fs.unlink(path.join(UPLOAD_DIR, path.basename(url)), () => {});
}

/** Apaga gravações e tudo que depende delas (transcrição, resumo, sessão, notas). */
async function purgeSpeeches(uid: string, otids: string[]): Promise<number> {
  const speeches = await prisma.speech.findMany({ where: { userId: uid, otid: { in: otids } } });
  if (speeches.length === 0) return 0;
  const ids = speeches.map((s) => s.otid);
  await prisma.$transaction([
    prisma.transcriptSegment.deleteMany({ where: { meetingId: { in: ids } } }),
    prisma.meetingSummary.deleteMany({ where: { meetingId: { in: ids } } }),
    prisma.transcriptRating.deleteMany({ where: { meetingId: { in: ids } } }),
    prisma.botSession.deleteMany({ where: { meetingId: { in: ids }, userId: uid } }),
    prisma.speech.deleteMany({ where: { userId: uid, otid: { in: ids } } }),
  ]);
  speeches.forEach((s) => removeUpload(s.imageUrl));
  return ids.length;
}

/** Sai de um grupo; o dono passa o cargo a outro membro, e o grupo vazio é apagado. */
async function leaveGroupTx(tx: Prisma.TransactionClient, groupId: string, uid: string): Promise<void> {
  const me = await tx.groupMember.findUnique({ where: { groupId_userId: { groupId, userId: uid } } });
  if (!me) return;
  await tx.groupMember.delete({ where: { groupId_userId: { groupId, userId: uid } } });
  const rest = await tx.groupMember.findMany({ where: { groupId } });
  if (rest.length === 0) {
    await tx.group.delete({ where: { id: groupId } });
  } else if (me.role === "owner" && !rest.some((m) => m.role === "owner")) {
    await tx.groupMember.update({
      where: { groupId_userId: { groupId, userId: rest[0].userId } },
      data: { role: "owner" },
    });
  }
}

function srtTime(sec: number): string {
  const ms = Math.max(Math.round(sec * 1000), 0);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3_600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
}

function sendDownload(res: Response, title: string, ext: string, mime: string, body: string): void {
  const base = title.replace(/[^\w\- ]+/g, "").trim().slice(0, 80) || "transcricao";
  res.setHeader("Content-Type", mime);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Disposition", `attachment; filename="${base.replace(/ /g, "_")}.${ext}"; filename*=UTF-8''${encodeURIComponent(base)}.${ext}`);
  res.send(body);
}

const toTxt = (segs: { speakerLabel: string; text: string }[]) => segs.map((s) => `${s.speakerLabel}: ${s.text}\n`).join("");
const toSrt = (segs: { text: string; startTime: number; endTime: number }[]) =>
  segs.map((s, i) => `${i + 1}\n${srtTime(s.startTime)} --> ${srtTime(s.endTime)}\n${s.text}\n\n`).join("");

// Upload de imagens (multer). Só JPEG/PNG/WebP, até 5 MB, nome aleatório no disco.
const uploader = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => cb(null, crypto.randomUUID() + (IMAGE_EXT[file.mimetype] ?? "")),
  }),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1 },
  fileFilter: (_req, file, cb) =>
    IMAGE_EXT[file.mimetype] ? cb(null, true) : cb(new HttpError(400, "Envie uma imagem JPEG, PNG ou WebP")),
});

function hasImageMagic(file: string): boolean {
  const fd = fs.openSync(file, "r");
  try {
    const b = Buffer.alloc(12);
    fs.readSync(fd, b, 0, 12, 0);
    return (
      (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ||
      b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ||
      (b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP")
    );
  } finally {
    fs.closeSync(fd);
  }
}

/** Middleware: recebe uma imagem e a deixa em req.file; erros do multer viram HttpError em PT-BR. */
const imageUpload: express.RequestHandler = (req, res, next) => {
  uploader.single("image")(req, res, (err: unknown) => {
    if (err) {
      if (err instanceof multer.MulterError) {
        return next(
          new HttpError(err.code === "LIMIT_FILE_SIZE" ? 413 : 400, err.code === "LIMIT_FILE_SIZE" ? "Imagem maior que 5 MB" : "Upload inválido")
        );
      }
      return next(err);
    }
    if (!req.file) return next(new HttpError(400, "Imagem é obrigatória (campo 'image')"));
    if (!hasImageMagic(req.file.path)) {
      fs.unlink(req.file.path, () => {});
      return next(new HttpError(400, "O arquivo enviado não é uma imagem válida"));
    }
    next();
  });
};

// Logout revoga o jti no banco (persistente); o middleware de /api/v1 consulta a tabela.
function bearer(req: Request): string | null {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
  return m ? m[1] : null;
}
const revokeToken = (token: string) => persistRevocation(JWT_SECRET!, token);

const UPLOAD_PUBLIC_OPTS = { index: false, dotfiles: "deny", setHeaders: (r: Response) => r.setHeader("X-Content-Type-Options", "nosniff") } as const;
app.use("/uploads", express.static(UPLOAD_DIR, UPLOAD_PUBLIC_OPTS));

// ---------------------------------------------------------------------------
// API estendida: rotas públicas (sem JWT)
// ---------------------------------------------------------------------------

const publicApi = express.Router();
app.use("/api/v1", publicApi);

publicApi.post(
  "/check_email",
  limits.authIp,
  asyncRoute(async (req, res) => {
    const email = reqString(req.body?.email, "E-mail", 254).toLowerCase();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, "E-mail inválido");
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    res.json({ exists: !!user });
  })
);

publicApi.post(
  "/reset_password",
  limits.authIp,
  asyncRoute(async (req, res) => {
    const email = reqString(req.body?.email, "E-mail", 254).toLowerCase();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, "E-mail inválido");
    // TODO: enviar e-mail com link de redefinição. Por ora só registra a solicitação.
    console.log(`[AUTH] Redefinição de senha solicitada para ${JSON.stringify(email)}`);
    // Resposta idêntica exista ou não a conta (evita enumeração de usuários).
    res.json({ message: "Se o e-mail estiver cadastrado, enviaremos um link de redefinição" });
  })
);

// GET /api/v1/shared_speech?token=X — acesso público via token de compartilhamento
publicApi.get(
  "/shared_speech",
  limits.publicShare,
  asyncRoute(async (req, res) => {
    const token = param(req, "token");
    if (typeof token !== "string" || !SHARE_TOKEN_RE.test(token)) throw new HttpError(404, "Link de compartilhamento inválido");
    const share = await prisma.sharedSpeech.findUnique({ where: { shareToken: token }, include: { speech: true } });
    if (!share || share.speech.status === "trashed") throw new HttpError(404, "Link de compartilhamento inválido");
    const [segments, summary] = await Promise.all([
      finalSegments(share.speech.otid),
      prisma.meetingSummary.findUnique({ where: { meetingId: share.speech.otid } }),
    ]);
    res.json({
      otid: share.speech.otid,
      title: share.speech.title,
      language: share.speech.language,
      duration: share.speech.duration,
      created_at: share.speech.createdAt,
      share_type: share.shareType,
      transcript: transcriptJson(segments),
      summary: summary && {
        summary: summary.summary,
        key_points: summary.keyPoints,
        action_items: summary.actionItems,
        decisions: summary.decisions,
      },
    });
  })
);

// ---------------------------------------------------------------------------
// Rotas autenticadas (JWT)
// ---------------------------------------------------------------------------

const api = express.Router();
api.use(requireAuth);
// Estrito: o token precisa ter jti, não estar revogado e pertencer a um usuário que ainda existe.
api.use((req, _res, next) => {
  const auth = (req as JWTRequest).auth;
  const unauthorized = () => new HttpError(401, "Token ausente ou inválido");
  if (!auth?.sub || !auth.jti) return next(unauthorized());
  Promise.all([isRevoked(auth.jti), prisma.user.findUnique({ where: { id: auth.sub }, select: { id: true } })])
    .then(([revoked, user]) => next(revoked || !user ? unauthorized() : undefined))
    .catch(next);
});
api.use(limits.user);
app.use("/api/v1", api);

/** Usuário atual, lido do banco (precisa refletir minutesUsed/plan após reconcile). */
async function currentUser(req: JWTRequest) {
  const user = await prisma.user.findUnique({ where: { id: userId(req) } });
  if (!user) throw new HttpError(401, "Usuário não encontrado");
  return user;
}

/** Tempo máximo esperando o resumo após o fim da reunião antes de dar a gravação por concluída. */
const PROCESSING_GRACE_MS = 10 * 60_000;

/**
 * Converte sessões de bot finalizadas em gravações e contabiliza os minutos (uma única vez).
 * recording -> processing (sessão encerrada) -> ended (resumo pronto, ou prazo esgotado).
 * Gravações por upload não têm pipeline posterior e vão direto a "ended".
 */
async function reconcileSpeeches(uid: string): Promise<void> {
  const open = await prisma.speech.findMany({
    where: { userId: uid, status: { in: ["recording", "processing"] } },
  });
  for (const speech of open) {
    const session = await prisma.botSession.findUnique({ where: { meetingId: speech.otid } });
    if (!session) continue;
    if (session.status === "error") {
      await prisma.speech.updateMany({ where: { id: speech.id, status: { in: ["recording", "processing"] } }, data: { status: "error" } });
      continue;
    }
    if (session.status !== "ended") continue;

    if (speech.status === "recording") {
      const seconds =
        session.joinedAt && session.endedAt
          ? Math.max(Math.round((session.endedAt.getTime() - session.joinedAt.getTime()) / 1000), 0)
          : 0;
      // O filtro por status garante que os minutos sejam somados uma única vez.
      await prisma.$transaction(async (tx) => {
        const changed = await tx.speech.updateMany({
          where: { id: speech.id, status: "recording" },
          data: { status: "processing", duration: seconds },
        });
        if (changed.count === 1 && seconds > 0) {
          await tx.user.update({ where: { id: uid }, data: { minutesUsed: { increment: Math.ceil(seconds / 60) } } });
        }
      });
    }

    const isUpload = session.confUrl.startsWith("upload://");
    const stale = !!session.endedAt && Date.now() - session.endedAt.getTime() > PROCESSING_GRACE_MS;
    const hasSummary = isUpload || stale ? true : !!(await prisma.meetingSummary.findUnique({ where: { meetingId: speech.otid }, select: { id: true } }));
    if (hasSummary) {
      await prisma.speech.updateMany({ where: { id: speech.id, status: "processing" }, data: { status: "ended" } });
    }
  }
}

// POST /api/v1/manage_virtual_assistant { conf_url, action, meeting_len, calendar_meeting_id }
api.post(
  "/manage_virtual_assistant",
  limits.botStart,
  asyncRoute(async (req, res) => {
    const { conf_url, action, meeting_len, calendar_meeting_id, otid } = req.body ?? {};
    const uid = userId(req);

    if (action === "start") {
      if (typeof conf_url !== "string" || !MEET_URL_RE.test(conf_url)) {
        throw new HttpError(400, "conf_url deve ser um link do Google Meet");
      }
      const len = meeting_len === undefined ? 60 : Number(meeting_len);
      if (!Number.isInteger(len) || len < 1 || len > 100) {
        throw new HttpError(400, "meeting_len deve ser um inteiro entre 1 e 100 (minutos)");
      }
      if (calendar_meeting_id !== undefined && typeof calendar_meeting_id !== "string") {
        throw new HttpError(400, "calendar_meeting_id inválido");
      }

      await reconcileSpeeches(uid);
      const user = await currentUser(req);
      const limit = PLAN_MINUTES[user.plan as Plan] ?? PLAN_MINUTES.free;
      if (user.minutesUsed >= limit) {
        throw new HttpError(402, "Você atingiu o limite de minutos do seu plano");
      }

      const running = await prisma.botSession.findFirst({
        where: { userId: uid, confUrl: conf_url, status: { in: ACTIVE_STATUSES } },
      });
      if (running) {
        res.status(409).json({ error: "O bot já está nesta reunião", meeting_id: running.meetingId });
        return;
      }

      // Aviso LGPD por e-mail: precisa do token Google do usuário e de uma reunião da agenda.
      let accessToken: string | undefined;
      if (calendar_meeting_id) accessToken = (await googleAccessToken(uid).catch(() => null)) ?? undefined;

      const event = calendar_meeting_id
        ? await prisma.calendarEvent.findUnique({
            where: { userId_calendarMeetingId: { userId: uid, calendarMeetingId: calendar_meeting_id } },
          })
        : null;

      const started = await launcher.start({
        conf_url,
        user_id: uid,
        meeting_len: len,
        calendar_meeting_id,
        access_token: accessToken,
        bot_display_name: `${user.name} Notas`,
      });
      await prisma.speech.create({
        data: {
          otid: started.meeting_id,
          userId: uid,
          title: event?.title ?? "Reunião Google Meet",
          language: "pt-BR",
          status: "recording",
          calendarMeetingId: calendar_meeting_id,
        },
      });
      res.status(201).json({ otid: started.meeting_id, meeting_id: started.meeting_id, status: started.status });
      return;
    }

    if (action === "stop") {
      let meetingId: string | undefined = otid ?? req.body?.meeting_id;
      if (!meetingId && typeof conf_url === "string") {
        const s = await prisma.botSession.findFirst({
          where: { userId: uid, confUrl: conf_url, status: { in: ACTIVE_STATUSES } },
          orderBy: { createdAt: "desc" },
        });
        meetingId = s?.meetingId;
      }
      if (typeof meetingId !== "string") throw new HttpError(400, "Informe otid ou conf_url da reunião ativa");
      const session = await prisma.botSession.findUnique({ where: { meetingId } });
      // Mesma resposta para "não existe" e "é de outro usuário".
      if (!session || session.userId !== uid) throw new HttpError(404, "Reunião não encontrada");
      const stopped = await launcher.stop(meetingId);
      res.json({ otid: meetingId, status: stopped.status });
      return;
    }

    if (["extend", "snapshot", "transcribe"].includes(action)) {
      throw new HttpError(501, `A ação '${action}' ainda não é suportada`);
    }
    throw new HttpError(400, "action deve ser 'start' ou 'stop'");
  })
);

// GET /api/v1/speeches?page=1&page_size=20
api.get(
  "/speeches",
  asyncRoute(async (req, res) => {
    const uid = userId(req);
    const { page, pageSize, skip } = pagination(req);
    await reconcileSpeeches(uid);
    const where = { userId: uid, status: { not: "trashed" } };
    const [total, rows] = await Promise.all([
      prisma.speech.count({ where }),
      prisma.speech.findMany({ where, orderBy: { createdAt: "desc" }, skip, take: pageSize }),
    ]);
    res.json({
      speeches: rows.map((s) => ({
        otid: s.otid,
        title: s.title,
        language: s.language,
        duration: s.duration,
        status: s.status,
        calendar_meeting_id: s.calendarMeetingId,
        created_at: s.createdAt,
      })),
      page,
      page_size: pageSize,
      total,
    });
  })
);

// GET /api/v1/speech?otid=X
api.get(
  "/speech",
  asyncRoute(async (req, res) => {
    const otid = req.query.otid;
    if (typeof otid !== "string" || !otid) throw new HttpError(400, "otid é obrigatório");
    const uid = userId(req);
    await reconcileSpeeches(uid);
    const speech = await prisma.speech.findFirst({ where: { otid, userId: uid } });
    if (!speech) throw new HttpError(404, "Gravação não encontrada");

    const [segments, summary] = await Promise.all([
      prisma.transcriptSegment.findMany({
        where: { meetingId: otid, isPartial: false },
        orderBy: { id: "asc" },
      }),
      prisma.meetingSummary.findUnique({ where: { meetingId: otid } }),
    ]);
    res.json({
      otid: speech.otid,
      title: speech.title,
      language: speech.language,
      duration: speech.duration,
      status: speech.status,
      created_at: speech.createdAt,
      transcript: segments.map((s) => ({
        speaker_label: s.speakerLabel,
        text: s.text,
        start_time: s.startTime,
        end_time: s.endTime,
      })),
      summary: summary && {
        summary: summary.summary,
        key_points: summary.keyPoints,
        action_items: summary.actionItems,
        decisions: summary.decisions,
        language: summary.language,
      },
    });
  })
);

/** Access token do Google válido; renova com o refresh token quando está para expirar. */
async function googleAccessToken(uid: string): Promise<string | null> {
  const integ = await prisma.integration.findUnique({
    where: { userId_provider: { userId: uid, provider: "google" } },
  });
  if (!integ) return null;
  const expiring = !integ.expiresAt || integ.expiresAt.getTime() - Date.now() < 60_000;
  if (!expiring) return decrypt(integ.accessToken);
  if (!integ.refreshToken) return null;

  const client = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET);
  client.setCredentials({ refresh_token: decrypt(integ.refreshToken) });
  const { credentials } = await client.refreshAccessToken();
  if (!credentials.access_token) return null;
  await prisma.integration.update({
    where: { id: integ.id },
    data: {
      accessToken: encrypt(credentials.access_token),
      expiresAt: credentials.expiry_date ? new Date(credentials.expiry_date) : null,
    },
  });
  return credentials.access_token;
}

// POST /api/v1/integrations/google { code, redirect_uri? } — conecta a conta Google (Calendar + Gmail)
api.post(
  "/integrations/google",
  asyncRoute(async (req, res) => {
    const { code, redirect_uri } = req.body ?? {};
    if (typeof code !== "string" || !code) throw new HttpError(400, "code é obrigatório");
    const client = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      typeof redirect_uri === "string" ? redirect_uri : "postmessage"
    );
    const { tokens } = await client.getToken(code).catch(() => {
      throw new HttpError(400, "Código de autorização do Google inválido");
    });
    if (!tokens.access_token) throw new HttpError(400, "O Google não retornou access token");
    const uid = userId(req);
    const data = {
      accessToken: encrypt(tokens.access_token),
      expiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
      ...(tokens.refresh_token && { refreshToken: encrypt(tokens.refresh_token) }),
    };
    await prisma.integration.upsert({
      where: { userId_provider: { userId: uid, provider: "google" } },
      create: { userId: uid, provider: "google", ...data },
      update: data,
    });
    res.status(201).json({ provider: "google", connected: true });
  })
);

// GET /api/v1/my_agenda
api.get(
  "/my_agenda",
  asyncRoute(async (req, res) => {
    const uid = userId(req);
    const token = await googleAccessToken(uid).catch(() => null);
    if (!token) throw new HttpError(409, "Conecte sua conta Google para ver a agenda");
    const { events } = await launcher.syncCalendar(uid, token);
    res.json({ events });
  })
);

// POST /api/v1/update_agenda_settings { auto_start_type, auto_share?, lgpd_consent_emails? }
api.post(
  "/update_agenda_settings",
  asyncRoute(async (req, res) => {
    const { auto_start_type, auto_share, lgpd_consent_emails } = req.body ?? {};
    if (auto_start_type !== undefined && !AUTO_START_TYPES.includes(auto_start_type)) {
      throw new HttpError(400, "auto_start_type deve ser 'always', 'off' ou 'scheduled'");
    }
    for (const [name, v] of [["auto_share", auto_share], ["lgpd_consent_emails", lgpd_consent_emails]]) {
      if (v !== undefined && typeof v !== "boolean") throw new HttpError(400, `${name} deve ser booleano`);
    }
    const saved = await launcher.settings({
      user_id: userId(req),
      auto_start_type,
      auto_share,
      lgpd_consent_emails,
    });
    res.json(saved);
  })
);

// GET /api/v1/user
api.get(
  "/user",
  asyncRoute(async (req, res) => {
    res.json(publicUser(await currentUser(req)));
  })
);

// GET /api/v1/user/features
api.get(
  "/user/features",
  asyncRoute(async (req, res) => {
    const user = await currentUser(req);
    const paid = user.plan === "pro" || user.plan === "team";
    res.json({
      plan: user.plan,
      features: {
        transcription_ptbr: true,
        summaries: paid,
        action_items: paid,
        export: paid,
        search: paid,
        calendar_sync: user.plan === "team",
        team_workspace: user.plan === "team",
        minutes_limit: PLAN_MINUTES[user.plan as Plan] ?? PLAN_MINUTES.free,
      },
    });
  })
);

// ---------------------------------------------------------------------------
// API estendida: rotas autenticadas
// ---------------------------------------------------------------------------

// ---- Auth / conta ----

api.post(
  "/logout",
  asyncRoute(async (req, res) => {
    const token = bearer(req);
    if (token) revokeToken(token);
    res.json({ message: "Sessão encerrada" });
  })
);

api.get(
  "/get_jwt_token",
  asyncRoute(async (req, res) => {
    const user = await currentUser(req);
    res.json({ token: signJwt(JWT_SECRET!, user.id, SHORT_TTL_SECONDS), expires_in: SHORT_TTL_SECONDS });
  })
);

api.post(
  "/request_confirmation_email",
  limits.email,
  asyncRoute(async (req, res) => {
    const user = await currentUser(req);
    if (user.emailVerifiedAt) {
      res.json({ message: "E-mail já confirmado" });
      return;
    }
    const token = randomToken();
    await prisma.user.update({ where: { id: user.id }, data: { emailConfirmToken: sha256(token) } });
    // TODO: enviar e-mail. O token só é exibido no log fora de produção.
    console.log(`[AUTH] Confirmação de e-mail solicitada para ${JSON.stringify(user.email)}${isDev() ? ` token=${token}` : ""}`);
    res.json({ message: "E-mail de confirmação enviado" });
  })
);

api.post(
  "/email_confirm",
  limits.sensitive,
  asyncRoute(async (req, res) => {
    const token = reqString(req.body?.token, "token", 200);
    const user = await currentUser(req);
    if (!user.emailConfirmToken || user.emailConfirmToken !== sha256(token)) {
      throw new HttpError(400, "Token de confirmação inválido");
    }
    await prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date(), emailConfirmToken: null } });
    res.json({ confirmed: true });
  })
);

api.put(
  "/edit_user_name",
  asyncRoute(async (req, res) => {
    const name = reqString(req.body?.name, "Nome", 100);
    const user = await prisma.user.update({ where: { id: (await currentUser(req)).id }, data: { name } });
    res.json(publicUser(user));
  })
);

api.post(
  "/upload_profile_image",
  limits.upload,
  imageUpload,
  asyncRoute(async (req, res) => {
    const file = (req as unknown as Request).file!;
    const url = `/uploads/${file.filename}`;
    try {
      const user = await currentUser(req);
      await prisma.user.update({ where: { id: user.id }, data: { profileImageUrl: url } });
      removeUpload(user.profileImageUrl);
    } catch (e) {
      removeUpload(url);
      throw e;
    }
    res.json({ url });
  })
);

api.post(
  "/delete_user_account",
  limits.sensitive,
  asyncRoute(async (req, res) => {
    const user = await currentUser(req);
    // Reautenticação: ação irreversível exige a senha atual, não só um token válido.
    const password = req.body?.password;
    if (typeof password !== "string" || !password || password.length > 1024) {
      throw new HttpError(400, "Informe sua senha para excluir a conta");
    }
    if (!(await bcrypt.compare(password, user.password))) throw new HttpError(403, "Senha incorreta");
    const uid = user.id;
    const speeches = await prisma.speech.findMany({ where: { userId: uid }, select: { otid: true, imageUrl: true } });
    const otids = speeches.map((s) => s.otid);
    const memberships = await prisma.groupMember.findMany({ where: { userId: uid } });
    await prisma.$transaction(async (tx) => {
      for (const m of memberships) await leaveGroupTx(tx, m.groupId, uid);
      await tx.transcriptSegment.deleteMany({ where: { meetingId: { in: otids } } });
      await tx.meetingSummary.deleteMany({ where: { meetingId: { in: otids } } });
      await tx.transcriptRating.deleteMany({ where: { OR: [{ meetingId: { in: otids } }, { userId: uid }] } });
      await tx.botSession.deleteMany({ where: { OR: [{ userId: uid }, { meetingId: { in: otids } }] } });
      await tx.calendarEvent.deleteMany({ where: { userId: uid } });
      await tx.userSettings.deleteMany({ where: { userId: uid } });
      await tx.user.delete({ where: { id: uid } }); // cascata: gravações, integrações, pastas etc.
    });
    speeches.forEach((s) => removeUpload(s.imageUrl));
    removeUpload(user.profileImageUrl);
    const token = bearer(req);
    if (token) revokeToken(token);
    res.json({ deleted: true });
  })
);

api.get(
  "/plans",
  asyncRoute(async (_req, res) => {
    res.json({
      plans: [
        { id: "free", name: "Grátis", minutes: PLAN_MINUTES.free, price: 0, currency: "BRL" },
        { id: "pro", name: "Pro", minutes: PLAN_MINUTES.pro, price: 9.9, currency: "BRL", period: "month" },
        { id: "team", name: "Team", minutes: PLAN_MINUTES.team, price: 9.9, currency: "BRL", period: "month" },
      ],
    });
  })
);

// A compra é verificada no Google Play antes de conceder o plano (ver playBilling.ts).
api.post(
  "/plan_subscribe_android",
  limits.sensitive,
  asyncRoute(async (req, res) => {
    const packageName = reqString(req.body?.package_name, "package_name", 200);
    const productId = reqString(req.body?.product_id, "product_id", 200);
    const purchaseToken = reqString(req.body?.token, "token", 2000);
    const uid = userId(req);
    const plan: Plan = /team/i.test(productId) ? "team" : "pro";

    let orderId: string;
    let endDate: Date | null = null;
    if (allowUnverified() && !playConfigured()) {
      orderId = reqString(req.body?.order_id, "order_id", 200);
      console.warn(`[BILLING] DEV: compra ${orderId} aceita sem verificação (ALLOW_UNVERIFIED_PURCHASES)`);
    } else {
      const v = await verifyPlayPurchase({ packageName, productId, purchaseToken });
      orderId = v.orderId ?? reqString(req.body?.order_id, "order_id", 200);
      endDate = v.expiresAt;
    }

    const used = await prisma.subscription.findFirst({
      where: { userId: { not: uid }, OR: [{ orderId }, { purchaseToken }] },
      select: { id: true },
    });
    if (used) throw new HttpError(409, "Esta compra já está associada a outra conta");

    const data = { plan, status: "active", packageName, productId, purchaseToken, endDate };
    await prisma.$transaction([
      prisma.subscription.upsert({
        where: { orderId },
        create: { userId: uid, orderId, ...data },
        update: data,
      }),
      prisma.user.update({ where: { id: uid }, data: { plan } }),
    ]);
    res.json({ subscribed: true, plan, status: "active" });
  })
);

// ---- Gravações ----

api.post(
  "/set_speech_title",
  asyncRoute(async (req, res) => {
    const title = reqString(req.body?.title, "title", 200);
    const speech = await ownedSpeech(userId(req), req.body?.otid);
    const updated = await prisma.speech.update({ where: { id: speech.id }, data: { title } });
    res.json(speechJson(updated));
  })
);

api.post(
  "/set_speech_read",
  asyncRoute(async (req, res) => {
    const speech = await ownedSpeech(userId(req), req.body?.otid);
    await prisma.speech.update({ where: { id: speech.id }, data: { readAt: new Date() } });
    res.json({ otid: speech.otid, read: true });
  })
);

api.post(
  "/share_speech",
  limits.share,
  asyncRoute(async (req, res) => {
    const shareType = req.body?.share_type;
    if (shareType !== "view" && shareType !== "edit") throw new HttpError(400, "share_type deve ser 'view' ou 'edit'");
    const emails = emailList(req.body?.emails);
    const speech = await ownedSpeech(userId(req), req.body?.otid);
    const share = await prisma.sharedSpeech.create({
      data: { speechId: speech.id, shareToken: randomToken(), shareType, emails },
    });
    console.log(`[SHARE] ${speech.otid} compartilhada (${shareType}) com ${emails.length} e-mail(s)`);
    res.status(201).json({ shared: true, share_token: share.shareToken, share_type: shareType });
  })
);

const setStatus = async (uid: string, otids: string[], from: Prisma.StringFilter | string, to: string) =>
  (await prisma.speech.updateMany({ where: { userId: uid, otid: { in: otids }, status: from }, data: { status: to } })).count;

api.post(
  "/move_to_trash_bin",
  asyncRoute(async (req, res) => {
    const speech = await ownedSpeech(userId(req), req.body?.otid);
    if (speech.status === "recording" || speech.status === "processing") {
      throw new HttpError(409, "Aguarde a gravação terminar antes de enviá-la para a lixeira");
    }
    await prisma.speech.update({ where: { id: speech.id }, data: { status: "trashed" } });
    res.json({ otid: speech.otid, status: "trashed" });
  })
);

api.post(
  "/bulk_to_trash_bin",
  asyncRoute(async (req, res) => {
    const count = await setStatus(userId(req), strList(req.body?.otids, "otids"), { in: ["ended", "error"] }, "trashed");
    res.json({ updated: count });
  })
);

api.post(
  "/bulk_back_from_trash_bin",
  asyncRoute(async (req, res) => {
    const count = await setStatus(userId(req), strList(req.body?.otids, "otids"), "trashed", "ended");
    res.json({ updated: count });
  })
);

api.get(
  "/get_deleted_speeches",
  asyncRoute(async (req, res) => {
    const uid = userId(req);
    const { page, pageSize, skip } = pagination(req);
    const where = { userId: uid, status: "trashed" };
    const [total, rows] = await Promise.all([
      prisma.speech.count({ where }),
      prisma.speech.findMany({ where, orderBy: { createdAt: "desc" }, skip, take: pageSize }),
    ]);
    res.json({ speeches: rows.map(speechJson), page, page_size: pageSize, total });
  })
);

api.post(
  "/clear_trash_bin",
  asyncRoute(async (req, res) => {
    const uid = userId(req);
    const trashed = await prisma.speech.findMany({ where: { userId: uid, status: "trashed" }, select: { otid: true } });
    const deleted = await purgeSpeeches(uid, trashed.map((s) => s.otid));
    res.json({ deleted });
  })
);

api.post(
  "/bulk_delete_speech",
  asyncRoute(async (req, res) => {
    res.json({ deleted: await purgeSpeeches(userId(req), strList(req.body?.otids, "otids")) });
  })
);

api.post(
  "/upload_speech_image",
  limits.upload,
  imageUpload,
  asyncRoute(async (req, res) => {
    const file = (req as unknown as Request).file!;
    const url = `/uploads/${file.filename}`;
    try {
      const speech = await ownedSpeech(userId(req), req.body?.otid);
      await prisma.speech.update({ where: { id: speech.id }, data: { imageUrl: url } });
      removeUpload(speech.imageUrl);
    } catch (e) {
      removeUpload(url);
      throw e;
    }
    res.json({ url });
  })
);

api.post(
  "/delete_speech_image",
  asyncRoute(async (req, res) => {
    const speech = await ownedSpeech(userId(req), req.body?.otid);
    await prisma.speech.update({ where: { id: speech.id }, data: { imageUrl: null } });
    removeUpload(speech.imageUrl);
    res.json({ deleted: true });
  })
);

api.get(
  "/advanced_search",
  asyncRoute(async (req, res) => {
    const uid = userId(req);
    const q = reqString(req.query.q, "q", 200);
    const { page, pageSize, skip } = pagination(req);
    const mine = await prisma.speech.findMany({ where: { userId: uid, status: { not: "trashed" } }, select: { otid: true } });
    const hits = await prisma.transcriptSegment.findMany({
      where: { meetingId: { in: mine.map((s) => s.otid) }, isPartial: false, text: { contains: q, mode: "insensitive" } },
      select: { meetingId: true },
      distinct: ["meetingId"],
    });
    const where: Prisma.SpeechWhereInput = {
      userId: uid,
      status: { not: "trashed" },
      OR: [{ title: { contains: q, mode: "insensitive" } }, { otid: { in: hits.map((h) => h.meetingId) } }],
    };
    const [total, rows] = await Promise.all([
      prisma.speech.count({ where }),
      prisma.speech.findMany({ where, orderBy: { createdAt: "desc" }, skip, take: pageSize }),
    ]);
    res.json({ speeches: rows.map(speechJson), page, page_size: pageSize, total });
  })
);

api.post(
  "/rate_transcript",
  asyncRoute(async (req, res) => {
    const { rating, feedback } = req.body ?? {};
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new HttpError(400, "rating deve ser um inteiro de 1 a 5");
    if (feedback !== undefined && (typeof feedback !== "string" || feedback.length > 2000)) {
      throw new HttpError(400, "feedback deve ser texto de até 2000 caracteres");
    }
    const uid = userId(req);
    const speech = await ownedSpeech(uid, req.body?.otid);
    await prisma.transcriptRating.upsert({
      where: { meetingId_userId: { meetingId: speech.otid, userId: uid } },
      create: { meetingId: speech.otid, userId: uid, rating, feedback },
      update: { rating, feedback },
    });
    res.json({ rated: true });
  })
);

// ---- Edição de transcrição ----

/** Confere a trava de edição (token válido e não expirado). */
async function requireEditLock(uid: string, otid: unknown, token: unknown) {
  const speech = await ownedSpeech(uid, otid);
  const t = reqString(token, "edit_token", 200);
  const fresh = speech.editLockedAt && Date.now() - speech.editLockedAt.getTime() < EDIT_LOCK_MS;
  if (!speech.editToken || !fresh || speech.editToken !== t) {
    throw new HttpError(409, "Sessão de edição inválida ou expirada");
  }
  return speech;
}

api.post(
  "/start_edit_transcripts",
  asyncRoute(async (req, res) => {
    const speech = await ownedSpeech(userId(req), req.body?.otid);
    const token = randomToken();
    // Aquisição atômica: só pega a trava se estiver livre ou expirada.
    const got = await prisma.speech.updateMany({
      where: {
        id: speech.id,
        OR: [{ editToken: null }, { editLockedAt: null }, { editLockedAt: { lt: new Date(Date.now() - EDIT_LOCK_MS) } }],
      },
      data: { editToken: token, editLockedAt: new Date() },
    });
    if (got.count !== 1) throw new HttpError(409, "A transcrição já está sendo editada");
    res.json({ edit_token: token, expires_in: EDIT_LOCK_MS / 1000 });
  })
);

api.post(
  "/edit_transcripts",
  asyncRoute(async (req, res) => {
    const speech = await requireEditLock(userId(req), req.body?.otid, req.body?.edit_token);
    const segments = req.body?.segments;
    if (
      !Array.isArray(segments) ||
      segments.length === 0 ||
      segments.length > 1000 ||
      segments.some((s) => !Number.isInteger(s?.id) || typeof s?.text !== "string" || s.text.length > 10_000)
    ) {
      throw new HttpError(400, "segments deve ser uma lista de { id, text } válida");
    }
    const results = await prisma.$transaction(
      segments.map((s: { id: number; text: string }) =>
        prisma.transcriptSegment.updateMany({ where: { id: s.id, meetingId: speech.otid }, data: { text: s.text } })
      )
    );
    await prisma.speech.update({ where: { id: speech.id }, data: { editLockedAt: new Date() } });
    res.json({ updated: results.reduce((n, r) => n + r.count, 0) });
  })
);

api.post(
  "/finish_edit_transcripts",
  asyncRoute(async (req, res) => {
    const speech = await requireEditLock(userId(req), req.body?.otid, req.body?.edit_token);
    await prisma.speech.update({ where: { id: speech.id }, data: { editToken: null, editLockedAt: null } });
    res.json({ finished: true });
  })
);

api.post(
  "/set_transcript_speaker",
  asyncRoute(async (req, res) => {
    const label = reqString(req.body?.speaker_label, "speaker_label", 100);
    const segmentId = req.body?.segment_id;
    if (!Number.isInteger(segmentId)) throw new HttpError(400, "segment_id deve ser um inteiro");
    const speech = await ownedSpeech(userId(req), req.body?.otid);
    const r = await prisma.transcriptSegment.updateMany({
      where: { id: segmentId, meetingId: speech.otid },
      data: { speakerLabel: label },
    });
    if (r.count !== 1) throw new HttpError(404, "Trecho da transcrição não encontrado");
    res.json({ updated: true });
  })
);

api.post(
  "/redo_speaker_match",
  asyncRoute(async (req, res) => {
    const speech = await ownedSpeech(userId(req), req.body?.otid);
    // TODO: reexecutar a diarização quando o pipeline expuser essa operação.
    res.status(202).json({ otid: speech.otid, status: "accepted" });
  })
);

// ---- Falantes ----

api.get(
  "/speakers",
  asyncRoute(async (req, res) => {
    const rows = await prisma.speaker.findMany({ where: { userId: userId(req) }, orderBy: { createdAt: "asc" } });
    res.json({ speakers: rows.map((s) => ({ id: s.id, name: s.name, created_at: s.createdAt })) });
  })
);

api.post(
  "/create_speaker",
  asyncRoute(async (req, res) => {
    const s = await prisma.speaker.create({ data: { userId: userId(req), name: reqString(req.body?.name, "name", 100) } });
    res.status(201).json({ id: s.id, name: s.name, created_at: s.createdAt });
  })
);

api.post(
  "/rename_speaker",
  asyncRoute(async (req, res) => {
    const name = reqString(req.body?.name, "name", 100);
    const r = await prisma.speaker.updateMany({
      where: { id: reqString(req.body?.speaker_id, "speaker_id", 64), userId: userId(req) },
      data: { name },
    });
    if (r.count !== 1) throw new HttpError(404, "Falante não encontrado");
    res.json({ id: req.body.speaker_id, name });
  })
);

api.get(
  "/sound",
  asyncRoute(async (req, res) => {
    const id = reqString(param(req, "speaker_id"), "speaker_id", 64);
    const s = await prisma.speaker.findFirst({ where: { id, userId: userId(req) } });
    if (!s) throw new HttpError(404, "Falante não encontrado");
    res.json({ speaker_id: s.id, url: "/uploads/placeholder_speaker.mp3" }); // placeholder
  })
);

// ---- Vocabulário personalizado ----

api.get(
  "/get_custom_vocabulary",
  asyncRoute(async (req, res) => {
    const rows = await prisma.customVocabulary.findMany({ where: { userId: userId(req) }, orderBy: { createdAt: "asc" } });
    res.json({ words: rows.map((r) => r.word) });
  })
);

api.post(
  "/add_custom_vocabulary",
  asyncRoute(async (req, res) => {
    const word = reqString(req.body?.word, "word", 100);
    const uid = userId(req);
    await prisma.customVocabulary.upsert({
      where: { userId_word: { userId: uid, word } },
      create: { userId: uid, word },
      update: {},
    });
    res.status(201).json({ word });
  })
);

api.post(
  "/remove_custom_vocabulary",
  asyncRoute(async (req, res) => {
    const word = reqString(req.body?.word, "word", 100);
    const r = await prisma.customVocabulary.deleteMany({ where: { userId: userId(req), word } });
    res.json({ removed: r.count > 0 });
  })
);

// ---- Pastas ----

api.get(
  "/folders",
  asyncRoute(async (req, res) => {
    const rows = await prisma.folder.findMany({
      where: { userId: userId(req) },
      orderBy: { createdAt: "asc" },
      include: { _count: { select: { speeches: { where: { status: { not: "trashed" } } } } } },
    });
    res.json({ folders: rows.map((f) => ({ id: f.id, name: f.name, speech_count: f._count.speeches, created_at: f.createdAt })) });
  })
);

api.post(
  "/create_folder",
  asyncRoute(async (req, res) => {
    const f = await prisma.folder.create({ data: { userId: userId(req), name: reqString(req.body?.name, "name", 100) } });
    res.status(201).json({ id: f.id, name: f.name, created_at: f.createdAt });
  })
);

api.post(
  "/rename_folder",
  asyncRoute(async (req, res) => {
    const folder = await ownedFolder(userId(req), req.body?.folder_id);
    const f = await prisma.folder.update({ where: { id: folder.id }, data: { name: reqString(req.body?.name, "name", 100) } });
    res.json({ id: f.id, name: f.name });
  })
);

api.post(
  "/delete_folder",
  asyncRoute(async (req, res) => {
    const folder = await ownedFolder(userId(req), req.body?.folder_id);
    await prisma.$transaction([
      prisma.speech.updateMany({ where: { folderId: folder.id }, data: { folderId: null } }),
      prisma.folder.delete({ where: { id: folder.id } }),
    ]);
    res.json({ deleted: true });
  })
);

api.get(
  "/list_folder_speeches",
  asyncRoute(async (req, res) => {
    const folder = await ownedFolder(userId(req), param(req, "folder_id"));
    const { page, pageSize, skip } = pagination(req);
    const where = { userId: userId(req), folderId: folder.id, status: { not: "trashed" } };
    const [total, rows] = await Promise.all([
      prisma.speech.count({ where }),
      prisma.speech.findMany({ where, orderBy: { createdAt: "desc" }, skip, take: pageSize }),
    ]);
    res.json({ speeches: rows.map(speechJson), page, page_size: pageSize, total });
  })
);

api.post(
  "/add_folder_speeches",
  asyncRoute(async (req, res) => {
    const uid = userId(req);
    const folder = await ownedFolder(uid, req.body?.folder_id);
    const r = await prisma.speech.updateMany({
      where: { userId: uid, otid: { in: strList(req.body?.otids, "otids") } },
      data: { folderId: folder.id },
    });
    res.json({ updated: r.count });
  })
);

api.post(
  "/remove_folder_speeches",
  asyncRoute(async (req, res) => {
    const uid = userId(req);
    const folder = await ownedFolder(uid, req.body?.folder_id);
    const r = await prisma.speech.updateMany({
      where: { userId: uid, folderId: folder.id, otid: { in: strList(req.body?.otids, "otids") } },
      data: { folderId: null },
    });
    res.json({ updated: r.count });
  })
);

// ---- Grupos ----

api.post(
  "/create_group",
  asyncRoute(async (req, res) => {
    const g = await prisma.group.create({
      data: { name: reqString(req.body?.name, "name", 100), members: { create: { userId: userId(req), role: "owner" } } },
    });
    res.status(201).json({ id: g.id, name: g.name, role: "owner", created_at: g.createdAt });
  })
);

api.post(
  "/rename_group",
  asyncRoute(async (req, res) => {
    const name = reqString(req.body?.name, "name", 100);
    const m = await groupOwnership(userId(req), req.body?.group_id);
    const g = await prisma.group.update({ where: { id: m.groupId }, data: { name } });
    res.json({ id: g.id, name: g.name });
  })
);

api.post(
  "/delete_group",
  asyncRoute(async (req, res) => {
    const m = await groupOwnership(userId(req), req.body?.group_id);
    await prisma.group.delete({ where: { id: m.groupId } });
    res.json({ deleted: true });
  })
);

api.post(
  "/leave_group",
  asyncRoute(async (req, res) => {
    const m = await groupMembership(userId(req), req.body?.group_id);
    await prisma.$transaction((tx) => leaveGroupTx(tx, m.groupId, m.userId));
    res.json({ left: true });
  })
);

api.get(
  "/group",
  asyncRoute(async (req, res) => {
    const uid = userId(req);
    const include = { members: { include: { user: { select: { id: true, name: true, email: true } } } } };
    const fmt = (g: { id: string; name: string; createdAt: Date; members: { role: string; user: { id: string; name: string; email: string } }[] }) => ({
      id: g.id,
      name: g.name,
      created_at: g.createdAt,
      members: g.members.map((m) => ({ user_id: m.user.id, name: m.user.name, email: m.user.email, role: m.role })),
    });
    const groupId = param(req, "group_id");
    if (groupId === undefined || groupId === "") {
      const groups = await prisma.group.findMany({ where: { members: { some: { userId: uid } } }, include, orderBy: { createdAt: "asc" } });
      res.json({ groups: groups.map(fmt) });
      return;
    }
    const m = await groupMembership(uid, groupId);
    const g = await prisma.group.findUniqueOrThrow({ where: { id: m.groupId }, include });
    res.json(fmt(g));
  })
);

api.post(
  "/add_group_members",
  limits.share,
  asyncRoute(async (req, res) => {
    const emails = emailList(req.body?.emails);
    const m = await groupOwnership(userId(req), req.body?.group_id);
    const users = await prisma.user.findMany({ where: { email: { in: emails } }, select: { id: true, email: true } });
    await prisma.groupMember.createMany({
      data: users.map((u) => ({ groupId: m.groupId, userId: u.id, role: "member" })),
      skipDuplicates: true,
    });
    const found = new Set(users.map((u) => u.email));
    res.json({ added: users.map((u) => u.email), not_found: emails.filter((e) => !found.has(e)) });
  })
);

api.post(
  "/delete_group_members",
  asyncRoute(async (req, res) => {
    const ids = strList(req.body?.user_ids, "user_ids");
    const m = await groupOwnership(userId(req), req.body?.group_id);
    if (ids.includes(m.userId)) throw new HttpError(400, "O dono não pode se remover; use leave_group ou delete_group");
    const r = await prisma.groupMember.deleteMany({ where: { groupId: m.groupId, userId: { in: ids } } });
    res.json({ removed: r.count });
  })
);

// ---- Contatos ----

api.get(
  "/contacts",
  asyncRoute(async (req, res) => {
    const shares = await prisma.sharedSpeech.findMany({ where: { speech: { userId: userId(req) } }, select: { emails: true } });
    const emails = [...new Set(shares.flatMap((s) => s.emails))].sort();
    const users = await prisma.user.findMany({ where: { email: { in: emails } }, select: { email: true, name: true } });
    const names = new Map(users.map((u) => [u.email, u.name]));
    res.json({ contacts: emails.map((email) => ({ email, name: names.get(email) ?? null })) });
  })
);

api.post(
  "/send_referral_email",
  limits.email,
  asyncRoute(async (req, res) => {
    const email = reqString(req.body?.email, "E-mail", 254).toLowerCase();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, "E-mail inválido");
    console.log(`[REFERRAL] ${userId(req)} indicou ${JSON.stringify(email)}`);
    res.json({ sent: true });
  })
);

// ---- Notificações / feed ----

api.post(
  "/update_notification_settings",
  asyncRoute(async (req, res) => {
    const data: { emailSummary?: boolean; emailShare?: boolean; pushShare?: boolean } = {};
    for (const [key, field] of [["email_summary", "emailSummary"], ["email_share", "emailShare"], ["push_share", "pushShare"]] as const) {
      const v = req.body?.[key];
      if (v === undefined) continue;
      if (typeof v !== "boolean") throw new HttpError(400, `${key} deve ser booleano`);
      data[field] = v;
    }
    const uid = userId(req);
    const s = await prisma.notificationSettings.upsert({ where: { userId: uid }, create: { userId: uid, ...data }, update: data });
    res.json({ email_summary: s.emailSummary, email_share: s.emailShare, push_share: s.pushShare });
  })
);

api.get(
  "/get_feed_cards",
  asyncRoute(async (req, res) => {
    const uid = userId(req);
    const { page, pageSize, skip } = pagination(req);
    const dismissed = await prisma.dismissedFeedCard.findMany({ where: { userId: uid }, select: { cardId: true } });
    const where = { userId: uid, status: { not: "trashed" }, otid: { notIn: dismissed.map((d) => d.cardId) } };
    const [total, rows] = await Promise.all([
      prisma.speech.count({ where }),
      prisma.speech.findMany({ where, orderBy: { createdAt: "desc" }, skip, take: pageSize }),
    ]);
    res.json({
      cards: rows.map((s) => ({
        card_id: s.otid,
        type: "speech",
        otid: s.otid,
        title: s.title,
        status: s.status,
        duration: s.duration,
        image_url: s.imageUrl,
        created_at: s.createdAt,
      })),
      page,
      page_size: pageSize,
      total,
    });
  })
);

api.post(
  "/dismiss_feed_card",
  asyncRoute(async (req, res) => {
    const uid = userId(req);
    const speech = await ownedSpeech(uid, req.body?.card_id);
    await prisma.dismissedFeedCard.upsert({
      where: { userId_cardId: { userId: uid, cardId: speech.otid } },
      create: { userId: uid, cardId: speech.otid },
      update: {},
    });
    res.json({ dismissed: true });
  })
);

// ---- Exportação / Dropbox ----

api.get("/dropbox_config", (_req, res) => {
  res.json({ connected: false });
});

api.post("/dropbox_access_token_connection", (_req, res) => {
  res.status(501).json({ error: "Integração com o Dropbox ainda não está disponível" });
});

api.post("/dropbox_disconnect", (_req, res) => {
  res.json({ connected: false });
});

api.get("/dropbox_speech_pdf", (_req, res) => {
  res.status(501).json({ error: "Exportação em PDF ainda não está disponível" });
});

async function exportData(req: JWTRequest) {
  const speech = await ownedSpeech(userId(req), param(req as unknown as Request, "otid"));
  return { speech, segments: await finalSegments(speech.otid) };
}

api.get(
  "/dropbox_speech_txt",
  limits.export,
  asyncRoute(async (req, res) => {
    const { speech, segments } = await exportData(req);
    sendDownload(res, speech.title, "txt", "text/plain; charset=utf-8", toTxt(segments));
  })
);

api.get(
  "/dropbox_speech_srt",
  limits.export,
  asyncRoute(async (req, res) => {
    const { speech, segments } = await exportData(req);
    sendDownload(res, speech.title, "srt", "application/x-subrip; charset=utf-8", toSrt(segments));
  })
);

// Conteúdo em texto simples com MIME de .docx (conforme especificado; não é um DOCX real).
api.get(
  "/dropbox_speech_word",
  limits.export,
  asyncRoute(async (req, res) => {
    const { speech, segments } = await exportData(req);
    sendDownload(res, speech.title, "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", toTxt(segments));
  })
);

// ---- Dispositivo / push ----

const PLATFORMS = ["android", "ios"];

api.post(
  "/push_id",
  asyncRoute(async (req, res) => {
    const pushToken = reqString(req.body?.push_token, "push_token", 500);
    const platform = req.body?.platform;
    if (!PLATFORMS.includes(platform)) throw new HttpError(400, "platform deve ser 'android' ou 'ios'");
    const uid = userId(req);
    await prisma.deviceToken.upsert({
      where: { pushToken },
      create: { userId: uid, pushToken, platform },
      update: { userId: uid, platform },
    });
    res.json({ registered: true });
  })
);

api.post(
  "/disable_push_id",
  asyncRoute(async (req, res) => {
    const pushToken = reqString(req.body?.push_token, "push_token", 500);
    const r = await prisma.deviceToken.deleteMany({ where: { userId: userId(req), pushToken } });
    res.json({ removed: r.count > 0 });
  })
);

api.post(
  "/device",
  asyncRoute(async (req, res) => {
    const deviceId = reqString(req.body?.device_id, "device_id", 200);
    const appVersion = reqString(req.body?.app_version, "app_version", 50);
    const platform = req.body?.platform;
    if (!PLATFORMS.includes(platform)) throw new HttpError(400, "platform deve ser 'android' ou 'ios'");
    const uid = userId(req);
    await prisma.device.upsert({
      where: { userId_deviceId: { userId: uid, deviceId } },
      create: { userId: uid, deviceId, platform, appVersion },
      update: { platform, appVersion },
    });
    res.json({ registered: true });
  })
);

api.post(
  "/update_calendar_trigger_words",
  asyncRoute(async (req, res) => {
    const raw = req.body?.words;
    if (!Array.isArray(raw) || raw.length > 50 || raw.some((w) => typeof w !== "string" || !w.trim() || w.length > 100)) {
      throw new HttpError(400, "words deve ser uma lista de até 50 textos de até 100 caracteres");
    }
    const words = [...new Set((raw as string[]).map((w) => w.trim()))];
    const uid = userId(req);
    await prisma.calendarTriggerWords.upsert({ where: { userId: uid }, create: { userId: uid, words }, update: { words } });
    res.json({ words });
  })
);

// ---- Fluxo de upload direto de áudio (sem bot) ----

/** Encerra a sessão de upload e deixa reconcileSpeeches fechar a gravação e contar os minutos. */
async function endUploadSession(uid: string, otid: string, endedAt: Date) {
  const session = await prisma.botSession.findUnique({ where: { meetingId: otid } });
  if (!session || session.userId !== uid || !session.confUrl.startsWith("upload://")) {
    throw new HttpError(404, "Gravação não encontrada");
  }
  if (session.status !== "ended") {
    const end = new Date(Math.min(Math.max(endedAt.getTime(), session.joinedAt?.getTime() ?? 0), Date.now()));
    await prisma.botSession.updateMany({ where: { id: session.id, status: { not: "ended" } }, data: { status: "ended", endedAt: end } });
  }
  await reconcileSpeeches(uid);
  return ownedSpeech(uid, otid);
}

function dateOrNow(v: unknown, label: string): Date {
  if (v === undefined || v === null) return new Date();
  const d = new Date(v as string | number);
  if (Number.isNaN(d.getTime())) throw new HttpError(400, `${label} inválido`);
  return d;
}

api.post(
  "/speech_start",
  asyncRoute(async (req, res) => {
    const { otid, title, language, start_time, calendar_meeting_id } = req.body ?? {};
    if (typeof otid !== "string" || !OTID_RE.test(otid)) throw new HttpError(400, "otid inválido (8 a 64 caracteres: letras, números, - e _)");
    if (title !== undefined && (typeof title !== "string" || title.length > 200)) throw new HttpError(400, "title inválido");
    if (language !== undefined && (typeof language !== "string" || language.length > 10)) throw new HttpError(400, "language inválido");
    if (calendar_meeting_id !== undefined && typeof calendar_meeting_id !== "string") throw new HttpError(400, "calendar_meeting_id inválido");
    const startedAt = dateOrNow(start_time, "start_time");
    const uid = userId(req);

    const user = await currentUser(req);
    if (user.minutesUsed >= (PLAN_MINUTES[user.plan as Plan] ?? PLAN_MINUTES.free)) {
      throw new HttpError(402, "Você atingiu o limite de minutos do seu plano");
    }
    if (await prisma.speech.findUnique({ where: { otid } })) throw new HttpError(409, "Já existe uma gravação com este otid");

    const [speech] = await prisma.$transaction([
      prisma.speech.create({
        data: { otid, userId: uid, title: title?.trim() || "Gravação", language: language ?? "pt-BR", status: "recording", calendarMeetingId: calendar_meeting_id },
      }),
      prisma.botSession.create({
        data: { meetingId: otid, userId: uid, confUrl: `upload://${otid}`, calendarMeetingId: calendar_meeting_id, status: "in_meeting", joinedAt: startedAt },
      }),
    ]);
    res.status(201).json(speechJson(speech));
  })
);

api.post(
  "/speech_finish",
  asyncRoute(async (req, res) => {
    const endedAt = dateOrNow(req.body?.end_time, "end_time");
    const speech = await endUploadSession(userId(req), reqString(req.body?.otid, "otid", 64), endedAt);
    res.json(speechJson(speech));
  })
);

api.post(
  "/finish_speech_upload",
  asyncRoute(async (req, res) => {
    const speech = await endUploadSession(userId(req), reqString(req.body?.otid, "otid", 64), new Date());
    res.json(speechJson(speech));
  })
);

api.post(
  "/unlock_full_transcript",
  asyncRoute(async (req, res) => {
    const user = await currentUser(req);
    const speech = await ownedSpeech(user.id, req.body?.otid);
    if (user.plan === "free") throw new HttpError(402, "Faça upgrade do plano para desbloquear a transcrição completa");
    res.json({ otid: speech.otid, transcript: transcriptJson(await finalSegments(speech.otid)) });
  })
);

// ---------------------------------------------------------------------------
// Erros
// ---------------------------------------------------------------------------

app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Rota não encontrada" });
});

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err?.name === "UnauthorizedError") {
    res.status(401).json({ error: "Token ausente ou inválido" });
  } else if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
  } else if (err instanceof PlayVerificationError) {
    res.status(err.status).json({ error: err.message });
  } else if (err instanceof LauncherError) {
    res.status(err.status >= 400 && err.status < 500 ? err.status : 502).json({ error: err.message });
  } else if (err?.type === "entity.parse.failed") {
    res.status(400).json({ error: "JSON inválido" });
  } else {
    console.error("[API] Erro:", err);
    res.status(500).json({ error: "Erro interno do servidor" });
  }
});

const server = http.createServer(app);
attachWebSocket(server, JWT_SECRET);
server.listen(PORT, () => console.log(`[API] VozNota backend ouvindo na porta ${PORT}`));

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => server.close(() => prisma.$disconnect().finally(() => process.exit(0))));
}
