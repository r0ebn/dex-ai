import { z } from 'zod';

/**
 * DexScreener response schemas — kept loose (nullable, optional) because the public API
 * is not contractual. Anything that fails validation is dropped rather than guessed.
 */

const num = z.number().finite().nullish();

export const tokenProfileSchema = z.object({
  url: z.string().optional(),
  chainId: z.string(),
  tokenAddress: z.string(),
  icon: z.string().nullish(),
  description: z.string().nullish(),
  links: z.array(z.object({ label: z.string().nullish(), type: z.string().nullish(), url: z.string() })).max(20).nullish(),
});

export const tokenBoostSchema = z.object({
  url: z.string().optional(),
  chainId: z.string(),
  tokenAddress: z.string(),
  totalAmount: num,
  amount: num,
  icon: z.string().nullish(),
  description: z.string().nullish(),
});

const txnBucket = z.object({ buys: num, sells: num }).nullish();

export const pairSchema = z.object({
  chainId: z.string(),
  dexId: z.string().nullish(),
  url: z.string().nullish(),
  pairAddress: z.string(),
  labels: z.array(z.string()).max(20).nullish(),
  baseToken: z.object({ address: z.string(), name: z.string().nullish(), symbol: z.string().nullish() }),
  quoteToken: z.object({ address: z.string(), name: z.string().nullish(), symbol: z.string().nullish() }),
  priceNative: z.string().nullish(),
  priceUsd: z.string().nullish(),
  txns: z.object({ m5: txnBucket, h1: txnBucket, h6: txnBucket, h24: txnBucket }).nullish(),
  volume: z.object({ h24: num, h6: num, h1: num, m5: num }).nullish(),
  priceChange: z.object({ m5: num, h1: num, h6: num, h24: num }).nullish(),
  liquidity: z.object({ usd: num, base: num, quote: num }).nullish(),
  fdv: num,
  marketCap: num,
  pairCreatedAt: num,
  boosts: z.object({ active: num }).nullish(),
  info: z
    .object({
      imageUrl: z.string().nullish(),
      websites: z.array(z.object({ url: z.string() })).max(20).nullish(),
      socials: z.array(z.object({ type: z.string().nullish(), url: z.string() })).max(20).nullish(),
    })
    .nullish(),
});

export const tokenPairsResponseSchema = z.object({
  schemaVersion: z.string().nullish(),
  pairs: z.array(pairSchema).max(200).nullish(),
});

export const searchResponseSchema = z.object({
  schemaVersion: z.string().nullish(),
  pairs: z.array(pairSchema).max(200).nullish(),
});

export type DexPair = z.infer<typeof pairSchema>;
export type DexTokenProfile = z.infer<typeof tokenProfileSchema>;
export type DexTokenBoost = z.infer<typeof tokenBoostSchema>;
