import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authedApp, makeDb, OWNER_PASSPHRASE, quietLogger } from './helpers.js';
import { fakeSwapClient, fakeTransport, testPriceSource, TEST_SOL_PRICE } from './live-helpers.js';
import { createPriceSource, WSOL_MINT } from '../src/market-data/price-source.js';
import { scoreToken } from '../src/scanner/scoring.js';
import type { NormalizedPair } from '../src/market-data/normalize.js';
import { parseSecretKey } from '../src/wallet/import.js';
import { addressFromSeed, derivePublicKey, generateSeed } from '../src/wallet/keys.js';
import { decodeBase58, encodeBase58 } from '../src/wallet/base58.js';
import { associatedTokenAddress, isOnCurve, TOKEN_PROGRAM_ID } from '../src/wallet/pda.js';
import { isSolWrapTransfer, createSigner } from '../src/wallet/signer.js';
import { lamportsToUsd, planLiveBuy, planLiveSellGas, priorityLamportsFor, usdToLamports, BASE_FEE_LAMPORTS, TOKEN_ACCOUNT_RENT_LAMPORTS, gasReserveSol } from '../src/execution/sol.js';
import { verifySolSwap } from '../src/execution/live.js';
import { clearDevFeeCache, devFeeConfig, devFeeDisclosure, inspectFeeAccount, isFeeError, resolveDevFee, DEV_FEE_WALLET_DEFAULT } from '../src/execution/dev-fee.js';
import { createJupiterSwapClient } from '../src/execution/jupiter-swap.js';
import type { DexScreenerClient } from '../src/market-data/dexscreener.js';

const MINT='DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const OTHER='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const fresh={...TEST_SOL_PRICE};
function jup(rows:any[]|Error){return {prices:async()=>{if(rows instanceof Error)throw rows;return rows}} as never}

describe('Jupiter primary prices',()=>{
 it('Jupiter wins, omission falls back labelled, nobody means absent',async()=>{
  const at=new Date().toISOString(); const src=createPriceSource({jupiter:jup([{mint:MINT,priceUsd:2,at}])});
  const out=await src.prices([MINT,OTHER,WSOL_MINT],new Map([[MINT,{priceUsd:1,at}],[OTHER,{priceUsd:3,at}]]));
  expect(out.get(MINT)).toMatchObject({priceUsd:2,source:'jupiter'}); expect(out.get(OTHER)).toMatchObject({priceUsd:3,source:'dexscreener'}); expect(out.has(WSOL_MINT)).toBe(false);
 });
 it('Jupiter failure falls back and SOL age is honest',async()=>{
  const at='2026-12-11T00:00:00.000Z'; let fail=false;
  const src=createPriceSource({now:()=>new Date('2026-12-11T00:03:00.000Z'),jupiter:{prices:async()=>{if(fail)throw new Error('down');return [{mint:WSOL_MINT,priceUsd:200,at}]}} as never});
  expect(await src.solPriceUsd()).toMatchObject({priceUsd:200,ageSeconds:180,stale:true,source:'jupiter'}); fail=true;
  const out=await src.prices([MINT],new Map([[MINT,{priceUsd:1,at}]])); expect(out.get(MINT)?.source).toBe('dexscreener');
 });
 it('Birdeye was not a score component: smart-money loss is exactly 0.10',()=>{
  const pair={pairAddress:'p',tokenMint:MINT,symbol:'T',name:'T',dexId:'raydium',quoteMint:WSOL_MINT,quoteSymbol:'SOL',priceUsd:.01,liquidityUsd:250000,fdvUsd:1200000,marketCapUsd:1000000,volM5:12000,volH1:180000,volH6:600000,volH24:900000,chgM5:2,chgH1:6,chgH24:14,buysH1:80,sellsH1:40,pairAgeMinutes:2000,liquidityChangeH1:null,socials:[],websites:[],imageUrl:null} as unknown as NormalizedPair;
  const sec={mintAuthority:null,freezeAuthority:null,top10HolderPct:20,top1HolderPct:8,verified:true};
  expect(scoreToken({pair,security:sec,smartMoney:{score:70,wallets:3,detail:'x'}}).coverage).toBeCloseTo(1);
  const no=scoreToken({pair,security:sec,smartMoney:null}); expect(no.coverage).toBeCloseTo(.9); expect(no.capped).toBe(false);
  const thin=scoreToken({pair,security:{...sec,top10HolderPct:null},smartMoney:null}); expect(thin.coverage).toBeCloseTo(.75); expect(thin.capped).toBe(true); expect(thin.total).toBeLessThanOrEqual(72);
 });
});

