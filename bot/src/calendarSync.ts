/**
 * Integração com Google Calendar — equivalente ao fluxo my_agenda do Otter.
 */

import { google } from "googleapis";
import { startBotSession } from "./launchBot.js";
import { storage, type CalendarEvent } from "./storage.js";

const MEET_URL_RE = /https:\/\/meet\.google\.com\/[a-z0-9]+(?:-[a-z0-9]+)+/i;
const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;
const JOIN_LEAD_MS = 2 * 60 * 1000; // entra 2 minutos antes
const timers = new Map<string, NodeJS.Timeout>();

function oauthClient(accessToken: string) {
  const auth = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET
  );
  auth.setCredentials({ access_token: accessToken });
  return auth;
}

function extractConfUrl(ev: {
  hangoutLink?: string | null;
  location?: string | null;
  description?: string | null;
}): string | null {
  for (const field of [ev.hangoutLink, ev.location, ev.description]) {
    const m = field?.match(MEET_URL_RE);
    if (m) return m[0];
  }
  return null;
}

/**
 * Lista as reuniões com link do Meet nas próximas 24h.
 * Requer o escopo calendar.readonly.
 */
export async function listUpcomingMeetings(
  accessToken: string,
  userId = ""
): Promise<CalendarEvent[]> {
  const calendar = google.calendar({ version: "v3", auth: oauthClient(accessToken) });
  const now = new Date();
  const res = await calendar.events.list({
    calendarId: "primary",
    timeMin: now.toISOString(),
    timeMax: new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(),
    singleEvents: true,
    orderBy: "startTime",
    maxResults: 50,
  });

  const events: CalendarEvent[] = [];
  for (const ev of res.data.items ?? []) {
    if (!ev.id || ev.status === "cancelled") continue;
    const confUrl = extractConfUrl(ev);
    const start = ev.start?.dateTime;
    const end = ev.end?.dateTime;
    if (!confUrl || !start || !end) continue; // ignora eventos sem Meet e de dia inteiro

    events.push({
      userId,
      calendarMeetingId: ev.id,
      title: ev.summary || "Reunião sem título",
      confUrl,
      startTime: new Date(start),
      endTime: new Date(end),
      autoJoin: false,
      attendeeEmails: (ev.attendees ?? [])
        .filter((a) => !a.self && !a.resource && a.email && EMAIL_RE.test(a.email))
        .map((a) => a.email!),
    });
  }
  return events;
}

/**
 * Agenda a entrada do bot 2 minutos antes de cada reunião com autoJoin=true.
 * Não guarda tokens do Google: o aviso LGPD é enviado na sincronização (syncCalendar),
 * e os timers são recriados do banco quando o lançador reinicia (restoreAutoJoinTimers).
 */
export function scheduleAutoJoin(events: CalendarEvent[]): void {
  const now = Date.now();
  for (const ev of events) {
    if (!ev.autoJoin || ev.endTime.getTime() <= now) continue;
    const key = `${ev.userId}:${ev.calendarMeetingId}:${ev.startTime.getTime()}`;
    if (timers.has(key)) continue;

    const delay = Math.max(ev.startTime.getTime() - JOIN_LEAD_MS - now, 0);
    const timer = setTimeout(async () => {
      timers.delete(key);
      try {
        const settings = await storage.getUserSettings(ev.userId);
        if (settings.autoStartType === "off") return; // desativado depois do agendamento
        if (await storage.hasActiveSession(ev.userId, ev.confUrl)) return; // já iniciada manualmente
        const meetingId = await startBotSession({
          confUrl: ev.confUrl,
          userId: ev.userId,
          calendarMeetingId: ev.calendarMeetingId,
        });
        console.log(`[Calendar] Bot iniciado para "${ev.title}" (${meetingId})`);
      } catch (err) {
        console.error(`[Calendar] Falha ao iniciar bot para "${ev.title}":`, err);
      }
    }, delay);
    timer.unref();
    timers.set(key, timer);
  }
}

/** Recria os timers de entrada automática a partir do banco (timers em memória somem ao reiniciar). */
export async function restoreAutoJoinTimers(): Promise<void> {
  const events = await storage.getAutoJoinEvents();
  const active: CalendarEvent[] = [];
  for (const ev of events) {
    const settings = await storage.getUserSettings(ev.userId);
    if (settings.autoStartType !== "off") active.push(ev);
  }
  scheduleAutoJoin(active);
  console.log(`[Calendar] ${active.length} entrada(s) automática(s) reagendada(s)`);
}

const encodeHeader = (s: string) =>
  `=?UTF-8?B?${Buffer.from(s.replace(/[\r\n]+/g, " "), "utf8").toString("base64")}?=`;

/**
 * Aviso de gravação/transcrição aos participantes (LGPD), enviado pela conta
 * do organizador via Gmail API. Requer o escopo gmail.send.
 */
export async function notifyAttendees(accessToken: string, ev: CalendarEvent): Promise<void> {
  const recipients = ev.attendeeEmails.filter((e) => EMAIL_RE.test(e));
  if (recipients.length === 0) return;

  const title = ev.title.replace(/[\r\n]+/g, " ");
  const body = [
    "Olá,",
    "",
    `A reunião "${title}" será transcrita pelo VozNota, um assistente de IA que entra na chamada como participante "VozNota".`,
    "O áudio é transcrito em português do Brasil e usado para gerar a transcrição e um resumo da reunião,",
    "compartilhados com o organizador.",
    "",
    "Se você não concorda com a gravação, avise o organizador antes do início da reunião.",
    "Seus dados são tratados conforme a LGPD (Lei nº 13.709/2018).",
    "",
    "VozNota",
  ].join("\r\n");

  const mime = [
    `Bcc: ${recipients.join(", ")}`,
    `Subject: ${encodeHeader(`Aviso de transcrição: ${title}`)}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(body, "utf8").toString("base64"),
  ].join("\r\n");

  const gmail = google.gmail({ version: "v1", auth: oauthClient(accessToken) });
  await gmail.users.messages.send({
    userId: "me",
    requestBody: { raw: Buffer.from(mime).toString("base64url") },
  });
}

/** Busca a agenda, grava no banco e agenda as entradas automáticas. */
export async function syncCalendar(userId: string, accessToken: string): Promise<CalendarEvent[]> {
  const fetched = await listUpcomingMeetings(accessToken, userId);
  const settings = await storage.getUserSettings(userId);
  for (const ev of fetched) {
    // Novos eventos herdam "always"; os existentes mantêm a escolha do usuário.
    await storage.saveCalendarEvent({ ...ev, autoJoin: settings.autoStartType === "always" });
  }
  const ids = new Set(fetched.map((f) => f.calendarMeetingId));
  const events = (await storage.getUpcomingMeetings(userId)).filter((e) =>
    ids.has(e.calendarMeetingId)
  );
  if (settings.autoStartType !== "off") {
    scheduleAutoJoin(events);
    // Aviso LGPD antecipado, uma vez por evento, enquanto o token do Google está válido.
    if (settings.lgpdConsentEmails) {
      for (const ev of events) {
        if (!ev.autoJoin || ev.lgpdNoticeSentAt) continue;
        try {
          await notifyAttendees(accessToken, ev);
          await storage.markLgpdNoticeSent(ev.userId, ev.calendarMeetingId);
        } catch (err) {
          console.error(`[Calendar] Falha ao enviar aviso LGPD de "${ev.title}":`, err);
        }
      }
    }
  }
  return events;
}
