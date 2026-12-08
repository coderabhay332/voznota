/**
 * Camada de armazenamento PostgreSQL (Prisma) do bot.
 */

import { PrismaClient, Prisma } from "@prisma/client";
import type { TranscriptSegment } from "./transcribe.js";

export type { TranscriptSegment };

export type BotStatus = "pending" | "joining" | "in_meeting" | "ended" | "error";
export type AutoStartType = "always" | "off" | "scheduled";

export interface BotSession {
  meetingId: string;
  userId?: string | null;
  confUrl: string;
  calendarMeetingId?: string | null;
  status: BotStatus;
  joinedAt?: Date | null;
  endedAt?: Date | null;
  error?: string | null;
  createdAt?: Date;
}

export interface MeetingSummary {
  meetingId: string;
  summary: string;
  keyPoints: string[];
  actionItems: string[];
  decisions: string[];
  language: string;
  createdAt?: Date;
}

export interface CalendarEvent {
  userId: string;
  calendarMeetingId: string;
  title: string;
  confUrl: string;
  startTime: Date;
  endTime: Date;
  autoJoin: boolean;
  attendeeEmails: string[];
  lgpdNoticeSentAt?: Date | null;
}

export interface UserSettings {
  userId: string;
  autoStartType: AutoStartType;
  autoShare: boolean;
  lgpdConsentEmails: boolean;
}

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };
export const prisma = globalForPrisma.prisma ?? new PrismaClient();
if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

export async function saveBotSession(session: BotSession): Promise<void> {
  await prisma.botSession.create({
    data: {
      meetingId: session.meetingId,
      userId: session.userId ?? null,
      confUrl: session.confUrl,
      calendarMeetingId: session.calendarMeetingId ?? null,
      status: session.status,
      joinedAt: session.joinedAt ?? null,
      endedAt: session.endedAt ?? null,
      error: session.error ?? null,
    },
  });
}

export async function updateBotSession(
  meetingId: string,
  updates: Partial<BotSession>
): Promise<void> {
  const { meetingId: _ignored, createdAt: _c, ...data } = updates;
  await prisma.botSession.update({ where: { meetingId }, data });
}

export async function getBotSession(meetingId: string): Promise<BotSession | null> {
  const row = await prisma.botSession.findUnique({ where: { meetingId } });
  return row ? ({ ...row, status: row.status as BotStatus } as BotSession) : null;
}

export async function saveTranscriptSegment(segment: TranscriptSegment): Promise<void> {
  await prisma.transcriptSegment.create({
    data: {
      meetingId: segment.meetingId,
      speakerLabel: segment.speakerLabel,
      text: segment.text,
      startTime: segment.startTime,
      endTime: segment.endTime,
      isPartial: segment.isPartial,
    },
  });
}

export async function getTranscript(meetingId: string): Promise<TranscriptSegment[]> {
  const rows = await prisma.transcriptSegment.findMany({
    where: { meetingId, isPartial: false },
    orderBy: { id: "asc" },
  });
  return rows.map((r) => ({
    meetingId: r.meetingId,
    speakerLabel: r.speakerLabel,
    text: r.text,
    startTime: r.startTime,
    endTime: r.endTime,
    isPartial: r.isPartial,
  }));
}

export async function saveSummary(meetingId: string, summary: MeetingSummary): Promise<void> {
  const data = {
    summary: summary.summary,
    keyPoints: summary.keyPoints as Prisma.InputJsonValue,
    actionItems: summary.actionItems as Prisma.InputJsonValue,
    decisions: summary.decisions as Prisma.InputJsonValue,
    language: summary.language || "pt-BR",
  };
  await prisma.meetingSummary.upsert({
    where: { meetingId },
    create: { meetingId, ...data },
    update: data,
  });
}

export async function getSummary(meetingId: string): Promise<MeetingSummary | null> {
  const row = await prisma.meetingSummary.findUnique({ where: { meetingId } });
  if (!row) return null;
  return {
    meetingId: row.meetingId,
    summary: row.summary,
    keyPoints: asStringArray(row.keyPoints),
    actionItems: asStringArray(row.actionItems),
    decisions: asStringArray(row.decisions),
    language: row.language,
    createdAt: row.createdAt,
  };
}

/**
 * Upsert por (userId, calendarMeetingId). Em atualizações, `autoJoin` é
 * preservado para não sobrescrever a escolha do usuário.
 */