describe('private key parser',()=>{
 const seed=generateSeed(); const pub=Buffer.from(derivePublicKey(seed)); const full=Buffer.concat([seed,pub]);
 it('accepts base58/JSON 64 and 32-byte seeds',()=>{
  for(const [input,format] of [[encodeBase58(full),'base58-64'],[JSON.stringify([...full]),'json-array-64'],[encodeBase58(seed),'base58-seed-32'],[JSON.stringify([...seed]),'json-array-seed-32']] as const){
   const got=parseSecretKey(input); expect(got.format).toBe(format); expect(got.address).toBe(addressFromSeed(seed)); got.seed.fill(0);
  }
 });
 it('refuses inconsistent, wrong length, phrase and invalid bytes without echoing',()=>{
  const bad=Buffer.from(full); bad[40]^=1;
  expect(()=>parseSecretKey(encodeBase58(bad))).toThrow(/inconsistent/);
  expect(()=>parseSecretKey(encodeBase58(Buffer.alloc(31,7)))).toThrow(/31 bytes/);
  expect(()=>parseSecretKey('one two three four')).toThrow(/recovery phrase/);
  expect(()=>parseSecretKey('[256]')).toThrow(/0-255/);
  expect(()=>parseSecretKey('0OIl')).toThrow(/base58/);
 });
});

describe('SOL planning and delta verification',()=>{
 it('converts down, includes fees/rent/reserve at exact boundary',()=>{
  expect(usdToLamports(10,3)).toBe(3333333333n); expect(lamportsToUsd(50000000n,200)).toBe(10); expect(priorityLamportsFor(.02,200)).toBe(100000n);
  const worst=50000000n+BASE_FEE_LAMPORTS+100000n+TOKEN_ACCOUNT_RENT_LAMPORTS;
  const plan=planLiveBuy({amountUsd:10,solPrice:fresh,balanceLamports:worst+50000000n,minSolReserve:.05,priorityFeeUsd:.02});
  expect(plan.spendLamports).toBe(50000000n); expect(plan.worstCaseLamports).toBe(worst);
  expect(()=>planLiveBuy({amountUsd:10,solPrice:fresh,balanceLamports:worst+49999999n,minSolReserve:.05,priorityFeeUsd:.02})).toThrow(/gas reserve/);
  expect(()=>planLiveBuy({amountUsd:10,solPrice:{...fresh,stale:true,ageSeconds:999},balanceLamports:10n**12n,minSolReserve:.05,priorityFeeUsd:.02})).toThrow(/stale/);
  expect(()=>planLiveBuy({amountUsd:10,solPrice:null,balanceLamports:10n**12n,minSolReserve:.05,priorityFeeUsd:.02})).toThrow(/cannot price SOL/);
  expect(gasReserveSol(0)).toBe(.05); expect(gasReserveSol(.01)).toBe(.01);
 });
 it('sell can use reserve but needs actual gas',()=>{
  expect(planLiveSellGas({solPrice:fresh,balanceLamports:105000n,priorityFeeUsd:.02}).priorityLamports).toBe(100000n);
  expect(()=>planLiveSellGas({solPrice:fresh,balanceLamports:104999n,priorityFeeUsd:.02})).toThrow(/gas/);
 });
 const tx=(preTok:string,postTok:string,post:number,keys=['wallet'])=>({signature:'s',slot:1,blockTime:1,err:null,feeLamports:5000,preTokenBalances:[{accountIndex:1,mint:MINT,owner:'wallet',amount:preTok,decimals:9}],postTokenBalances:[{accountIndex:1,mint:MINT,owner:'wallet',amount:postTok,decimals:9}],preBalances:[1000000000],postBalances:[post],accountKeys:keys});
 it('verifies buy bounds including refund, threshold and drain alarm',()=>{
  const base={side:'buy' as const,wallet:'wallet',tokenMint:MINT,quoteInRaw:'50000000',otherAmountThreshold:'900'};
  expect(verifySolSwap({...base,tx:tx('0','1000',949995000)})).toMatchObject({ok:true,tokenRaw:1000n,solLamports:50000000n});
  expect(verifySolSwap({...base,tx:tx('0','1000',980000000)}).ok).toBe(true); // pre-existing wSOL refund
  expect(verifySolSwap({...base,tx:tx('0','899',949995000)}).ok).toBe(false);
  expect(verifySolSwap({...base,tx:tx('0','1000',900000000)}).error).toMatch(/more than/);
  expect(verifySolSwap({...base,tx:tx('0','1000',949995000,['other'])}).ok).toBe(false);
 });
 it('verifies exact sell, proceeds, threshold and rent refund',()=>{
  const base={side:'sell' as const,wallet:'wallet',tokenMint:MINT,quoteInRaw:'1000',otherAmountThreshold:'40000000'};
  expect(verifySolSwap({...base,tx:tx('1000','0',1041995000)})).toMatchObject({ok:true,solLamports:42000000n});
  expect(verifySolSwap({...base,tx:tx('1001','0',1041995000)}).ok).toBe(false);
  expect(verifySolSwap({...base,tx:tx('1000','0',999995000)}).ok).toBe(false);
  expect(verifySolSwap({...base,tx:tx('1000','0',1030000000)}).error).toMatch(/threshold/);
 });
});

