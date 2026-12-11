/**
 * Shared environment settings and safe one-level Vault reference resolution.
 */
export const SOLANA_RPC_URL_KEY = 'SOLANA_RPC_URL';
export const LEGACY_SOLANA_RPC_URL_KEY = 'SOALAN_RPC_URL';

export type EnvSource = 'primary' | 'legacy' | 'unset';

export interface SolanaRpcSetting {
  url: string | null;
  source: EnvSource;
  via?: string;
}

const VAULT_REFERENCE = /^\{\{\s*vault\.([A-Za-z0-9_]+)\s*\}\}$/;

export interface ResolvedEnvValue {
  value: string | null;
  via?: string;
}

export function resolveEnvValue(
  key: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedEnvValue {
  const configured = env[key]?.trim();
  if (!configured) return { value: null };

  const match = VAULT_REFERENCE.exec(configured);
  if (!match) {
    if (configured.includes('{{vault.')) return { value: null };
    return { value: configured };
  }

  const via = match[1] as string;
  const target = env[via]?.trim();
  if (!target || target.includes('{{vault.')) return { value: null, via };
  return { value: target, via };
}

export function resolveSolanaRpcUrl(
  env: NodeJS.ProcessEnv = process.env,
): SolanaRpcSetting {
  const primary = resolveEnvValue(SOLANA_RPC_URL_KEY, env);
  if (primary.value) {
    return primary.via
      ? { url: primary.value, source: 'primary', via: primary.via }
      : { url: primary.value, source: 'primary' };
  }

  const legacy = resolveEnvValue(LEGACY_SOLANA_RPC_URL_KEY, env);
  if (legacy.value) {
    return legacy.via
      ? { url: legacy.value, source: 'legacy', via: legacy.via }
      : { url: legacy.value, source: 'legacy' };
  }

  return { url: null, source: 'unset' };
}

/** The public endpoint everyone shares: present in a setting, still not "your own RPC". */
export const PUBLIC_SOLANA_RPC_HOST = 'api.mainnet-beta.solana.com';

/**
 * True only when the owner installed their own Solana RPC — SOLANA_RPC_URL
 * (or its legacy spelling, through the same resolver) set to a real URL that
 * is not the public mainnet-beta endpoint. A boolean and nothing more: the
 * URL itself usually carries an API key, so it never reaches a payload, a
 * log line, or this function's caller.
 */
export function ownSolanaRpcConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const { url } = resolveSolanaRpcUrl(env);
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname !== PUBLIC_SOLANA_RPC_HOST;
  } catch {
    return false;
  }
}

export function resolveHeliusRpcUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveEnvValue('HELIUS_RPC_URL', env).value;
}

export function resolveHeliusApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveEnvValue('HELIUS_API_KEY', env).value;
}

/**
 * Owner sign-in is OFF by default (11 Dec 2026): clone, run, the dashboard is
 * simply open on loopback. It stays available for anyone who exposes the
 * server beyond their own machine — set OWNER_AUTH_ENABLED=true (and an owner
 * passphrase) and the full gate, sessions and CSRF tokens come back exactly
 * as before. Only an explicit true/1/yes turns it on; a stored passphrase
 * from an older install never re-locks a dashboard by surprise.
 */
export function ownerAuthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes|on)$/i.test((env.OWNER_AUTH_ENABLED ?? '').trim());
}

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost' || host.startsWith('127.');
}
