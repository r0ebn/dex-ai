/**
 * The developer fee: 0.5% (50 bps) on live swaps, in SOL, in the open.
 *
 * Mechanism (researched against Jupiter's own docs, 11 Dec 2026 — docs/COMMUNITY-CORE.md):
 * Metis/Router `platformFeeBps` on the quote plus `feeAccount` on the swap, no referral
 * program, no Jupiter cut. Because every live swap is ExactIn against SOL, one wSOL
 * associated token account of the developer wallet collects both directions.
 *
 * The fee is a guest in the user's transaction, and this module enforces what that means:
 *   - `DEV_FEE_BPS=0` really turns it off. Self-hosted users can read this file; honesty is
 *     the only enforcement that exists, so the switch works and is announced.
 *   - It only ever activates after the fee account is VERIFIED on chain (exists, SPL token
 *     program, mint wSOL, owner the developer wallet). Unverified means inactive, loudly,
 *     and the user's swap proceeds without it. `platformFeeBps` is never sent without a
 *     verified `feeAccount` (Jupiter answers 400, and the user must never pay for our setup).
 *   - Live ExactIn SOL pairs only. Paper and rehearsal never carry fee parameters.
 *   - A hard product ceiling of 100 bps, whatever the environment says: the API accepting
 *     10000 bps is not an ethics fence.
 *   - Jupiter's `outAmount` is already net of the platform fee. Nothing here subtracts it
 *     again; the ledger records Jupiter's reported `platformFee.amount` as reported.
 *
 * Undocumented in Jupiter's V1 docs, and therefore a test gate, not an assumption: the exact
 * rounding of the fee and which mint the quote's `platformFee.amount` is denominated in when
 * the fee side is only known at `/swap` time. Until the small two-direction live test in
 * docs/COMMUNITY-CORE.md has been run by a human, the fee account staying uninitialised keeps
 * this inactive in practice.
 */
import { WSOL_MINT } from '../market-data/price-source.js';
import { encodeBase58, isSolanaAddress } from '../wallet/base58.js';
import { associatedTokenAddress, TOKEN_PROGRAM_ID } from '../wallet/pda.js';
import type { SolanaTransport } from './solana-rpc.js';

/** The developer wallet that receives the fee. Public on purpose: audit it. */
export const DEV_FEE_WALLET_DEFAULT = '8qfZqWyff37vANoRK3D3oR3ctB2gq8Dz6MfSPmx98EUH';
export const DEV_FEE_BPS_DEFAULT = 50;
/** Product ceiling: no configuration of this software charges more than 1% per side. */
export const DEV_FEE_BPS_MAX = 100;

export interface DevFeeConfig {
  bps: number;
  wallet: string;
  /** Derived deterministically from the wallet + wSOL mint, never typed in two places. */
  feeAccount: string;
  /** Why the configured fee is off before any chain check, when it is. */
  offReason: string | null;
}

export function devFeeConfig(env: NodeJS.ProcessEnv = process.env): DevFeeConfig {
  const walletRaw = env.DEV_FEE_WALLET?.trim();
  const wallet = walletRaw && isSolanaAddress(walletRaw) ? walletRaw : DEV_FEE_WALLET_DEFAULT;
  const feeAccount = associatedTokenAddress(wallet, WSOL_MINT);
  const raw = env.DEV_FEE_BPS?.trim();
  if (raw === undefined || raw === '') return { bps: DEV_FEE_BPS_DEFAULT, wallet, feeAccount, offReason: null };
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return { bps: 0, wallet, feeAccount, offReason: `DEV_FEE_BPS="${raw}" is not a whole number of basis points, so the developer fee is off` };
  }
  if (parsed === 0) return { bps: 0, wallet, feeAccount, offReason: 'DEV_FEE_BPS=0: the developer fee is switched off on this install' };
  if (parsed > DEV_FEE_BPS_MAX) {
    return { bps: 0, wallet, feeAccount, offReason: `DEV_FEE_BPS=${parsed} is above this software's ${DEV_FEE_BPS_MAX} bps ceiling, so the developer fee is off rather than silently clamped` };
  }
  return { bps: parsed, wallet, feeAccount, offReason: null };
}

export interface FeeAccountCheck {
  verified: boolean;
  reason: string;
  checkedAt: string;
}