function ataInfo(wallet=DEV_FEE_WALLET_DEFAULT,mint=WSOL_MINT,program=TOKEN_PROGRAM_ID,len=165){
 const d=Buffer.alloc(len); if(len>=64){Buffer.from(decodeBase58(mint)).copy(d,0);Buffer.from(decodeBase58(wallet)).copy(d,32)} return {owner:program,lamports:2039280,dataBase64:d.toString('base64')};
}
describe('developer fee fail-safe',()=>{
 beforeEach(()=>clearDevFeeCache());
 it('defaults 50 bps, derived ATA, off switch and ceiling are real',()=>{
  expect(devFeeConfig({})).toMatchObject({bps:50,wallet:DEV_FEE_WALLET_DEFAULT,feeAccount:'DcX73iofaV25NxvqaKwAwVpPC7bDUuNwzycexhzih1Ar'});
  expect(devFeeConfig({DEV_FEE_BPS:'0'}).bps).toBe(0); expect(devFeeConfig({DEV_FEE_BPS:'101'}).bps).toBe(0); expect(devFeeConfig({DEV_FEE_BPS:'x'}).bps).toBe(0);
  expect(devFeeDisclosure(devFeeConfig({}))).toMatch(/0\.5%.*1\.0% round trip.*DEV_FEE_BPS=0/);
 });
 it('inspects ATA strictly',()=>{
  expect(inspectFeeAccount(null,DEV_FEE_WALLET_DEFAULT).verified).toBe(false);
  expect(inspectFeeAccount(ataInfo(DEV_FEE_WALLET_DEFAULT,WSOL_MINT,'11111111111111111111111111111111'),DEV_FEE_WALLET_DEFAULT).verified).toBe(false);
  expect(inspectFeeAccount(ataInfo(DEV_FEE_WALLET_DEFAULT,WSOL_MINT,TOKEN_PROGRAM_ID,64),DEV_FEE_WALLET_DEFAULT).verified).toBe(false);
  expect(inspectFeeAccount(ataInfo(DEV_FEE_WALLET_DEFAULT,MINT),DEV_FEE_WALLET_DEFAULT).verified).toBe(false);
  expect(inspectFeeAccount(ataInfo(MINT),DEV_FEE_WALLET_DEFAULT).verified).toBe(false);
  expect(inspectFeeAccount(ataInfo(),DEV_FEE_WALLET_DEFAULT).verified).toBe(true);
 });
 it('only verified live SOL pairs activate',async()=>{
  const missing={getAccountInfo:async()=>null}; const ok={getAccountInfo:async()=>ataInfo()};
  expect((await resolveDevFee({mode:'rehearsal',inputMint:WSOL_MINT,outputMint:MINT,transport:ok,env:{}})).active).toBe(false);
  expect((await resolveDevFee({mode:'live',inputMint:MINT,outputMint:OTHER,transport:ok,env:{}})).active).toBe(false);
  expect((await resolveDevFee({mode:'live',inputMint:WSOL_MINT,outputMint:MINT,transport:missing,env:{}})).reason).toMatch(/proceeds without/);
  clearDevFeeCache(); expect((await resolveDevFee({mode:'live',inputMint:MINT,outputMint:WSOL_MINT,transport:ok,env:{}})).active).toBe(true);
  expect(isFeeError('feeAccount invalid')).toBe(true); expect(isFeeError('slippage')).toBe(false);
 });
 it('quote/swap plumbing sends both fee params or neither, raw quote verbatim',async()=>{
  const seen:{url:string,body?:any}[]=[];
  const fetchImpl=async(url:any,init:any={})=>{seen.push({url:String(url),body:init.body?JSON.parse(init.body):undefined});
   const body=init.method==='POST'?{swapTransaction:'tx',lastValidBlockHeight:9}:{inputMint:WSOL_MINT,outputMint:MINT,inAmount:'50000000',outAmount:'1000',otherAmountThreshold:'990',platformFee:{amount:'250000',feeBps:50},priceImpactPct:0,slippageBps:100,routePlan:[]};
   return {ok:true,status:200,json:async()=>body,text:async()=>''} as Response};
  const c=createJupiterSwapClient({quoteUrl:'https://x.test/quote',swapUrl:'https://x.test/swap',fetchImpl:fetchImpl as never});
  const q=await c.quote({inputMint:WSOL_MINT,outputMint:MINT,amount:'50000000',slippageBps:100,platformFeeBps:50});
  expect(seen[0].url).toContain('platformFeeBps=50'); expect(q?.quote.platformFee).toEqual({amount:'250000',feeBps:50});
  await c.buildSwap(q!,'wallet',{feeAccount:'fee-ata',prioritizationFeeLamports:1000});
  expect(seen[1].body).toMatchObject({feeAccount:'fee-ata',wrapAndUnwrapSol:true,quoteResponse:q!.raw});
  await c.quote({inputMint:WSOL_MINT,outputMint:MINT,amount:'1',slippageBps:100}); expect(seen[2].url).not.toContain('platformFeeBps');
 });
});

