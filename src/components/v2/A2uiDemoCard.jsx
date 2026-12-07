import React, { useEffect, useMemo, useState } from 'react';
import { z } from 'zod';
import { A2uiSurface, createComponentImplementation } from '@a2ui/react';
import { Catalog, MessageProcessor } from '@a2ui/web_core';
import { CommonSchemas } from '@a2ui/web_core/v1_0';

// 1. Define a tiny GoodBuck-native A2UI catalog (schema + React view).
const SpreadBriefApi = {
  name: 'SpreadBrief',
  schema: z.object({
    title: CommonSchemas.DynamicString,
    subtitle: CommonSchemas.DynamicString,
    shortStrike: CommonSchemas.DynamicString,
    wing: CommonSchemas.DynamicString,
    maxProfit: CommonSchemas.DynamicString,
    maxRisk: CommonSchemas.DynamicString,
    breakeven: CommonSchemas.DynamicString,
    children: CommonSchemas.ChildList.optional(),
  }),
};

const ActionBtnApi = {
  name: 'ActionBtn',
  schema: z.object({
    label: CommonSchemas.DynamicString,
    onPress: CommonSchemas.Action,
  }),
};

const SpreadBriefImpl = createComponentImplementation(SpreadBriefApi, ({ props, buildChild }) => (
  <div className="gb-card" style={{ padding: 16 }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, marginBottom: 10 }}>
      <strong>{props.title}</strong>
      <span className="gb-muted">{props.subtitle}</span>
    </div>
    <div className="gb-metrics">
      <div><span>Short strike</span><b>{props.shortStrike}</b></div>
      <div><span>Long hedge</span><b>{props.wing}</b></div>
      <div><span>Max profit (worthless)</span><b className="gb-pos">{props.maxProfit}</b></div>
      <div><span>Max risk / breakeven</span><b className="gb-neg">{props.maxRisk} · {props.breakeven}</b></div>
    </div>
    {Array.isArray(props.children) && props.children.length > 0 && (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
        {props.children.map((id) => buildChild(id))}
      </div>
    )}
  </div>
));

const ActionBtnImpl = createComponentImplementation(ActionBtnApi, ({ props }) => (
  <button type="button" className="gb-btn gb-btn-ghost" onClick={props.onPress}>
    {props.label}
  </button>
));

const goodbuckCatalog = new Catalog('goodbuck:spread-demo/v1', '1.0', [SpreadBriefImpl, ActionBtnImpl]);
const SURFACE_ID = 'goodbuckSpreadSurface';

function buildSpreadModel({ side, spot, width, credit }) {
  const strike = Math.round(spot / 50) * 50;
  const isShort = side === 'short';
  const hedge = isShort ? strike + width : strike - width;
  const opt = isShort ? 'CE' : 'PE';
  const be = isShort ? strike + credit : strike - credit;
  const worthCond = isShort ? `<= ${strike}` : `>= ${strike}`;
  return {
    title: isShort ? 'Bear Call Credit Spread (Short)' : 'Bull Put Credit Spread (Long)',
    subtitle: `Spot ${spot.toFixed(0)} · Worthless if expiry ${worthCond}`,
    shortStrike: `Sell ${strike} ${opt}`,
    wing: `Buy ${hedge} ${opt} (${width}w)`,
    maxProfit: `+${credit} pts`,
    maxRisk: `${credit - width} pts`,
    breakeven: `BE ${be}`,
  };
}

function buildMessages(model) {
  return [
    { version: '1.0', createSurface: { surfaceId: SURFACE_ID, catalogId: goodbuckCatalog.id } },
    {
      version: '1.0',
      updateComponents: {
        surfaceId: SURFACE_ID,
        components: [
          {
            id: 'root',
            component: 'SpreadBrief',
            title: { '@path': '/title' },
            subtitle: { '@path': '/subtitle' },
            shortStrike: { '@path': '/shortStrike' },
            wing: { '@path': '/wing' },
            maxProfit: { '@path': '/maxProfit' },
            maxRisk: { '@path': '/maxRisk' },
            breakeven: { '@path': '/breakeven' },
            children: ['flipBtn', 'wingBtn'],
          },
          { id: 'flipBtn', component: 'ActionBtn', label: 'Flip Short <-> Long', onPress: { event: { name: 'flipSide' } } },
          { id: 'wingBtn', component: 'ActionBtn', label: 'Toggle Wing (100 <-> 200)', onPress: { event: { name: 'toggleWing' } } },
        ],
      },
    },
    { version: '1.0', updateDataModel: { surfaceId: SURFACE_ID, path: '/', value: model } },
  ];
}

export default function A2uiDemoCard({ trade = null }) {
  const [showJson, setShowJson] = useState(false);
  const [lastAction, setLastAction] = useState(null);
  const [sim, setSim] = useState(() => ({
    side: trade?.side || 'short',
    spot: trade?.entryPrice || 25467,
    width: 100,
    credit: 30,
  }));

  useEffect(() => {
    if (!trade) return;
    setSim((s) => ({ ...s, side: trade.side, spot: trade.entryPrice }));
  }, [trade]);

  const messages = useMemo(() => buildMessages(buildSpreadModel(sim)), [sim]);

  const [processor] = useState(() => new MessageProcessor([goodbuckCatalog], (action) => {
    setLastAction(action);
    if (action?.name === 'flipSide') {
      setSim((s) => ({ ...s, side: s.side === 'short' ? 'long' : 'short' }));
    } else if (action?.name === 'toggleWing') {
      setSim((s) => ({ ...s, width: s.width === 100 ? 200 : 100, credit: s.width === 100 ? 55 : 30 }));
    }
  }));

  const [surfaces, setSurfaces] = useState([]);

  useEffect(() => {
    const exists = processor.model.surfacesMap.has(SURFACE_ID);
    processor.processMessages(exists ? messages.filter((m) => m.updateDataModel) : messages);
    setSurfaces(Array.from(processor.model.surfacesMap.values()));
  }, [processor, messages]);

  return (
    <section aria-labelledby="a2ui-demo" className="gb-section">
      <div className="gb-section-head">
        <h2 id="a2ui-demo" className="gb-h2">A2UI live demo (Credit-spread blueprint)</h2>
        <button type="button" className="gb-link-btn" onClick={() => setShowJson((v) => !v)}>
          {showJson ? 'Hide A2UI JSON' : 'Inspect A2UI JSON'}
        </button>
      </div>
      <p className="gb-muted" style={{ marginTop: 0 }}>
        Rendered by <code>@a2ui/react</code> from declarative JSON messages — the exact pattern an AI assistant would stream to build interactive trade cards.
      </p>
      {surfaces.map((surface) => (
        <A2uiSurface key={surface.id} surface={surface} />
      ))}
      {showJson && (
        <pre className="gb-card" style={{ padding: 12, marginTop: 10, overflowX: 'auto', fontSize: 12 }}>
          {JSON.stringify({ messages, lastAction }, null, 2)}
        </pre>
      )}
    </section>
  );
}