export async function saveCalendarEvent(event: CalendarEvent): Promise<void> {
  // lgpdNoticeSentAt só é gravado por markLgpdNoticeSent.
  const { autoJoin, lgpdNoticeSentAt: _notice, ...rest } = event;
  await prisma.calendarEvent.upsert({
    where: {
      userId_calendarMeetingId: {
        userId: event.userId,
        calendarMeetingId: event.calendarMeetingId,
      },
    },
    create: { ...rest, autoJoin },
    update: rest,
  });
}

/** Reuniões que ainda não terminaram, em ordem cronológica. */
export async function getUpcomingMeetings(userId: string): Promise<CalendarEvent[]> {
  const rows = await prisma.calendarEvent.findMany({
    where: { userId, endTime: { gte: new Date() } },
    orderBy: { startTime: "asc" },
  });
  return rows.map((r) => ({
    userId: r.userId,
    calendarMeetingId: r.calendarMeetingId,
    title: r.title,
    confUrl: r.confUrl,
    startTime: r.startTime,
    endTime: r.endTime,
    autoJoin: r.autoJoin,
    attendeeEmails: r.attendeeEmails,
    lgpdNoticeSentAt: r.lgpdNoticeSentAt,
  }));
}

const DEFAULT_SETTINGS = {
  autoStartType: "off" as AutoStartType,
  autoShare: false,
  lgpdConsentEmails: true,
};

export async function getUserSettings(userId: string): Promise<UserSettings> {
  const row = await prisma.userSettings.findUnique({ where: { userId } });
  if (!row) return { userId, ...DEFAULT_SETTINGS };
  return {
    userId,
    autoStartType: row.autoStartType as AutoStartType,
    autoShare: row.autoShare,
    lgpdConsentEmails: row.lgpdConsentEmails,
  };
}

export async function saveUserSettings(
  userId: string,
  settings: Partial<Omit<UserSettings, "userId">>
): Promise<UserSettings> {
  await prisma.userSettings.upsert({
    where: { userId },
    create: { userId, ...DEFAULT_SETTINGS, ...settings },
    update: settings,
  });
  return getUserSettings(userId);
}

export async function getCalendarEvent(
  userId: string,
  calendarMeetingId: string
): Promise<CalendarEvent | null> {
  const r = await prisma.calendarEvent.findUnique({
    where: { userId_calendarMeetingId: { userId, calendarMeetingId } },
  });
  return r
    ? {
        userId: r.userId,
        calendarMeetingId: r.calendarMeetingId,
        title: r.title,
        confUrl: r.confUrl,
        startTime: r.startTime,
        endTime: r.endTime,
        autoJoin: r.autoJoin,
        attendeeEmails: r.attendeeEmails,
        lgpdNoticeSentAt: r.lgpdNoticeSentAt,
      }
    : null;
}

/** Eventos futuros marcados para entrada automática (de todos os usuários), p/ reagendar após reinício. */
export async function getAutoJoinEvents(): Promise<CalendarEvent[]> {
  const rows = await prisma.calendarEvent.findMany({
    where: { autoJoin: true, endTime: { gte: new Date() } },
    orderBy: { startTime: "asc" },
  });
  return rows.map((r) => ({
    userId: r.userId,
    calendarMeetingId: r.calendarMeetingId,
    title: r.title,
    confUrl: r.confUrl,
    startTime: r.startTime,
    endTime: r.endTime,
    autoJoin: r.autoJoin,
    attendeeEmails: r.attendeeEmails,
    lgpdNoticeSentAt: r.lgpdNoticeSentAt,
  }));
}

export async function markLgpdNoticeSent(userId: string, calendarMeetingId: string): Promise<void> {
  await prisma.calendarEvent.update({
    where: { userId_calendarMeetingId: { userId, calendarMeetingId } },
    data: { lgpdNoticeSentAt: new Date() },
  });
}

/** Já existe bot ativo nesta reunião para o usuário? Evita entrada duplicada. */
export async function hasActiveSession(userId: string, confUrl: string): Promise<boolean> {
  const n = await prisma.botSession.count({
    where: { userId, confUrl, status: { in: ["pending", "joining", "in_meeting"] } },
  });
  return n > 0;
}

/** Objeto agregado (usado por transcribe.ts e runBot.ts). */
export const storage = {
  saveBotSession,
  updateBotSession,
  getBotSession,
  saveTranscriptSegment,
  getTranscript,
  saveSummary,
  getSummary,
  saveCalendarEvent,
  getUpcomingMeetings,
  getCalendarEvent,
  getAutoJoinEvents,
  markLgpdNoticeSent,
  hasActiveSession,
  getUserSettings,
  saveUserSettings,
};
