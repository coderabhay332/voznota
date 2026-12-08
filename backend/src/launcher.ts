/** Cliente HTTP do lançador de bots (bot/src/server.ts). */

const BASE = () => process.env.BOT_LAUNCHER_URL || "http://localhost:3002";

export class LauncherError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE()}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": process.env.BOT_LAUNCHER_API_KEY ?? "",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new LauncherError(res.status, data?.error ?? "Falha ao falar com o lançador de bots");
  return data as T;
}

export const launcher = {
  start: (p: {
    conf_url: string;
    user_id: string;
    meeting_len?: number;
    calendar_meeting_id?: string;
    access_token?: string;
    bot_display_name?: string;
  }) => call<{ meeting_id: string; status: string }>("POST", "/bot/start", p),
  stop: (meeting_id: string) => call<{ status: string }>("POST", "/bot/stop", { meeting_id }),
  settings: (p: Record<string, unknown>) => call<Record<string, unknown>>("POST", "/bot/settings", p),
  syncCalendar: (user_id: string, access_token: string) =>
    call<{ events: unknown[] }>("POST", "/bot/calendar/sync", { user_id, access_token }),
};
