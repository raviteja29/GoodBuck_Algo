import React, { useCallback, useEffect, useState } from 'react';
import { LiveService } from '../../services/StrategyService';
import { DesktopCard, TelegramCard } from './NotifySetup';
import { TradingSettings } from './LiveTrading';
import '../../styles/alerts.css';
import '../../styles/live.css';
import '../../styles/triggers.css';

// Settings: things you set once and rarely change.

const SettingsPage = ({ onLogout }) => {
  const [trading, setTrading] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(() => LiveService.trading().then((t) => { setTrading(t); setError(null); }).catch((e) => setError(e.message)), []);
  useEffect(() => { load(); }, [load]);

  return (
    <>
      <div className="gb-page-head">
        <div>
          <h1 className="gb-title">Settings</h1>
          <p className="gb-subtitle">Trading, notifications and research. Set once; change when needed.</p>
        </div>
      </div>
      {error && <div className="gb-note gb-note-error" role="alert">{error}</div>}

      <section aria-labelledby="st-trading" className="gb-section">
        <div className="gb-section-head"><h2 id="st-trading" className="gb-h2">Trading</h2><span className="gb-muted">For triggers and strategies</span></div>
        {trading && <TradingSettings state={trading} reload={load} onError={setError} />}
        <p className="gb-muted gb-live-small gb-tr-pad">Paper: spreads fill at the last price, no orders. Real: orders on Kite from this server’s registered IP. Limit buffer and max chase set how the limit price follows the market.</p>
      </section>

      <section aria-labelledby="st-notify" className="gb-section">
        <div className="gb-section-head"><h2 id="st-notify" className="gb-h2">Notifications</h2><span className="gb-muted">Trades, triggers and strategy signals</span></div>
        <DesktopCard />
        <TelegramCard />
      </section>

      <section aria-labelledby="st-research" className="gb-section">
        <div className="gb-section-head"><h2 id="st-research" className="gb-h2">Research</h2></div>
        <div className="gb-card gb-live-pad">
          <p className="gb-muted">Analysis only; nothing here places trades.</p>
          <div className="gb-al-actions">
            <a className="gb-pill" href="#options">Options levels, similar weeks, next-day</a>
            <a className="gb-pill" href="#backtests">All backtests</a>
          </div>
        </div>
      </section>

      {onLogout && (
        <section className="gb-section gb-phone-only" aria-label="Account">
          <button type="button" className="gb-btn gb-btn-secondary" onClick={onLogout}>Log out</button>
        </section>
      )}
    </>
  );
};

export default SettingsPage;
