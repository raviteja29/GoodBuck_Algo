import React, { useEffect, useState } from 'react';
import AppShell from '../v2/AppShell';
import StrategiesPage from '../v2/StrategiesPage';
import StrategyBuilder from '../v2/StrategyBuilder';
import BacktestPage from '../v2/BacktestPage';
import OptionsPage from '../v2/OptionsPage';
import TriggersPage from '../v2/TriggersPage';
import LivePage from '../v2/LivePage';
import TradesPage from '../v2/TradesPage';
import SettingsPage from '../v2/SettingsPage';
import '../../styles/v2.css';

// The section lives in the URL hash so refresh and the browser back button work:
// #triggers (home), #strategies, #strategies/new, #strategies/<id>, #backtests, #backtests/<strategyId>, #live, #trades, #settings, #options (research)
// (#alerts is the old name of #triggers, #performance of #trades.)
const parseHash = () => {
  const [raw = '', id = null, action = null] = window.location.hash.replace(/^#\/?/, '').split('/');
  const section = raw === 'alerts' ? 'triggers' : raw || 'triggers';
  return { section, id, action };
};

const Dashboard = ({ onLogout }) => {
  const [route, setRoute] = useState(parseHash);

  useEffect(() => {
    const onHash = () => setRoute(parseHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const go = (section, id, action) => {
    window.location.hash = [section, id, action].filter(Boolean).join('/');
  };

  const openBacktest = (strategyId) => go('backtests', strategyId);

  let page;
  if (route.section === 'strategies' && route.id) {
    page = (
      <StrategyBuilder
        key={route.id}
        strategyId={route.id === 'new' ? null : route.id}
        onBack={(openId) => go('strategies', openId)}
        onSaved={(s) => { if (route.id === 'new') window.location.replace(`#strategies/${s.id}`); }}
        onBacktest={(id) => go('backtests', id, 'run')}
      />
    );
  } else if (route.section === 'backtests') {
    page = (
      <BacktestPage
        key={route.id || 'all'}
        initialStrategyId={route.id}
        autoRun={route.action === 'run'}
        onAutoRunStarted={() => window.location.replace(`#backtests/${route.id}`)}
        onEditStrategy={(id) => go('strategies', id)}
      />
    );
  } else if (route.section === 'options') {
    page = <OptionsPage />;
  } else if (route.section === 'live') {
    page = <LivePage />;
  } else if (route.section === 'triggers') {
    page = <TriggersPage />;
  } else if (route.section === 'trades' || route.section === 'performance') {
    page = <TradesPage />;
  } else if (route.section === 'settings') {
    page = <SettingsPage onLogout={onLogout} />;
  } else {
    page = (
      <StrategiesPage
        onOpen={(id) => go('strategies', id)}
        onNew={() => go('strategies', 'new')}
        onBacktest={openBacktest}
      />
    );
  }

  // Menu item to highlight: backtests belong to Strategies, research (options) to Settings.
  const section = { triggers: 'triggers', live: 'live', trades: 'trades', performance: 'trades', settings: 'settings', options: 'settings' }[route.section] || 'strategies';

  return (
    <AppShell section={section} onNavigate={(s) => go(s)} onLogout={onLogout}>
      {page}
    </AppShell>
  );
};

export default Dashboard;
