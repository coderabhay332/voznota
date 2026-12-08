/**
 * Credencial por reunião para o container do bot (HMAC do meeting_id com a BOT_LAUNCHER_API_KEY).
 * Sem estado: o lançador recalcula e compara. Substitui entregar DATABASE_URL ao container,
 * que roda um navegador dentro de reuniões de terceiros. O token só autoriza esta reunião:
 * enviar áudio em /bot-audio e reportar status em /internal/session/:id/status.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export function sessionToken(apiKey: string, meetingId: string): string {
  return createHmac("sha256", apiKey).update(`bot-session:${meetingId}`).digest("hex");
}

export function verifySessionToken(apiKey: string, meetingId: string, given: unknown): boolean {
  if (typeof given !== "string" || !apiKey) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(sessionToken(apiKey, meetingId));
  return a.length === b.length && timingSafeEqual(a, b);
}
