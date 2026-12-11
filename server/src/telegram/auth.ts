/** Telegram authorization: numeric allow-list only. Anything else is refused. */
export function parseAllowedUserIds(raw: string | undefined): number[] {
  if (!raw) return [];
  const ids = new Set<number>();
  for (const part of raw.split(/[,\s]+/)) {
    if (!part) continue;
    if (!/^\d{1,20}$/.test(part)) continue;
    const id = Number(part);
    if (Number.isSafeInteger(id) && id > 0) ids.add(id);
  }
  return [...ids];
}

export function isAuthorizedUserId(userId: number | undefined, allowed: number[]): boolean {
  return typeof userId === 'number' && Number.isSafeInteger(userId) && allowed.includes(userId);
}

export interface BotConfig {
  token: string;
  allowedUserIds: number[];
}

export type BotConfigCheck =
  | { ok: true; config: BotConfig }
  | { ok: false; reason: 'missing_token' | 'malformed_token' | 'empty_allowlist' };

/**
 * Bot configuration is checked before anything is polled: a token that cannot be a Bot API token, or
 * an empty allow-list, keeps the bot offline entirely. The reason never echoes the token.
 */
export function validateBotConfig(token: string | undefined, rawIds: string | undefined): BotConfigCheck {
  const trimmed = token?.trim();
  if (!trimmed) return { ok: false, reason: 'missing_token' };
  if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(trimmed)) return { ok: false, reason: 'malformed_token' };
  const allowedUserIds = parseAllowedUserIds(rawIds);
  if (allowedUserIds.length === 0) return { ok: false, reason: 'empty_allowlist' };
  return { ok: true, config: { token: trimmed, allowedUserIds } };
}