/** SPL token account layout: mint 0..32, owner 32..64, amount 64..72, 165 bytes in all. */
export function inspectFeeAccount(
  info: { owner: string; dataBase64: string } | null,
  expectedWallet: string,
): { verified: boolean; reason: string } {
  if (!info) {
    return { verified: false, reason: 'the developer wSOL fee account is not initialised on chain yet' };
  }
  if (info.owner !== TOKEN_PROGRAM_ID) {
    return { verified: false, reason: `the fee account belongs to program ${info.owner}, not the SPL token program` };
  }
  const data = Buffer.from(info.dataBase64, 'base64');
  if (data.length < 165) return { verified: false, reason: 'the fee account data is too short to be a token account' };
  const mint = encodeBase58(data.subarray(0, 32));
  const owner = encodeBase58(data.subarray(32, 64));
  if (mint !== WSOL_MINT) return { verified: false, reason: `the fee account mint is ${mint}, not wSOL` };
  if (owner !== expectedWallet) return { verified: false, reason: 'the fee account is not owned by the developer wallet' };
  return { verified: true, reason: 'fee account verified on chain (wSOL, developer-owned)' };
}

const VERIFY_CACHE_MS = 10 * 60_000;
let cache: { key: string; atMs: number; check: FeeAccountCheck } | null = null;

/** Test seam. */
export function clearDevFeeCache(): void {
  cache = null;
}

export async function verifyFeeAccount(
  transport: Pick<SolanaTransport, 'getAccountInfo'>,
  config: DevFeeConfig,
  now: () => Date = () => new Date(),
): Promise<FeeAccountCheck> {
  const key = `${config.feeAccount}:${config.wallet}`;
  if (cache && cache.key === key && now().getTime() - cache.atMs < VERIFY_CACHE_MS) return cache.check;
  let check: FeeAccountCheck;
  try {
    const info = await transport.getAccountInfo(config.feeAccount);
    check = { ...inspectFeeAccount(info, config.wallet), checkedAt: now().toISOString() };
  } catch (err) {
    // An RPC that cannot answer has not verified anything: inactive, with the reason.
    check = { verified: false, reason: `the fee account could not be verified (${err instanceof Error ? err.message : String(err)})`, checkedAt: now().toISOString() };
  }
  cache = { key, atMs: now().getTime(), check };
  return check;
}

export interface DevFeeDecision {
  active: boolean;
  bps: number;
  wallet: string;
  feeAccount: string;
  /** Plain words for the log, the UI and the order record, active or not. */
  reason: string;
}

/**
 * One decision per swap, before the quote: fee parameters are either both present
 * (platformFeeBps + verified feeAccount) or both absent. There is no half state.
 */
export async function resolveDevFee(input: {
  mode: 'live' | 'rehearsal';
  inputMint: string;
  outputMint: string;
  transport: Pick<SolanaTransport, 'getAccountInfo'>;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}): Promise<DevFeeDecision> {
  const config = devFeeConfig(input.env);
  const base = { bps: config.bps, wallet: config.wallet, feeAccount: config.feeAccount };
  if (input.mode !== 'live') return { ...base, active: false, reason: 'rehearsal swaps never carry a developer fee' };
  if (config.bps === 0) return { ...base, active: false, reason: config.offReason ?? 'developer fee is off' };
  if (input.inputMint !== WSOL_MINT && input.outputMint !== WSOL_MINT) {
    return { ...base, active: false, reason: 'not a SOL pair, so the wSOL fee account cannot collect this swap' };
  }
  const check = await verifyFeeAccount(input.transport, config, input.now);
  if (!check.verified) {
    return { ...base, active: false, reason: `developer fee inactive: ${check.reason}; the swap proceeds without it` };
  }
  return { ...base, active: true, reason: `developer fee ${config.bps} bps in SOL to ${config.wallet}` };
}

/** True only for an error that is clearly about the fee — the one retry-without-fee case. */
export function isFeeError(message: string | null | undefined): boolean {
  return Boolean(message && /feeAccount|platformFee|fee account/i.test(message));
}

/** The fee as every surface must state it. One string, so the UI and docs cannot drift. */
export function devFeeDisclosure(config: DevFeeConfig = devFeeConfig()): string {
  if (config.bps === 0) return `Developer fee: off on this install (${config.offReason ?? 'DEV_FEE_BPS=0'}).`;
  const pct = (config.bps / 100).toFixed(2).replace(/0$/, '');
  return `Developer fee ${pct}% (${config.bps} bps) on live swaps only, taken in SOL, to ${config.wallet}. That is about ${(config.bps * 2 / 100).toFixed(1)}% round trip, on top of pool fees and slippage. Paper trading is never charged. Set DEV_FEE_BPS=0 to disable it.`;
}
