import { useCallback, useEffect, useState } from 'react';
import { api, type WalletOverview } from '../lib/api';
import { hasil, uang } from '../lib/sahabat';
import { HunterCore } from '../components/HunterCore';
import { CoinLogo } from '../components/CoinLogo';
import { MesinBelumTerhubung } from '../components/SahabatLayout';

/**
 * Wallet — real money lives here, so this page is calm and exact.
 *
 * Live money is SOL; dollars are how it is shown, at Jupiter's SOL price with its age stated.
 * The developer fee is printed in full, the live gates are shown as they are (this page can
 * authorise, it cannot bypass), and paper trading is never mixed into these numbers.
 */

const sol = (v: number | null | undefined, dp = 4) =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v.toFixed(dp)} SOL`;

function Address({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="sb-addr">
      <code title={value}>{value}</code>
      <button
        type="button"
        className="sb-btn sb-btn--ghost"
        aria-label={`Copy ${label}`}
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
          });
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </span>
  );
}

export function Wallet() {
  const [data, setData] = useState<WalletOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [privateKey, setPrivateKey] = useState('');
  const [ownerPass, setOwnerPass] = useState('');
  const [walletPass, setWalletPass] = useState('');
  const [walletPass2, setWalletPass2] = useState('');
  const [replaceAddress, setReplaceAddress] = useState('');
  const [unlockPass, setUnlockPass] = useState('');
  const [phrase, setPhrase] = useState('');

  const load = useCallback(async () => {
    try {
      setData(await api.walletOverview());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 30_000);
    return () => clearInterval(timer);
  }, [load]);

  const act = async (run: () => Promise<string>) => {
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      setNotice(await run());
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <div className="sb-page">{error ? <p className="sb-notice sb-notice--error">{error}</p> : <MesinBelumTerhubung />}</div>;

  const { wallet, signer, balance, solPrice, devFee, gates, live } = data;
  const needPassphrase = !data.passphraseConfigured;
  const passphraseReady = !needPassphrase || (walletPass.length >= data.passphraseMinLength && walletPass === walletPass2);

  const passphraseFields = needPassphrase ? (
    <div className="sb-grid">
      <label className="sb-field">
        Wallet passphrase
        <input className="sb-input" type="password" autoComplete="new-password" value={walletPass} onChange={(e) => setWalletPass(e.target.value)} />
        <small>At least {data.passphraseMinLength} characters. It encrypts the key on this machine and is never stored — lose it and the wallet cannot be unlocked.</small>
      </label>
      <label className="sb-field">
        The same passphrase again
        <input className="sb-input" type="password" autoComplete="new-password" value={walletPass2} onChange={(e) => setWalletPass2(e.target.value)} />
        <small>{walletPass && walletPass !== walletPass2 ? 'These do not match yet.' : 'Typed twice so a typo cannot lock your money away.'}</small>
      </label>
    </div>
  ) : (
    <p className="sb-muted">The wallet passphrase comes from this server's environment (WALLET_PASSPHRASE), so there is nothing to type here.</p>
  );

  const importForm = (
    <div className="sb-wallet-form">
      <p className="sb-notice">
        <b>Use a dedicated trading wallet, never your main wallet.</b> This machine will hold the key
        (encrypted) and sign swaps with it. Fund it only with what you are willing to trade, and keep
        your savings somewhere this software has never seen.
      </p>
      <label className="sb-field">
        Private key
        <textarea
          className="sb-input sb-key-input"
          rows={3}
          autoComplete="off"
          spellCheck={false}
          placeholder="Phantom / Solflare private key (base58), a JSON byte array [12, 34, …], or a 32-byte seed"
          value={privateKey}
          onChange={(e) => setPrivateKey(e.target.value)}
        />
        <small>Not a recovery phrase — wallets derive different accounts from phrases, so DEX AI refuses them. The key is encrypted in the same request, never logged and never shown back.</small>
      </label>
      <label className="sb-field">
        Your owner passphrase
        <input className="sb-input" type="password" autoComplete="current-password" value={ownerPass} onChange={(e) => setOwnerPass(e.target.value)} />
        <small>Importing a key asks the same proof as exporting one.</small>
      </label>
      {passphraseFields}
      {wallet ? (
        <label className="sb-field">
          Type the current wallet address to replace it
          <input className="sb-input sb-key-input" autoComplete="off" spellCheck={false} value={replaceAddress} onChange={(e) => setReplaceAddress(e.target.value)} />
          <small>
            Replacing retires {wallet.address} (the encrypted keystore is kept, not deleted), locks the
            signer and revokes live authorization. Move any SOL out of the old wallet first.
          </small>
        </label>
      ) : null}
      <div className="sb-actions">
        <button
          type="button"
          className="sb-btn sb-btn--primary"
          disabled={busy || !privateKey.trim() || !ownerPass || !passphraseReady || (wallet !== null && replaceAddress.trim() !== wallet.address)}
          onClick={() =>
            void act(async () => {
              const result = await api.importWallet({
                privateKey: privateKey.trim(),
                passphrase: ownerPass,
                ...(needPassphrase ? { walletPassphrase: walletPass } : {}),
                ...(wallet ? { replaceAddress: replaceAddress.trim() } : {}),
              });
              setPrivateKey('');
              setOwnerPass('');
              setWalletPass('');
              setWalletPass2('');
              setReplaceAddress('');
              setShowImport(false);
              return `${result.note} Address: ${result.wallet.address}`;
            })
          }
        >
          {wallet ? 'Replace with this wallet' : 'Import this wallet'}
        </button>
        <button type="button" className="sb-btn sb-btn--ghost" onClick={() => { setShowImport(false); setPrivateKey(''); }}>
          Not now
        </button>
      </div>
    </div>
  );

  return (
    <div className="sb-page">
      <section>
        <p className="sb-greet">Real money, kept separate</p>
        <h1 className="sb-sentence">
          {wallet
            ? live.positions.length
              ? 'Your live wallet, in SOL and in dollars.'
              : 'Your live wallet is here. Nothing live is open.'
            : 'No live wallet yet — paper trading needs none.'}
        </h1>
        <p className="sb-sub">
          Live swaps spend and receive native SOL. Dollars are the display language, valued at Jupiter's
          SOL price{solPrice ? <> — <b>{uang(solPrice.priceUsd)}</b> per SOL, {solPrice.stale ? <b>{solPrice.ageSeconds} seconds old, stale</b> : `${solPrice.ageSeconds} seconds old`}</> : ' — which Jupiter cannot supply right now, so dollar values wait rather than guess'}.
        </p>
      </section>

      {error ? <p className="sb-notice sb-notice--error" role="alert">{error}</p> : null}
      {notice ? <p className="sb-notice" role="status">{notice}</p> : null}

      {!wallet ? (
        <section className="sb-card" aria-label="Set up a trading wallet">
          <div className="sb-wallet-hero">
            <HunterCore mood="resting" />
            <div>
              <h2 className="sb-h">Two honest ways in</h2>
              <p className="sb-sub">
                Let this machine create a fresh trading wallet (the safer default), or import a dedicated
                trading wallet you already have. Either way the key lives only here, encrypted, and live
                trading stays locked behind its gates below.
              </p>
            </div>
          </div>
          {showImport ? importForm : (
            <div className="sb-wallet-form">
              {passphraseFields}
              <div className="sb-actions">
                <button
                  type="button"
                  className="sb-btn sb-btn--primary"
                  disabled={busy || !passphraseReady}
                  onClick={() =>
                    void act(async () => {
                      const result = await api.createWallet('Trading wallet', needPassphrase ? walletPass : undefined);
                      setWalletPass('');
                      setWalletPass2('');
                      return `A fresh trading wallet lives here now: ${result.wallet.address}. Send it only the SOL you mean to trade.`;
                    })
                  }
                >
                  Create a fresh wallet
                </button>
                <button type="button" className="sb-btn" onClick={() => setShowImport(true)}>
                  Import a private key instead
                </button>
              </div>
            </div>
          )}
        </section>
      ) : (
        <section className="sb-card" aria-label="Your live wallet">
          <p className="sb-label">Trading wallet · {wallet.label}</p>
          <Address value={wallet.address} label="wallet address" />
          <div className="sb-equity" style={{ marginTop: 14 }}>
            <div className="sb-equity-num">{balance ? sol(balance.sol) : '—'}</div>
            <div className="sb-equity-side">
              <span>{balance?.usd !== null && balance?.usd !== undefined ? <>worth <b>{uang(balance.usd)}</b> right now</> : 'dollar value waits for a Jupiter SOL price'}</span>
              <span>
                Live equity <b>{uang(live.equityUsd)}</b>
                {live.equitySol !== null ? <> · {sol(live.equitySol)}</> : null}
                {live.positions.length ? <> · {live.positions.length} open position{live.positions.length === 1 ? '' : 's'} worth {uang(live.positionsUsd)}</> : ' · no live positions open'}
              </span>
              <span>Realised live result <b>{hasil(live.realizedPnlUsd)}</b> · gas reserve {sol(data.gasReserveSol, 3)} always stays behind</span>
            </div>
          </div>
          {data.balanceError ? <p className="sb-notice sb-notice--error" style={{ marginTop: 14 }}>{data.balanceError}</p> : null}
          <p className="sb-muted" style={{ marginTop: 14 }}>
            Deposit by sending SOL to the address above — there is no other deposit path, and nobody from
            DEX AI will ever ask you to send SOL anywhere else. A buy ticket in dollars becomes SOL at the
            Jupiter price of that moment; the reserve above is never spent, so a position can always pay
            for its own exit.
          </p>
          <div className="sb-facts">
            <span>Signer <b>{signer.unlocked ? 'unlocked' : 'locked'}</b></span>
            <span>Control <b>{wallet.verifiedAt ? 'verified by signed challenge' : 'not verified yet'}</b></span>
            <span>Custody <b>encrypted keystore on this machine</b></span>
          </div>
          <div className="sb-wallet-form" style={{ marginTop: 18 }}>
            {!signer.unlocked && needPassphrase ? (
              <label className="sb-field" style={{ maxWidth: 360 }}>
                Wallet passphrase
                <input className="sb-input" type="password" autoComplete="current-password" value={unlockPass} onChange={(e) => setUnlockPass(e.target.value)} />
              </label>
            ) : null}
            <div className="sb-actions">
              {signer.unlocked ? (
                <button type="button" className="sb-btn" disabled={busy} onClick={() => void act(async () => { await api.lockWallet(); return 'Signer locked. Nothing can be signed until you unlock it again.'; })}>
                  Lock the signer
                </button>
              ) : (
                <button
                  type="button"
                  className="sb-btn sb-btn--primary"
                  disabled={busy || (needPassphrase && !unlockPass)}
                  onClick={() => void act(async () => { await api.unlockWallet(needPassphrase ? unlockPass : undefined); setUnlockPass(''); return 'Signer unlocked on this machine.'; })}
                >
                  Unlock the signer
                </button>
              )}
              {!wallet.verifiedAt ? (
                <button
                  type="button"
                  className="sb-btn"
                  disabled={busy || !signer.unlocked}
                  title={signer.unlocked ? undefined : 'Unlock the signer first'}
                  onClick={() => void act(async () => { await api.walletChallenge(); await api.verifyWallet(); return 'Control verified: this machine signed a challenge only this wallet could sign.'; })}
                >
                  Verify control
                </button>
              ) : null}
              <button type="button" className="sb-btn sb-btn--ghost" onClick={() => setShowImport((v) => !v)}>
                {showImport ? 'Keep this wallet' : 'Replace with an imported key…'}
              </button>
            </div>
            {showImport ? importForm : null}
          </div>
        </section>
      )}

      {live.positions.length ? (
        <section className="sb-card" aria-label="Open live positions">
          <h2 className="sb-h">Open live positions</h2>
          <div className="sb-rows">
            {live.positions.map((p) => (
              <div className="sb-row sb-row--coin" key={p.id}>
                <CoinLogo symbol={p.symbol} mint={p.mint} imageUrl={null} />
                <span className="sb-grow">
                  <b>{p.symbol ?? `${p.mint.slice(0, 6)}…`}</b>{' '}
                  <span className="sb-muted">
                    bought with {sol(p.entrySol)} · cost {uang(p.costBasisUsd)} · price from {p.priceSource ?? 'nobody right now'}
                  </span>
                </span>
                <span className="sb-num">
                  {uang(p.valueUsd)}
                  <span className="sb-muted"> · {sol(p.valueSol)} · {hasil(p.unrealizedPnlUsd)}</span>
                </span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <div className="sb-duo">
        <section className="sb-card" aria-label="Developer fee">
          <p className="sb-label">Developer fee</p>
          <h2 className="sb-h" style={{ marginTop: 6 }}>{devFee.bps === 0 ? 'Off on this install' : `${devFee.percent}% of live swaps, in SOL`}</h2>
          <p className="sb-story">{devFee.disclosure}</p>
          <p className="sb-muted" style={{ marginTop: 10 }}>{devFee.reason}</p>
          <div className="sb-facts">
            <span>Recipient</span>
          </div>
          <Address value={devFee.wallet} label="developer fee wallet" />
          <p className="sb-muted" style={{ marginTop: 10 }}>
            It rides inside the Jupiter swap itself — the quote you are shown is already net of it, nothing
            is taken afterwards, and if the fee account is ever unavailable your swap proceeds without the
            fee rather than failing. Paper trading is never charged.
          </p>
        </section>

        <section className="sb-card" aria-label="Live gates">
          <p className="sb-label">The live gates</p>
          <h2 className="sb-h" style={{ marginTop: 6 }}>{gates.allMet ? 'Every gate is open' : 'Live trading is locked'}</h2>
          <div className="sb-rows">
            {gates.gates.map((gate) => (
              <div className="sb-row" key={gate.key}>
                <span className={`sb-dot ${gate.met ? 'sb-dot--live' : 'sb-dot--rest'}`} aria-hidden="true" />
                <span className="sb-grow">
                  <b>{gate.label}</b>
                  <span className="sb-muted"> — {gate.detail}{gate.met ? '' : ` · ${gate.action}`}</span>
                </span>
                <span className="sb-num">{gate.met ? 'open' : 'waiting'}</span>
              </div>
            ))}
          </div>
          {wallet?.verifiedAt && !gates.gates.find((g) => g.key === 'owner')?.met ? (
            <div className="sb-wallet-form" style={{ marginTop: 16 }}>
              <label className="sb-field">
                Authorise live trading for this exact wallet
                <input className="sb-input" autoComplete="off" placeholder={gates.phrase} value={phrase} onChange={(e) => setPhrase(e.target.value)} />
                <small>Type the phrase exactly. It opens one gate of four — the paper period and the security suite still have to be real.</small>
              </label>
              <div className="sb-actions">
                <button
                  type="button"
                  className="sb-btn"
                  disabled={busy || phrase.trim().toUpperCase() !== gates.phrase}
                  onClick={() => void act(async () => { await api.authorizeLive(phrase); setPhrase(''); return 'Live trading authorised for this wallet. The other gates still decide.'; })}
                >
                  Authorise
                </button>
              </div>
            </div>
          ) : null}
          {gates.gates.find((g) => g.key === 'owner')?.met ? (
            <div className="sb-actions" style={{ marginTop: 16 }}>
              <button type="button" className="sb-btn sb-btn--danger" disabled={busy} onClick={() => void act(async () => { await api.revokeLive(); return 'Live authorization revoked. The gate is closed again.'; })}>
                Revoke live authorization
              </button>
            </div>
          ) : null}
        </section>
      </div>

      <section className="sb-card sb-card--soft" aria-label="Risk, plainly">
        <h2 className="sb-h">The risk, plainly</h2>
        <p className="sb-story">
          Memecoins can go to zero in minutes, liquidity can vanish before a sell lands, and no score,
          guard or gate in this software changes that. Live trading can lose everything in this wallet —
          including to bugs, bad prices and a market that simply turns. Trade only SOL you can afford to
          lose entirely, keep the paper record honest first, and remember the round trip itself costs
          money: pool fees, slippage, network fees{devFee.bps ? ` and the ${devFee.percent}% developer fee per side` : ''}.
          This is software you run yourself, not financial advice and not a promise.
        </p>
      </section>
    </div>
  );
}
