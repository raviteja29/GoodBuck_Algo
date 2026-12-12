import React, { useCallback, useEffect, useState } from 'react';
import AlertService, { pushSupported, currentSubscription, enablePush, disablePush } from '../../services/AlertService';
import { Row } from './StrategyBuilder';

// Where alerts and trade messages go: desktop notifications and Telegram.

// ---------- desktop notifications ----------

export function DesktopCard() {
  const supported = pushSupported();
  const [on, setOn] = useState(null);
  const [devices, setDevices] = useState(0);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!supported) return;
    try {
      const sub = await currentSubscription();
      const s = await AlertService.pushStatus(sub?.endpoint);
      setOn(!!sub && s.thisDevice); setDevices(s.devices);
    } catch (e) { setMsg({ error: e.message }); }
  }, [supported]);
  useEffect(() => { load(); }, [load]);

  const run = async (fn, ok) => {
    setBusy(true); setMsg(null);
    try { await fn(); if (ok) setMsg({ ok }); await load(); } catch (e) { setMsg({ error: e.message }); } finally { setBusy(false); }
  };

  return (
    <section className="gb-form-group" aria-labelledby="dn-h">
      <h2 id="dn-h">Desktop notifications</h2>
      <div className="gb-rows">
        <Row
          label={!supported ? 'Not available' : on ? 'On for this device' : 'Off for this device'}
          hint={!supported ? 'This browser can’t show notifications' : `Arrive even when GoodBuck is closed (on a computer, while the browser is open)${devices ? ` · ${devices} device${devices > 1 ? 's' : ''} on` : ''}`}
        >
          {supported && on !== null && (
            <div className="gb-al-actions">
              {on && <button type="button" className="gb-pill" disabled={busy} onClick={() => run(AlertService.testPush, 'Test sent. Look for the pop-up.')}>Send test</button>}
              {on
                ? <button type="button" className="gb-pill" disabled={busy} onClick={() => run(disablePush)}>Turn off</button>
                : <button type="button" className="gb-btn gb-btn-primary" disabled={busy} onClick={() => run(enablePush, 'Turned on. Notifications will arrive on this device.')}>Turn on</button>}
            </div>
          )}
        </Row>
      </div>
      {msg?.error && <div className="gb-note gb-note-error" role="alert">{msg.error}</div>}
      {msg?.ok && <div className="gb-note gb-note-info" role="status">{msg.ok}</div>}
    </section>
  );
}

// ---------- Telegram setup ----------

export function TelegramCard() {
  const [cfg, setCfg] = useState(null);
  const [editing, setEditing] = useState(false);
  const [token, setToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => AlertService.telegram().then((c) => { setCfg(c); setChatId(c.chatId || ''); }).catch((e) => setMsg({ error: e.message })), []);
  useEffect(() => { load(); }, [load]);
  // While setting up, keep looking for the /start message so "Use this chat" appears.
  useEffect(() => {
    if (!cfg || (cfg.configured && !editing)) return undefined;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [cfg, editing, load]);

  const run = async (fn, ok) => {
    setBusy(true); setMsg(null);
    try { const r = await fn(); if (r && r.configured !== undefined) setCfg(r); if (ok) setMsg({ ok }); return r; } catch (e) { setMsg({ error: e.message }); return null; } finally { setBusy(false); }
  };

  if (!cfg) return null;
  const setup = !cfg.configured || editing;

  return (
    <section className="gb-form-group" aria-labelledby="tg-h">
      <h2 id="tg-h">Telegram</h2>
      {!setup && (
        <div className="gb-rows">
          <Row label="Connected" hint={`Bot ${cfg.botTokenHint} · chat ${cfg.chatId}${cfg.fromEnv ? ' · set by server env vars' : ''}`}>
            <div className="gb-al-actions">
              <button type="button" className="gb-pill" disabled={busy} onClick={() => run(AlertService.testTelegram, 'Test message sent. Check Telegram.')}>Send test</button>
              {!cfg.fromEnv && <button type="button" className="gb-pill" onClick={() => setEditing(true)}>Change</button>}
            </div>
          </Row>
        </div>
      )}
      {setup && (
        <>
          <p>1. In Telegram, message <b>@BotFather</b>, send <code>/newbot</code> and copy the token. 2. Paste it here and save. 3. Open your new bot, press Start, then choose “Use this chat”.</p>
          <div className="gb-rows">
            <Row label="Bot token" hint={cfg.botTokenSet ? `Saved (${cfg.botTokenHint}). Leave blank to keep it.` : 'Looks like 123456789:ABC…'} htmlFor="tg-token">
              <input id="tg-token" type="text" autoComplete="off" spellCheck="false" value={token} placeholder={cfg.botTokenSet ? 'Saved' : 'Paste bot token'} onChange={(e) => setToken(e.target.value)} />
            </Row>
            <Row
              label="Chat ID"
              hint={cfg.seenChat ? `Last /start came from ${cfg.seenChat.name || 'a chat'} (${cfg.seenChat.id})` : cfg.botTokenSet ? 'Waiting for you to press Start in your bot…' : 'Save the token first'}
              htmlFor="tg-chat"
            >
              <div className="gb-al-actions">
                <input id="tg-chat" type="text" value={chatId} placeholder="e.g. 123456789" onChange={(e) => setChatId(e.target.value)} />
                {cfg.seenChat && cfg.seenChat.id !== chatId && <button type="button" className="gb-pill" onClick={() => setChatId(cfg.seenChat.id)}>Use this chat</button>}
              </div>
            </Row>
          </div>
          <div className="gb-al-actions">
            <button
              type="button"
              className="gb-btn gb-btn-primary"
              disabled={busy}
              onClick={async () => {
                const r = await run(() => AlertService.saveTelegram({ botToken: token, chatId }), 'Saved.');
                if (r) { setToken(''); if (r.configured) setEditing(false); }
              }}
            >Save</button>
            {cfg.configured && <button type="button" className="gb-btn gb-btn-secondary" onClick={() => setEditing(false)}>Cancel</button>}
          </div>
        </>
      )}
      {msg?.error && <div className="gb-note gb-note-error" role="alert">{msg.error}</div>}
      {msg?.ok && <div className="gb-note gb-note-info" role="status">{msg.ok}</div>}
    </section>
  );
}