describe('PDA and signer wrap exception',()=>{
 it('derived ATA is off curve and only own wSOL transfer passes',()=>{
  const wallet=addressFromSeed(generateSeed()); const ata=associatedTokenAddress(wallet,WSOL_MINT);
  expect(isOnCurve(decodeBase58(ata))).toBe(false);
  // Known on-chain vector (verified via public RPC 11 Dec 2026): developer wallet USDC ATA.
  expect(associatedTokenAddress(DEV_FEE_WALLET_DEFAULT,OTHER)).toBe('5bLHrYc8MdsvdwJJzE8w83hFGaJDxp4SFaiXbLbJ78sm');
  const data=Buffer.alloc(12); data.writeUInt32LE(2,0); data.writeBigUInt64LE(123n,4);
  expect(isSolWrapTransfer(data,[wallet,ata],wallet)).toBe(true);
  expect(isSolWrapTransfer(data,[wallet,MINT],wallet)).toBe(false);
  expect(isSolWrapTransfer(data,[MINT,ata],wallet)).toBe(false);
  const other=Buffer.from(data); other.writeUInt32LE(0,0); expect(isSolWrapTransfer(other,[wallet,ata],wallet)).toBe(false);
  const zero=Buffer.from(data); zero.writeBigUInt64LE(0n,4); expect(isSolWrapTransfer(zero,[wallet,ata],wallet)).toBe(false);
 });
});

