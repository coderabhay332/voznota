/**
 * API principal do VozNota. Espelha os endpoints do Otter (manage_virtual_assistant,
 * speeches, my_agenda...) para que o app mobile use o mesmo contrato.
 */

import "dotenv/config";
import http from "node:http";
import bcrypt from "bcryptjs";
import express, { type NextFunction, type Request, type Response } from "express";
import { expressjwt, type Request as JWTRequest } from "express-jwt";
import jwt from "jsonwebtoken";
import { google } from "googleapis";
import { PLAN_MINUTES, prisma, type Plan } from "./db.js";
import { decrypt, encrypt } from "./crypto.js";
import { launcher, LauncherError } from "./launcher.js";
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
app.use(express.json({ limit: "100kb" }));

const asyncRoute =
  (fn: (req: JWTRequest, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req as JWTRequest, res).catch(next);

const requireAuth = expressjwt({ secret: JWT_SECRET, algorithms: ["HS256"] });
const userId = (req: JWTRequest) => String(req.auth?.sub);

function signToken(id: string): string {
  return jwt.sign({}, JWT_SECRET!, { subject: id, expiresIn: "7d", algorithm: "HS256" });
}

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
  asyncRoute(async (req, res) => {
    const { email, password, name } = req.body ?? {};
    if (typeof email !== "string" || !EMAIL_RE.test(email) || email.length > 254) {
      throw new HttpError(400, "E-mail inválido");
    }
    if (typeof password !== "string" || password.length < 8 || password.length > 72) {
      throw new HttpError(400, "A senha deve ter entre 8 e 72 caracteres");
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
  asyncRoute(async (req, res) => {
    const { email, password } = req.body ?? {};
    if (typeof email !== "string" || typeof password !== "string") {
      throw new HttpError(400, "E-mail e senha são obrigatórios");
    }
    const user = await prisma.user.findUnique({ where: { email: email.trim().toLowerCase() } });
    const ok = await bcrypt.compare(password, user?.password ?? DUMMY_HASH);
    if (!user || !ok) throw new HttpError(401, "E-mail ou senha incorretos");
    res.json({ token: signToken(user.id), user: publicUser(user) });
  })
);

// ---------------------------------------------------------------------------
// Rotas autenticadas (JWT)
// ---------------------------------------------------------------------------

const api = express.Router();
api.use(requireAuth);
app.use("/api/v1", api);

/** Usuário atual ou 401 (token válido de usuário removido). */
async function currentUser(req: JWTRequest) {
  const user = await prisma.user.findUnique({ where: { id: userId(req) } });
  if (!user) throw new HttpError(401, "Usuário não encontrado");
  return user;
}

/** Converte sessões de bot finalizadas em gravações concluídas e contabiliza os minutos. */
async function reconcileSpeeches(uid: string): Promise<void> {
  const open = await prisma.speech.findMany({
    where: { userId: uid, status: { in: ["recording", "processing"] } },
  });
  for (const speech of open) {
    const session = await prisma.botSession.findUnique({ where: { meetingId: speech.otid } });
    if (!session) continue;
    if (session.status === "error") {
      await prisma.speech.update({ where: { id: speech.id }, data: { status: "error" } });
    } else if (session.status === "ended") {
      const seconds =
        session.joinedAt && session.endedAt
          ? Math.max(Math.round((session.endedAt.getTime() - session.joinedAt.getTime()) / 1000), 0)
          : 0;
      // updateMany com filtro de status garante que os minutos sejam somados uma única vez.
      await prisma.$transaction(async (tx) => {
        const changed = await tx.speech.updateMany({
          where: { id: speech.id, status: { not: "ended" } },
          data: { status: "ended", duration: seconds },
        });
        if (changed.count === 1 && seconds > 0) {
          await tx.user.update({
            where: { id: uid },
            data: { minutesUsed: { increment: Math.ceil(seconds / 60) } },
          });
        }
      });
    }
  }
}

// POST /api/v1/manage_virtual_assistant { conf_url, action, meeting_len, calendar_meeting_id }
api.post(
  "/manage_virtual_assistant",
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
    const page = Math.max(parseInt(String(req.query.page ?? "1"), 10) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(String(req.query.page_size ?? "20"), 10) || 20, 1), 100);
    await reconcileSpeeches(uid);
    const [total, rows] = await Promise.all([
      prisma.speech.count({ where: { userId: uid } }),
      prisma.speech.findMany({
        where: { userId: uid },
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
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
// Erros
// ---------------------------------------------------------------------------

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err?.name === "UnauthorizedError") {
    res.status(401).json({ error: "Token ausente ou inválido" });
  } else if (err instanceof HttpError) {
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
