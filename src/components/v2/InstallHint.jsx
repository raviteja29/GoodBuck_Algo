import React, { useEffect, useState } from 'react';
import { pushSupported, currentSubscription, enablePush } from '../../services/AlertService';

// iPhone: notifications only work in the app added to the Home Screen.
// In Safari → how to install. In the installed app without notifications → one tap to turn them on.

const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isInstalled = () => window.navigator.standalone === true || window.matchMedia?.('(display-mode: standalone)').matches;
const DISMISS = 'gb_install_hint_dismissed';

export default function InstallHint() {
  const [state, setState] = useState(null); // 'install' | 'notify' | null
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      if (isIOS() && !isInstalled()) { if (localStorage.getItem(DISMISS) !== '1') setState('install'); return; }
      if (isInstalled() && pushSupported()) {
        const sub = await currentSubscription().catch(() => null);
        if (alive && (!sub || Notification.permission !== 'granted')) setState('notify');
      }
    })();
    return () => { alive = false; };
  }, []);

  if (!state) return null;
  if (state === 'install') {
    return (
      <div className="gb-note gb-note-info gb-install" role="status">
        <b>Install GoodBuck on your iPhone</b>
        <span>In Safari tap <b>Share</b> <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v13" /><path d="M7 8l5-5 5 5" /><path d="M5 12v8h14v-8" /></svg>, then <b>Add to Home Screen</b>. Open GoodBuck from the Home Screen and log in to Kite once there: iPhone only sends notifications to the installed app.</span>
        <button type="button" className="gb-pill" onClick={() => { localStorage.setItem(DISMISS, '1'); setState(null); }}>Not now</button>
      </div>
    );
  }
  return (
    <div className="gb-note gb-note-info gb-install" role="status">
      <b>Turn on notifications</b>
      <span>Trigger fired, spread placed, stop loss or target hit: get them on this phone, even when the app is closed.</span>
      <button type="button" className="gb-btn gb-btn-primary" disabled={busy} onClick={async () => {
        setBusy(true); setMsg(null);
        try { await enablePush(); setState(null); } catch (e) { setMsg(e.message); } finally { setBusy(false); }
      }}>Turn on</button>
      {msg && <span className="gb-neg">{msg}</span>}
    </div>
  );
}