describe('wallet import and overview API',()=>{
 beforeEach(()=>{delete process.env.WALLET_PASSPHRASE;delete process.env.DEV_FEE_BPS;delete process.env.DEV_FEE_WALLET;clearDevFeeCache()});
 afterEach(()=>{delete process.env.WALLET_PASSPHRASE});
 function appFor(db=makeDb()){
  const signer=createSigner({db,passphrase:()=>process.env.WALLET_PASSPHRASE,lookupLoader:async()=>({})});
  const transport=fakeTransport({wallet:'11111111111111111111111111111111',inputMint:WSOL_MINT,outputMint:MINT,inRaw:'1',outRaw:'1'});
  return {db,signer,app:authedApp({db,market:{} as DexScreenerClient,logger:quietLogger,staticDir:'/nonexistent',signer,jupiter:fakeSwapClient(''),transport,prices:testPriceSource()})};
 }
 const key=()=>{const s=generateSeed();return {seed:s,address:addressFromSeed(s),text:encodeBase58(Buffer.concat([s,Buffer.from(derivePublicKey(s))]))}};
 it('refuses wrong owner and missing wallet passphrase',async()=>{
  const {app}=appFor(); const k=key();
  await request(app).post('/api/wallet/import').send({privateKey:k.text,passphrase:'wrong-owner-passphrase',walletPassphrase:'wallet-passphrase-123'}).expect(403);
  await request(app).post('/api/wallet/import').send({privateKey:k.text,passphrase:OWNER_PASSPHRASE}).expect(400);
 });
 it('imports encrypted only, unlocks, never silently overwrites, exact replacement retires old',async()=>{
  const {app,db}=appFor(); const a=key(),b=key();
  const res=await request(app).post('/api/wallet/import').send({privateKey:a.text,passphrase:OWNER_PASSPHRASE,walletPassphrase:'wallet-passphrase-123'}).expect(201);
  expect(res.body.wallet.address).toBe(a.address); expect(JSON.stringify(res.body)).not.toContain(a.text);
  const row=db.prepare('SELECT encrypted_seed FROM wallets WHERE is_active=1').get() as any; expect(row.encrypted_seed).not.toContain(a.text);
  const audit=JSON.stringify(db.prepare('SELECT * FROM system_logs').all()); expect(audit).not.toContain(a.text);
  await request(app).post('/api/wallet/unlock').send({walletPassphrase:'wallet-passphrase-123'}).expect(200);
  await request(app).post('/api/wallet/import').send({privateKey:b.text,passphrase:OWNER_PASSPHRASE,walletPassphrase:'wallet-passphrase-456'}).expect(409);
  const replaced=await request(app).post('/api/wallet/import').send({privateKey:b.text,passphrase:OWNER_PASSPHRASE,walletPassphrase:'wallet-passphrase-456',replaceAddress:a.address}).expect(201);
  expect(replaced.body.replaced).toBe(a.address);
  expect(db.prepare('SELECT COUNT(*) n FROM wallets').get()).toEqual({n:2});
  expect((db.prepare('SELECT address FROM wallets WHERE is_active=1').get() as any).address).toBe(b.address);
  const ov=await request(app).get('/api/wallet/overview').expect(200);
  expect(ov.body.balance).toMatchObject({sol:10,usd:2000}); expect(ov.body.devFee).toMatchObject({bps:50,active:false,wallet:DEV_FEE_WALLET_DEFAULT});
  expect(ov.body.gasReserveSol).toBe(.05); expect(ov.body.live.equityUsd).toBe(2000);
 });
});
