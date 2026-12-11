/**
 * Live money is SOL; dollars are the display language (owner decision, 11 Dec 2026).
 *
 * Pure planning math, no network: a dollar ticket becomes lamports at Jupiter's SOL price,
 * the gas reserve is checked before any quote is asked for, and every refusal names the
 * numbers. Paper trading does not come through here at all — it stays in dollars, untouched.
 */
import type { SolPrice } from '../market-data/price-source.js';

export { WSOL_MINT } from '../market-data/price-source.js';
export const LAMPORTS_PER_SOL = 1_000_000_000n;
/** Solana's base fee for one signature. Priority fees ride on top, explicitly. */
export const BASE_FEE_LAMPORTS = 5_000n;
/** Rent for one token account (165 bytes), the most a swap can quietly add to the bill. */
export const TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280n;
/** Used when min_sol_reserve is zero/unset (older installs carry 0): a buy must always leave gas. */
export const DEFAULT_GAS_RESERVE_SOL = 0.05;
export function gasReserveSol(setting: number): number {
  return Number.isFinite(setting) && setting > 0 ? setting : DEFAULT_GAS_RESERVE_SOL;
}

export class SolPlanError extends Error {
  constructor(
    message: string,
    readonly code: 'NO_SOL_PRICE' | 'STALE_SOL_PRICE' | 'INSUFFICIENT_SOL' | 'INSUFFICIENT_GAS' | 'BAD_AMOUNT',
  ) {
    super(message);
    this.name = 'SolPlanError';
  }
}

/** A live ticket is only ever sized on a fresh Jupiter SOL reading. */
export function requireFreshSolPrice(price: SolPrice | null): SolPrice {
  if (!price || !(price.priceUsd > 0)) {
    throw new SolPlanError('Jupiter cannot price SOL right now, so no live ticket can be sized. Nothing was sent.', 'NO_SOL_PRICE');
  }
  if (price.stale) {
    throw new SolPlanError(
      `The last Jupiter SOL price is ${price.ageSeconds}s old — too stale to size real money on. Nothing was sent.`,
      'STALE_SOL_PRICE',
    );
  }
  return price;
}

/** Dollars → lamports, rounded DOWN: a ticket never spends a lamport more than it said. */
export function usdToLamports(amountUsd: number, solPriceUsd: number): bigint {
  if (!Number.isFinite(amountUsd) || amountUsd <= 0 || !Number.isFinite(solPriceUsd) || solPriceUsd <= 0) {
    throw new SolPlanError('Amount and SOL price must both be positive.', 'BAD_AMOUNT');
  }
  return BigInt(Math.floor((amountUsd / solPriceUsd) * 1e9));
}

export function lamportsToUsd(lamports: bigint, solPriceUsd: number): number {
  return (Number(lamports) / 1e9) * solPriceUsd;
}

export function lamportsToSol(lamports: bigint | number): number {
  return Number(lamports) / 1e9;
}

/** The configured priority-fee budget (a dollar setting) in lamports at the same SOL price. */
export function priorityLamportsFor(priorityFeeUsd: number, solPriceUsd: number): bigint {
  if (!Number.isFinite(priorityFeeUsd) || priorityFeeUsd <= 0) return 0n;
  return BigInt(Math.floor((priorityFeeUsd / solPriceUsd) * 1e9));
}

export interface BuyPlan {
  /** ExactIn lamports handed to Jupiter (the developer fee, when active, is inside this). */
  spendLamports: bigint;
  reserveLamports: bigint;
  priorityLamports: bigint;
  /** What must still be in the wallet after the worst honest bill: spend + fees + one rent. */
  worstCaseLamports: bigint;
  solPriceUsd: number;
}

/**
 * Plan a live buy. The gas reserve (`min_sol_reserve`, the owner's setting) is untouchable:
 * the spend, the base fee, the priority fee and one token-account rent must all fit in the
 * balance ABOVE it, so a filled buy can never leave the wallet unable to pay for its own exit.
 */
export function planLiveBuy(input: {
  amountUsd: number;
  solPrice: SolPrice | null;
  balanceLamports: bigint;
  minSolReserve: number;
  priorityFeeUsd: number;
}): BuyPlan {
  const price = requireFreshSolPrice(input.solPrice);
  const spend = usdToLamports(input.amountUsd, price.priceUsd);
  if (spend <= 0n) throw new SolPlanError('That ticket is smaller than one lamport at this SOL price.', 'BAD_AMOUNT');
  const reserve = BigInt(Math.floor(gasReserveSol(input.minSolReserve) * 1e9));
  const priority = priorityLamportsFor(input.priorityFeeUsd, price.priceUsd);
  const worstCase = spend + BASE_FEE_LAMPORTS + priority + TOKEN_ACCOUNT_RENT_LAMPORTS;
  if (input.balanceLamports - worstCase < reserve) {
    throw new SolPlanError(
      `Not enough SOL: the wallet holds ${lamportsToSol(input.balanceLamports).toFixed(4)} SOL, this $${input.amountUsd.toFixed(2)} ticket needs ${lamportsToSol(spend).toFixed(4)} SOL plus fees and rent, and ${lamportsToSol(reserve).toFixed(4)} SOL must stay behind as the gas reserve. Nothing was sent.`,
      'INSUFFICIENT_SOL',
    );
  }
  return { spendLamports: spend, reserveLamports: reserve, priorityLamports: priority, worstCaseLamports: worstCase, solPriceUsd: price.priceUsd };
}

/**
 * Plan a live sell's gas. A sell must never be trapped by the reserve rule that protects buys:
 * it only needs the base fee plus the priority fee actually in the wallet.
 */
export function planLiveSellGas(input: {
  solPrice: SolPrice | null;
  balanceLamports: bigint;
  priorityFeeUsd: number;
}): { priorityLamports: bigint; solPriceUsd: number } {
  const price = requireFreshSolPrice(input.solPrice);
  const priority = priorityLamportsFor(input.priorityFeeUsd, price.priceUsd);
  if (input.balanceLamports < BASE_FEE_LAMPORTS + priority) {
    throw new SolPlanError(
      `Not enough SOL for gas: the wallet holds ${lamportsToSol(input.balanceLamports).toFixed(6)} SOL and a sell needs the base fee plus ${lamportsToSol(priority).toFixed(6)} SOL of priority fee. Top up a little SOL; the position itself is untouched.`,
      'INSUFFICIENT_GAS',
    );
  }
  return { priorityLamports: priority, solPriceUsd: price.priceUsd };
}
