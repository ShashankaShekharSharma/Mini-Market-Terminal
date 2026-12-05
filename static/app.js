/* Mini Market Terminal - frontend. Global state S feeds every module;
   linked outputs L (tangency, backtest p/b, risk beta_p/VaR) flow downstream. */
const $ = (s, r = document) => r.querySelector(s);
const S = { tickers: ['AAPL', 'MSFT', 'JPM', 'XOM', 'GLD'], bench: '^GSPC', years: 3, rf: 4, mult: 0.5, cap: 5, V: 1e6, mu: 'hist', short: false };
const L = {};
const status = {};
const COL = ['#ffb000', '#3fd0d4', '#45d38a', '#a78bfa', '#ff7a90', '#6ea8ff', '#e6c07b', '#8be0c2', '#f78fd2', '#b8c0cc', '#d9e36a', '#ff9f6b'];
const MOD = [
  { id: 'market', label: 'Market', run: runMarket },
  { id: 'capm', label: 'Correlation and CAPM', run: runCapm },
  { id: 'frontier', label: 'Efficient frontier', run: runFrontier },
  { id: 'backtest', label: 'MA backtest', run: runBacktest },
  { id: 'kelly', label: 'Kelly', run: runKelly },
  { id: 'risk', label: 'Monte Carlo VaR', run: runRisk },
  { id: 'bs', label: 'Black-Scholes and hedge', run: runBS },
];
let current = 'market';

// ---------- formatting
const f = (x, d = 2) => x == null || !isFinite(x) ? '\u2014' : Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const pc = (x, d = 2) => x == null ? '\u2014' : f(x * 100, d) + '%';
const usd = x => x == null ? '\u2014' : '$' + f(x, 0);
const cls = x => x == null ? '' : x >= 0 ? 'pos-t' : 'neg-t';
const card = (l, v, c = '') => `<div class="card ${c}"><div class="l">${l}</div><div class="v">${v}</div></div>`;
const panel = (t, id, h = '', sub = '') => `<div class="panel"><h3>${t}<span class="sub">${sub}</span></h3><div id="${id}" class="plot ${h}"></div></div>`;

// ---------- plotting
const baseLayout = (o = {}) => Object.assign({
  paper_bgcolor: 'rgba(0,0,0,0)', plot_bgcolor: 'rgba(0,0,0,0)',
  font: { family: 'IBM Plex Mono, monospace', color: '#9fb0c4', size: 11 },
  margin: { l: 56, r: 18, t: 12, b: 40 }, hovermode: 'x unified',
  xaxis: { gridcolor: '#162132', zerolinecolor: '#2a3b50', linecolor: '#2a3b50', automargin: true },
  yaxis: { gridcolor: '#162132', zerolinecolor: '#2a3b50', linecolor: '#2a3b50', automargin: true },
  legend: { orientation: 'h', y: -0.18, font: { size: 10 } }, hoverlabel: { bgcolor: '#121a26', bordercolor: '#2a3b50' },
}, o);
function plot(id, traces, layout = {}) {
  const l = baseLayout(layout);
  if (layout.xaxis) l.xaxis = Object.assign({}, baseLayout().xaxis, layout.xaxis);
  if (layout.yaxis) l.yaxis = Object.assign({}, baseLayout().yaxis, layout.yaxis);
  Plotly.react(id, traces, l, { displaylogo: false, responsive: true, displayModeBar: false });
}
const line = (name, x, y, color, extra = {}) => Object.assign({ type: 'scatter', mode: 'lines', name, x, y, line: { color, width: 1.6 } }, extra);

// ---------- API
function gp() {
  return { tickers: S.tickers, benchmark: S.bench, years: S.years, rf: S.rf / 100, mult: S.mult, var_cap: S.cap, V: S.V, mu_source: S.mu, allow_short: S.short };
}
async function api(path, extra = {}) {
  const r = await fetch('/api/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign(gp(), extra)) });
  const j = await r.json().catch(() => ({ error: 'Invalid server response' }));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, 7000);
}
async function exec(id) {
  const m = MOD.find(x => x.id === id);
  status[id] = 'run'; renderChain();
  try { await m.run(); status[id] = 'ok'; } catch (e) { status[id] = 'err'; toast(`${m.label}: ${e.message}`); throw e; } finally { renderChain(); renderLink(); }
}
const stale = () => { MOD.forEach(m => status[m.id] = 'idle'); Object.keys(L).forEach(k => delete L[k]); renderChain(); renderLink(); show(current); };

// ---------- shell
function renderChain() {
  $('#chain').innerHTML = MOD.map((m, i) => `${i ? '<span class="link"></span>' : ''}<button class="node ${status[m.id] || ''} ${m.id === current ? 'active' : ''}" data-go="${m.id}"><i></i><kbd>${i + 1}</kbd>${m.label}</button>`).join('');
}
function renderLink() {
  const r = [];
  if (L.frontier) r.push(`Tangency Sharpe <b>${f(L.frontier.tangency.sharpe)}</b>`, `Full Kelly leverage <b>${f(L.frontier.f_full)}x</b>`);
  if (L.bt) r.push(`Strategy win rate p <b>${L.bt.stats.p == null ? '\u2014' : f(L.bt.stats.p, 2)}</b>`, `Payoff ratio b <b>${f(L.bt.stats.b)}</b>`);
  if (L.risk) r.push(`Portfolio beta <b>${f(L.risk.beta_p)}</b>`, `MC VaR 95% <b>${f(L.risk.var95_pct_mc)}%</b>`);
  $('#linkstate').innerHTML = r.length ? r.join('') : 'Linked outputs appear here as modules run.';
}
function show(id) {
  current = id;
  document.querySelectorAll('.pane').forEach(p => p.classList.toggle('on', p.id === 'p-' + id));
  renderChain();
  if (!status[id] || status[id] === 'idle') exec(id).catch(() => {});
  else setTimeout(() => window.dispatchEvent(new Event('resize')), 30);
}

// ---------- 1 Market
function runMarket() { return (async () => {
  const d = await api('dashboard', { window: +$('#m-win').value });
  const syms = Object.keys(d.growth);
  const rows = syms.map(s => { const x = d.stats[s]; return `<tr><td>${s}${s === S.bench ? ' (bench)' : ''}</td><td>${f(x.spot)}</td><td class="${cls(x.total)}">${pc(x.total)}</td><td class="${cls(x.mu)}">${pc(x.mu)}</td><td>${pc(x.vol)}</td><td>${f(x.sharpe)}</td><td class="neg-t">${pc(x.maxdd)}</td></tr>`; }).join('');
  $('#m-cards').innerHTML = card('Window', `${d.start} to ${d.end}`, 'hi').replace('v">', 'v" style="font-size:14px">') + card('Observations', d.n_obs) + card('Tickers', S.tickers.length) + card('Risk-free', S.rf + '%');
  $('#m-table').innerHTML = `<table><thead><tr><th>Symbol</th><th>Spot S0</th><th>Total return</th><th>Ann. drift mu</th><th>Ann. vol</th><th>Sharpe</th><th>Max drawdown</th></tr></thead><tbody>${rows}</tbody></table>`;
  const tr = (obj, dates) => syms.map((s, i) => line(s, dates, obj[s], s === S.bench ? '#7d8ea5' : COL[i % COL.length], s === S.bench ? { line: { color: '#7d8ea5', width: 1.4, dash: 'dot' } } : {}));
  plot('m-growth', tr(d.growth, d.dates), { yaxis: { title: 'Rebased to 100' } });
  plot('m-dd', tr(d.dd, d.dates), { yaxis: { tickformat: '.0%' } });
  plot('m-vol', tr(d.rolling_vol, d.rolling_vol_dates), { yaxis: { tickformat: '.0%' } });
  const lab = d.labels;
  plot('m-cov', [{ type: 'heatmap', z: d.cov, x: lab, y: lab, colorscale: [[0, '#0e141d'], [1, '#ffb000']], texttemplate: '%{z:.3f}', hovertemplate: '%{y}/%{x}: %{z:.4f}<extra></extra>', showscale: false }], { hovermode: 'closest', yaxis: { autorange: 'reversed' } });
})(); }

// ---------- 2 CAPM
function plotScatter() {
  const d = L.capm; if (!d) return; const s = $('#c-sel').value, sc = d.scatter[s];
  const xs = sc.x, mn = Math.min(...xs), mx = Math.max(...xs);
  plot('c-scatter', [
    { type: 'scattergl', mode: 'markers', x: sc.x, y: sc.y, name: s, marker: { size: 4, color: '#3fd0d4', opacity: .6 } },
    line('OLS fit', [mn, mx], [sc.alpha_d + sc.beta * mn, sc.alpha_d + sc.beta * mx], '#ffb000', { line: { color: '#ffb000', width: 2 } })],
    { xaxis: { title: `${S.bench} excess return (% daily)` }, yaxis: { title: `${s} excess return (% daily)` }, hovermode: 'closest' });
}
function runCapm() { return (async () => {
  const d = await api('capm'); L.capm = d;
  const sel = $('#c-sel'), keep = sel.value;
  sel.innerHTML = Object.keys(d.scatter).map(s => `<option>${s}</option>`).join(''); if (keep && d.scatter[keep]) sel.value = keep;
  const lab = d.corr.labels;
  plot('c-corr', [{ type: 'heatmap', z: d.corr.z, x: lab, y: lab, zmin: -1, zmax: 1, colorscale: [[0, '#ff5d6c'], [.5, '#0e141d'], [1, '#3fd0d4']], texttemplate: '%{z:.2f}', colorbar: { thickness: 8, len: .9 } }], { hovermode: 'closest', yaxis: { autorange: 'reversed' } });
  const tk = Object.keys(d.table).filter(s => s !== d.bench);
  $('#c-cards').innerHTML = card('Market premium (Rm - rf)', pc(d.mkt_prem), 'hi') + card('Benchmark return', pc(d.mkt_mu)) + card('Risk-free', pc(d.rf)) + card('Benchmark', d.bench, 'cy');
  $('#c-table').innerHTML = `<table><thead><tr><th>Symbol</th><th>Beta</th><th>Alpha (ann.)</th><th>R-squared</th><th>p-value</th><th>Total vol</th><th>Systematic vol</th><th>Idiosyncratic vol</th><th>Systematic share</th></tr></thead><tbody>${tk.map(s => { const r = d.table[s]; return `<tr><td>${s}</td><td>${f(r.beta, 3)}</td><td class="${cls(r.alpha)}">${pc(r.alpha)}</td><td>${f(r.r2, 3)}</td><td>${f(r.p, 4)}</td><td>${pc(r.vol)}</td><td>${pc(r.sys_vol)}</td><td>${pc(r.idio_vol)}</td><td>${pc(r.sys_pct, 1)}</td></tr>`; }).join('')}</tbody></table>`;
  const bmax = Math.max(1.5, ...tk.map(s => d.sml[s].beta)) * 1.1;
  plot('c-sml', [
    line('Security market line', [0, bmax], [d.rf, d.rf + bmax * d.mkt_prem], '#7d8ea5', { line: { color: '#7d8ea5', dash: 'dot' } }),
    { type: 'scatter', mode: 'markers+text', x: tk.map(s => d.sml[s].beta), y: tk.map(s => d.sml[s].mu), text: tk, textposition: 'top center', name: 'Realised return', marker: { size: 9, color: '#ffb000' }, hovertemplate: '%{text}: beta %{x:.2f}, return %{y:.1%}<extra></extra>' }],
    { hovermode: 'closest', xaxis: { title: 'Beta' }, yaxis: { title: 'Annual return', tickformat: '.0%' } });
  const sb = tk.map(s => d.table[s]);
  plot('c-risk', [{ type: 'bar', name: 'Systematic', x: tk, y: sb.map(r => r.sys_vol), marker: { color: '#3fd0d4' } }, { type: 'bar', name: 'Idiosyncratic', x: tk, y: sb.map(r => r.idio_vol), marker: { color: '#ff7a90' } }], { barmode: 'stack', yaxis: { tickformat: '.0%', title: 'Annualised vol' } });
  plotScatter();
})(); }

// ---------- 3 Frontier
function runFrontier() { return (async () => {
  const d = await api('frontier'); L.frontier = d;
  const tk = d.tickers, tp = d.tangency, mv = d.minvar;
  $('#f-cards').innerHTML = card('Tangency return', pc(tp.ret), 'hi') + card('Tangency vol', pc(tp.vol), 'hi') + card('Max Sharpe', f(tp.sharpe), 'hi') + card('Min-var return', pc(mv.ret), 'cy') + card('Min-var vol', pc(mv.vol), 'cy') + card('Full Kelly leverage', f(d.f_full) + 'x', d.f_full > 0 ? 'pos' : 'neg') + card('Expected returns', d.mu_source === 'capm' ? 'CAPM' : 'Historical');
  plot('f-chart', [
    { type: 'scattergl', mode: 'markers', name: 'Random portfolios', x: d.cloud.map(p => p.vol), y: d.cloud.map(p => p.ret), marker: { size: 4, color: d.cloud.map(p => p.sharpe), colorscale: [[0, '#1d2a3a'], [1, '#3fd0d4']], opacity: .55 }, hoverinfo: 'skip' },
    line('Efficient frontier', d.frontier.map(p => p.vol), d.frontier.map(p => p.ret), '#ffb000', { line: { color: '#ffb000', width: 3 }, hovertemplate: 'vol %{x:.1%}, return %{y:.1%}<extra></extra>' }),
    line('Capital market line', d.cml.map(p => p.vol), d.cml.map(p => p.ret), '#a78bfa', { line: { color: '#a78bfa', dash: 'dash', width: 1.5 } }),
    { type: 'scatter', mode: 'markers+text', name: 'Assets', x: tk.map(s => d.assets[s].vol), y: tk.map(s => d.assets[s].ret), text: tk, textposition: 'top right', marker: { size: 8, color: '#d4dde8' } },
    { type: 'scatter', mode: 'markers', name: 'Min variance', x: [mv.vol], y: [mv.ret], marker: { size: 14, symbol: 'diamond', color: '#3fd0d4', line: { color: '#fff', width: 1 } } },
    { type: 'scatter', mode: 'markers', name: 'Tangency w*', x: [tp.vol], y: [tp.ret], marker: { size: 16, symbol: 'star', color: '#45d38a', line: { color: '#fff', width: 1 } } }],
    { hovermode: 'closest', xaxis: { title: 'Volatility (annual)', tickformat: '.0%' }, yaxis: { title: 'Expected return', tickformat: '.0%' } });
  plot('f-w', [{ type: 'bar', name: 'Tangency', x: tk, y: tk.map(s => tp.w[s]), marker: { color: '#45d38a' } }, { type: 'bar', name: 'Min variance', x: tk, y: tk.map(s => mv.w[s]), marker: { color: '#3fd0d4' } }], { barmode: 'group', yaxis: { tickformat: '.0%' } });
  $('#f-table').innerHTML = `<table><thead><tr><th>Symbol</th><th>Beta</th><th>Historical mu</th><th>CAPM mu</th><th>Used mu</th><th>Vol</th><th>Tangency w*</th><th>Min-var w</th></tr></thead><tbody>${tk.map(s => { const a = d.assets[s]; return `<tr><td>${s}</td><td>${f(a.beta, 2)}</td><td>${pc(a.mu_hist)}</td><td>${pc(a.mu_capm)}</td><td>${pc(a.ret)}</td><td>${pc(a.vol)}</td><td>${pc(tp.w[s], 1)}</td><td>${pc(mv.w[s], 1)}</td></tr>`; }).join('')}</tbody></table>`;
})(); }

// ---------- 4 Backtest
function btParams() { const v = i => $(i).value; return { symbol: v('#b-sym'), kind: v('#b-kind'), mode: v('#b-mode'), fast: +v('#b-fast'), slow: +v('#b-slow'), fee_bps: +v('#b-fee'), slip_bps: +v('#b-slip') }; }
function runBacktest() { return (async () => {
  const sel = $('#b-sym'), keep = sel.value;
  sel.innerHTML = S.tickers.map(s => `<option>${s}</option>`).join(''); if (S.tickers.includes(keep)) sel.value = keep;
  const d = await api('backtest', btParams()); L.bt = d;
  const s = d.stats;
  $('#b-cards').innerHTML = card('CAGR', pc(s.cagr), s.cagr >= 0 ? 'pos' : 'neg') + card('Buy and hold CAGR', pc(s.bh_cagr), 'cy') + card('Sharpe', f(s.sharpe)) + card('B&H Sharpe', f(s.bh_sharpe)) + card('Max drawdown', pc(s.maxdd), 'neg') + card('Trades', s.trades) + card('Exposure', pc(s.exposure, 0)) + card('Win rate p', s.p == null ? '\u2014' : f(s.p, 3), 'hi') + card('Payoff ratio b', f(s.b), 'hi');
  plot('b-eq', [line('Strategy', d.dates, d.equity, '#ffb000', { line: { color: '#ffb000', width: 2 } }), line('Buy and hold', d.dates, d.bh, '#7d8ea5')], { yaxis: { title: 'Growth of 1' } });
  plot('b-dd', [line('Strategy drawdown', d.dates, d.dd, '#ff5d6c', { fill: 'tozeroy', fillcolor: 'rgba(255,93,108,.15)' })], { yaxis: { tickformat: '.0%' } });
  plot('b-grid', [{ type: 'heatmap', x: d.grid.fast.map(String), y: d.grid.slow.map(String), z: d.grid.z, colorscale: [[0, '#ff5d6c'], [.5, '#0e141d'], [1, '#45d38a']], zmid: 0, texttemplate: '%{z:.2f}', xgap: 2, ygap: 2, hovertemplate: 'fast %{x}, slow %{y}: Sharpe %{z:.2f}<extra></extra>', colorbar: { thickness: 8 } }], { hovermode: 'closest', xaxis: { title: 'Fast window', type: 'category' }, yaxis: { title: 'Slow window', type: 'category' } });
  $('#b-trades').innerHTML = `<table><thead><tr><th>Entry</th><th>Exit</th><th>Side</th><th>Entry px</th><th>Exit px</th><th>Net return</th></tr></thead><tbody>${d.trades.map(t => `<tr><td>${t.entry}</td><td>${t.exit}${t.open ? ' (open)' : ''}</td><td>${t.side}</td><td>${f(t.entry_px)}</td><td>${f(t.exit_px)}</td><td class="${cls(t.ret)}">${pc(t.ret)}</td></tr>`).join('')}</tbody></table>`;
  $('#b-export').innerHTML = s.p == null || s.b == null ? 'Not enough winning and losing trades to estimate p and b.' : `Exported to Kelly strategy mode: p = <b>${f(s.p, 3)}</b>, b = <b>${f(s.b, 2)}</b> (${d.symbol}, ${d.params.kind.toUpperCase()} ${d.params.fast}/${d.params.slow}, ${d.params.mode === 'long' ? 'long-only' : 'long-short'}, ${f(d.params.cost_bps, 0)} bps per side).`;
})(); }

// ---------- 5 Kelly
let kmode = 'portfolio';
function runKelly() { return (async () => {
  document.querySelectorAll('#k-seg button').forEach(b => b.setAttribute('aria-pressed', b.dataset.m === kmode));
  $('#k-strat').hidden = kmode !== 'strategy';
  if (kmode === 'portfolio') {
    const d = await api('kelly', { mode: 'portfolio' }); L.kelly = d;
    const cs = Object.entries(d.curves);
    $('#k-cards').innerHTML = card('Full Kelly leverage on w*', f(d.f_full) + 'x', d.f_full > 0 ? 'hi' : 'neg') + card('Tangency Sharpe', f(d.tangency.sharpe), 'cy') + card('Selected multiplier', S.mult + 'x', 'hi') + card('Selected leverage', f(S.mult * d.f_full) + 'x');
    $('#k-note').innerHTML = d.no_edge ? '<div class="warn">The tangency portfolio does not beat the risk-free rate under the selected expected returns, so full Kelly leverage is zero. Try CAPM-implied returns or a longer lookback.</div>' : '';
    plot('k-growth', [line('Expected log growth g(k)', d.growth_curve.k, d.growth_curve.g, '#ffb000', { line: { color: '#ffb000', width: 2.5 } }),
      { type: 'scatter', mode: 'markers+text', name: 'Multipliers', x: cs.map(([m]) => +m * 1), y: cs.map(([, c]) => c.g), text: cs.map(([m]) => m + 'x'), textposition: 'top center', marker: { size: 10, color: cs.map(([m]) => +m === S.mult ? '#45d38a' : '#3fd0d4') } }],
      { xaxis: { title: 'Multiple of full Kelly' }, yaxis: { title: 'Log growth per year', tickformat: '.0%' }, hovermode: 'closest' });
    plot('k-eq', cs.map(([m, c], i) => line(m + 'x', d.dates, c.equity.slice(1), COL[i])), { yaxis: { title: 'Growth of 1', type: 'log' } });
    plot('k-dd', cs.map(([m, c], i) => line(m + 'x', d.dates, c.dd.slice(1), COL[i])), { yaxis: { tickformat: '.0%' } });
    $('#k-table').innerHTML = `<table><thead><tr><th>Multiplier</th><th>Leverage</th><th>Gross exposure</th><th>Log growth g</th><th>Realised CAGR</th><th>Vol</th><th>Sharpe</th><th>Max drawdown</th>${d.tickers.map(s => `<th>${s}</th>`).join('')}</tr></thead><tbody>${cs.map(([m, c]) => `<tr><td>${m}x</td><td>${f(c.lev)}x</td><td>${f(c.gross)}x</td><td>${pc(c.g)}</td><td class="${cls(c.cagr)}">${pc(c.cagr)}</td><td>${pc(c.vol)}</td><td>${f(c.sharpe)}</td><td class="neg-t">${pc(c.maxdd)}</td>${d.tickers.map(s => `<td>${pc(c.w[s], 1)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  } else {
    const p = $('#k-p').value, b = $('#k-b').value;
    const d = await api('kelly', { mode: 'strategy', p: p === '' ? undefined : +p, b: b === '' ? undefined : +b, symbol: $('#b-sym').value, ...btParams() }); L.kelly = d;
    $('#k-p').value = f(d.p, 3).replace(/,/g, ''); $('#k-b').value = f(d.b, 2).replace(/,/g, '');
    const cs = Object.entries(d.curves);
    $('#k-cards').innerHTML = card('Kelly fraction f*', pc(d.fstar), d.fstar > 0 ? 'hi' : 'neg') + card('Edge (pb - q)', f(d.edge, 3), d.edge > 0 ? 'pos' : 'neg') + card('Max log growth', pc(d.g_star, 3), 'cy') + card('Source', d.source.split(' ')[0], '');
    $('#k-note').innerHTML = d.fstar <= 0 ? '<div class="warn">Non-positive edge: Kelly says do not bet. Fractions below are floored at zero.</div>' : '';
    plot('k-growth', [line('g(f) per trade', d.growth_curve.f, d.growth_curve.g, '#ffb000', { line: { color: '#ffb000', width: 2.5 } }),
      { type: 'scatter', mode: 'markers+text', x: cs.map(([, c]) => c.f), y: cs.map(([, c]) => c.g), text: cs.map(([m]) => m + 'x'), textposition: 'top center', name: 'Multipliers', marker: { size: 10, color: '#3fd0d4' } }],
      { xaxis: { title: 'Fraction of capital bet', tickformat: '.0%' }, yaxis: { title: 'Log growth per trade' }, hovermode: 'closest' });
    const xs = Array.from({ length: d.n_trades + 1 }, (_, i) => i);
    plot('k-eq', cs.flatMap(([m, c], i) => [line(m + 'x median', xs, c.median, COL[i]), line(m + 'x sample path', xs, c.sample, COL[i], { line: { color: COL[i], width: 1, dash: 'dot' }, showlegend: false })]), { xaxis: { title: 'Trade number' }, yaxis: { title: 'Growth of 1', type: 'log' } });
    plot('k-dd', cs.map(([m, c], i) => line(m + 'x', xs, c.dd_sample, COL[i])), { xaxis: { title: 'Trade number' }, yaxis: { tickformat: '.0%' } });
    $('#k-table').innerHTML = `<table><thead><tr><th>Multiplier</th><th>Bet fraction</th><th>Log growth / trade</th><th>Median final</th><th>Median max drawdown</th><th>P(final below 0.5)</th></tr></thead><tbody>${cs.map(([m, c]) => `<tr><td>${m}x</td><td>${pc(c.f)}</td><td>${f(c.g, 4)}</td><td>${f(c.final_median)}x</td><td class="neg-t">${pc(c.maxdd_median)}</td><td>${pc(c.ruin_pct, 1)}</td></tr>`).join('')}</tbody></table>`;
  }
})(); }

// ---------- 6 Risk
function runRisk() { return (async () => {
  const d = await api('risk-mc', { horizon: +$('#r-h').value, sims: +$('#r-n').value, seed: +$('#r-seed').value }); L.risk = d;
  const mc = d.var.monte_carlo;
  $('#r-banner').innerHTML = (d.breach ? `<div class="warn"><b>Risk cap breached.</b> Monte Carlo ${d.horizon}-day 95% VaR is ${f(d.var95_pct_mc)}% of value against a ${f(d.cap_pct)}% cap. Cut leverage to about ${f(d.suggested_max_leverage)}x (from ${f(d.leverage)}x) or lower the Kelly multiplier.</div>` : `<div class="info">Within risk cap: 95% MC VaR ${f(d.var95_pct_mc)}% of value against a ${f(d.cap_pct)}% cap.</div>`) + (d.no_edge ? '<div class="warn" style="margin-top:6px">Tangency has no edge over rf, so the multiplier is applied to a fully invested w*.</div>' : '') + (d.hist_note ? `<div class="info" style="margin-top:6px">${d.hist_note}</div>` : '');
  $('#r-cards').innerHTML = card('Leverage f', f(d.leverage) + 'x', 'hi') + card('Gross exposure', f(d.gross) + 'x') + card('Cash weight', pc(d.cash_weight, 1)) + card('Portfolio beta', f(d.beta_p, 2), 'cy') + card('MC VaR 95%', usd(mc['95'].var), 'neg') + card('MC CVaR 95%', usd(mc['95'].cvar), 'neg') + card('MC VaR 99%', usd(mc['99'].var), 'neg') + card('MC CVaR 99%', usd(mc['99'].cvar), 'neg');
  const rows = [['Parametric', 'parametric'], ['Historical', 'historical'], ['Monte Carlo', 'monte_carlo']].map(([n, k]) => { const v = d.var[k]; return `<tr><td>${n}</td><td>${usd(v['95'].var)}</td><td>${f(v['95'].var_pct)}%</td><td>${usd(v['95'].cvar)}</td><td>${usd(v['99'].var)}</td><td>${f(v['99'].var_pct)}%</td><td>${usd(v['99'].cvar)}</td></tr>`; }).join('');
  $('#r-table').innerHTML = `<table><thead><tr><th>Method (${d.horizon}-day)</th><th>VaR 95%</th><th>% value</th><th>CVaR 95%</th><th>VaR 99%</th><th>% value</th><th>CVaR 99%</th></tr></thead><tbody>${rows}</tbody></table>`;
  $('#r-w').innerHTML = `<table><thead><tr><th>Symbol</th><th>Weight f*w*</th><th>Dollars</th></tr></thead><tbody>${d.tickers.map(s => `<tr><td>${s}</td><td>${pc(d.weights[s], 1)}</td><td>${usd(d.weights_dollars[s])}</td></tr>`).join('')}<tr><td>Cash</td><td>${pc(d.cash_weight, 1)}</td><td>${usd(d.cash_weight * d.V)}</td></tr></tbody></table>`;
  const fan = d.fan, x = fan.x;
  const sp = fan.sample.map((p, i) => line('path', x, p, 'rgba(125,142,165,.3)', { line: { color: 'rgba(125,142,165,.3)', width: 1 }, showlegend: false, hoverinfo: 'skip' }));
  plot('r-fan', [...sp,
    line('5 to 95%', x, fan['95'], 'rgba(255,176,0,0)', { showlegend: false, hoverinfo: 'skip' }),
    line('5 to 95% band', x, fan['5'], 'rgba(255,176,0,0)', { fill: 'tonexty', fillcolor: 'rgba(255,176,0,.14)' }),
    line('25%', x, fan['25'], '#c98e00', { line: { color: '#c98e00', width: 1, dash: 'dot' } }), line('75%', x, fan['75'], '#c98e00', { line: { color: '#c98e00', width: 1, dash: 'dot' } }),
    line('Median', x, fan['50'], '#ffb000', { line: { color: '#ffb000', width: 2.5 } }),
    line('Starting value', [0, x[x.length - 1]], [d.V, d.V], '#7d8ea5', { line: { color: '#7d8ea5', dash: 'dash', width: 1 } })],
    { xaxis: { title: 'Trading days ahead' }, yaxis: { title: 'Portfolio value', tickformat: ',.0f' } });
  const e = d.hist_bins.edges, mid = d.hist_bins.counts.map((_, i) => (e[i] + e[i + 1]) / 2), vl = d.var_lines, mx = Math.max(...d.hist_bins.counts);
  plot('r-tail', [{ type: 'bar', x: mid, y: d.hist_bins.counts, name: 'Paths', marker: { color: mid.map(m => m <= vl.p95 ? '#ff5d6c' : '#3fd0d4') }, hovertemplate: 'return %{x:.2f}%<extra></extra>' }],
    { bargap: 0.02, hovermode: 'closest', xaxis: { title: `${d.horizon}-day portfolio return (%)` }, yaxis: { title: 'Simulated paths' }, showlegend: false,
      shapes: [['p95', '#ffb000'], ['p99', '#ff5d6c'], ['cvar95', '#a78bfa']].map(([k, c]) => ({ type: 'line', x0: vl[k], x1: vl[k], y0: 0, y1: mx, line: { color: c, width: 1.5, dash: 'dash' } })),
      annotations: [['p95', 'VaR 95', '#ffb000'], ['p99', 'VaR 99', '#ff5d6c'], ['cvar95', 'CVaR 95', '#a78bfa']].map(([k, t, c], i) => ({ x: vl[k], y: mx * (1 - i * 0.1), text: t, showarrow: false, font: { color: c, size: 10 }, xanchor: 'right' })) });
})(); }

// ---------- 7 Black-Scholes
const bsv = id => $(id).value;
function bsBody() { const o = { type: bsv('#o-type'), T: +bsv('#o-t') / 365, r: +bsv('#o-r') / 100, q: +bsv('#o-q') / 100, symbol: bsv('#o-sym') || S.bench, V: +bsv('#o-v'), beta_p: +bsv('#o-beta'), tail_loss_pct: +bsv('#o-tail'), hedge_ratio: +bsv('#o-hr'), put_moneyness: +bsv('#o-mny') / 100 };
  if (bsv('#o-s')) o.S = +bsv('#o-s'); if (bsv('#o-k')) o.K = +bsv('#o-k'); if (bsv('#o-sig')) o.sigma = +bsv('#o-sig') / 100; if (bsv('#o-mp')) o.market_price = +bsv('#o-mp'); return o; }
function runBS() { return (async () => {
  if (!L.risk) { try { await exec('risk'); } catch (e) { throw new Error('Run the risk module first (needed for portfolio beta and tail loss).'); } }
  if (!$('#o-beta').dataset.touched) $('#o-beta').value = f(L.risk.beta_p, 3).replace(/,/g, '');
  if (!$('#o-tail').dataset.touched) $('#o-tail').value = f(L.risk.var['monte_carlo']['99'].var_pct, 2).replace(/,/g, '');
  $('#o-v').value = S.V; if (!$('#o-sym').value) $('#o-sym').value = S.bench;
  const d = await api('black-scholes', bsBody());
  const i = d.inputs; L.bs = d;
  $('#o-s').value = f(i.S, 2).replace(/,/g, ''); $('#o-k').value = f(i.K, 2).replace(/,/g, ''); $('#o-sig').value = f(i.sigma * 100, 2).replace(/,/g, '');
  const r = d.result;
  $('#o-cards').innerHTML = card(i.type === 'call' ? 'Call price' : 'Put price', f(r.price, 4), 'hi') + card('Delta', f(r.delta, 4)) + card('Gamma', f(r.gamma, 5)) + card('Theta / day', f(r.theta, 4), 'neg') + card('Vega / 1 vol pt', f(r.vega, 4)) + card('Rho / 1 pt', f(r.rho, 4)) + card('Implied vol', d.iv == null ? '\u2014' : pc(d.iv), 'cy') + card('Parity error', f(d.parity_err, 8));
  $('#o-note').innerHTML = d.note ? `<div class="info">${d.note}</div>` : '';
  const c = d.curves, K = i.K;
  plot('o-pay', [line('Payoff at expiry', c.S, c.payoff, '#7d8ea5', { line: { color: '#7d8ea5', dash: 'dash' } }), line('P&L at expiry', c.S, c.pnl_expiry, '#ffb000', { line: { color: '#ffb000', width: 2.5 } }), line('Option value now', c.S, c.price, '#3fd0d4')],
    { xaxis: { title: 'Underlying price' }, yaxis: { title: 'Per unit' }, shapes: [{ type: 'line', x0: K, x1: K, yref: 'paper', y0: 0, y1: 1, line: { color: '#2a3b50', dash: 'dot' } }] });
  const gk = [['delta', 'Delta', '#ffb000'], ['gamma', 'Gamma', '#3fd0d4'], ['theta', 'Theta/day', '#ff7a90'], ['vega', 'Vega', '#45d38a'], ['rho', 'Rho', '#a78bfa']];
  plot('o-greeks', gk.map(([k, n, col], j) => line(n, c.S, c[k], col, { yaxis: 'y' + (j ? j + 1 : '') })), baseLayoutGreeks());
  const h = d.hedge;
  if (h) {
    $('#o-hcards').innerHTML = card('Index puts (contracts)', f(h.contracts, 1), 'hi') + card('Put strike', f(h.strike, 2)) + card('Put price', f(h.put_price, 2)) + card('Hedge premium', usd(h.premium), 'neg') + card('Premium % value', f(h.premium_pct) + '%') + card('Index shock in tail', f(h.index_shock) + '%') + card('Unhedged tail loss', usd(h.tail_loss), 'neg') + card('Put payoff in tail', usd(h.put_payoff), 'pos') + card('Net tail loss after cost', usd(h.net_tail_loss), 'hi') + card('Net tail loss % value', f(h.net_tail_pct) + '%', 'hi');
    plot('o-hedge', [line('Unhedged', h.scenario.move, h.scenario.unhedged, '#ff5d6c'), line('With put hedge', h.scenario.move, h.scenario.hedged, '#45d38a', { line: { color: '#45d38a', width: 2.5 } })], { xaxis: { title: 'Benchmark move over option life (%)' }, yaxis: { title: 'Portfolio P&L ($)', tickformat: ',.0f' } });
  }
})(); }
function baseLayoutGreeks() {
  const o = { hovermode: 'x unified', xaxis: { title: 'Underlying price', domain: [0, 1] }, margin: { l: 52, r: 16, t: 10, b: 38 } };
  const n = 5, gap = 0.03, h = (1 - gap * (n - 1)) / n;
  for (let j = 0; j < n; j++) o['yaxis' + (j ? j + 1 : '')] = { domain: [1 - (j + 1) * h - j * gap, 1 - j * h - j * gap], gridcolor: '#162132', zeroline: false, tickfont: { size: 9 } };
  o.showlegend = false; return o;
}

// ---------- build panes
function field(id, label, html) { return `<label>${label}${html}</label>`; }
const run = (id, t = 'Run') => `<button class="btn" data-run="${id}">${t}</button>`;
function buildPanes() {
  const P = {
    market: `<div class="bar"><label>Rolling vol window (days)<input id="m-win" type="number" value="30" min="5" max="250"></label>${run('market', 'Refresh')}</div>
      <div class="cards" id="m-cards"></div>
      <div class="grid g2">${panel('Growth of 100', 'm-growth', '', 'price series, rebased')}${panel('Drawdown', 'm-dd')}</div>
      <div class="grid g2">${panel('Rolling annualised volatility', 'm-vol')}${panel('Annualised covariance matrix', 'm-cov', '', 'Sigma, feeds frontier and risk')}</div>
      <div class="panel"><h3>Return and risk summary</h3><div class="tw" id="m-table"></div></div>`,
    capm: `<div class="cards" id="c-cards"></div>
      <div class="grid g2">${panel('Correlation heatmap', 'c-corr', 'tall', 'daily returns')}
      <div class="panel"><h3>Regression vs benchmark<span class="sub">excess returns, OLS</span></h3><div class="bar" style="border:0"><label>Ticker<select id="c-sel"></select></label></div><div id="c-scatter" class="plot"></div></div></div>
      <div class="grid g2">${panel('Security market line', 'c-sml')}${panel('Systematic vs idiosyncratic risk', 'c-risk')}</div>
      <div class="panel"><h3>CAPM factor table</h3><div class="tw" id="c-table"></div></div>`,
    frontier: `<div class="cards" id="f-cards"></div>
      <div class="grid g2">${panel('Efficient frontier', 'f-chart', 'tall', 'min variance, tangency, capital market line')}${panel('Portfolio weights', 'f-w', 'tall')}</div>
      <div class="panel"><h3>Assets and weights</h3><div class="tw" id="f-table"></div></div>`,
    backtest: `<div class="bar">
      ${field('', 'Ticker', '<select id="b-sym"></select>')}${field('', 'Type', '<select id="b-kind"><option value="sma">SMA</option><option value="ema">EMA</option></select>')}
      ${field('', 'Mode', '<select id="b-mode"><option value="long">Long only</option><option value="longshort">Long-short</option></select>')}
      ${field('', 'Fast', '<input id="b-fast" type="number" value="20" min="2">')}${field('', 'Slow', '<input id="b-slow" type="number" value="50" min="3">')}
      ${field('', 'Fee (bps)', '<input id="b-fee" type="number" value="5" min="0" step="0.5">')}${field('', 'Slippage (bps)', '<input id="b-slip" type="number" value="5" min="0" step="0.5">')}${run('backtest')}</div>
      <div class="info" id="b-export"></div><div class="cards" id="b-cards"></div>
      <div class="grid g2">${panel('Equity curve', 'b-eq', '', 'signal at close t-1 earns return t')}${panel('Strategy drawdown', 'b-dd')}</div>
      <div class="grid g2">${panel('Parameter grid: Sharpe ratio', 'b-grid', '', 'fast vs slow window')}<div class="panel"><h3>Trade log<span class="sub">latest 60</span></h3><div class="tw" id="b-trades" style="max-height:300px"></div></div></div>`,
    kelly: `<div class="bar"><div><div style="color:var(--muted);font-size:12px;margin-bottom:3px">Mode</div><div class="seg" id="k-seg"><button data-m="portfolio" aria-pressed="true">Portfolio</button><button data-m="strategy" aria-pressed="false">Strategy</button></div></div>
      <div id="k-strat" hidden>${field('', 'Win rate p', '<input id="k-p" type="number" step="0.01" min="0.01" max="0.99" placeholder="from backtest">')}${field('', 'Payoff ratio b', '<input id="k-b" type="number" step="0.05" min="0.05" placeholder="from backtest">')}
      <button class="btn ghost" id="k-use">Use backtest p and b</button></div>${run('kelly')}</div>
      <div id="k-note"></div><div class="cards" id="k-cards"></div>
      <div class="grid g2">${panel('Log-growth curve', 'k-growth', '', 'quarter, half, full, 1.5x')}${panel('Equity paths', 'k-eq', '', 'portfolio: historical replay')}</div>
      <div class="grid g2">${panel('Drawdown paths', 'k-dd')}<div class="panel"><h3>Fractional Kelly comparison</h3><div class="tw" id="k-table"></div></div></div>`,
    risk: `<div class="bar">${field('', 'Horizon (days)', '<input id="r-h" type="number" value="10" min="1" max="60">')}${field('', 'Simulations', '<input id="r-n" type="number" value="5000" min="500" max="20000" step="500">')}${field('', 'Seed', '<input id="r-seed" type="number" value="7">')}${run('risk')}</div>
      <div id="r-banner"></div><div class="cards" id="r-cards"></div>
      <div class="grid g2">${panel('Correlated GBM fan chart', 'r-fan', 'tall', 'Cholesky of Sigma, weights f*w*')}${panel('Tail distribution', 'r-tail', 'tall', 'VaR and CVaR marked')}</div>
      <div class="grid g2"><div class="panel"><h3>VaR and CVaR by method</h3><div class="tw" id="r-table"></div></div><div class="panel"><h3>Kelly-scaled positions</h3><div class="tw" id="r-w"></div></div></div>`,
    bs: `<div class="bar">${field('', 'Underlying', '<span class="sbox"><input id="o-sym" placeholder="benchmark" autocomplete="off"><span class="results" hidden></span></span>')}${field('', 'Type', '<select id="o-type"><option value="put">Put</option><option value="call">Call</option></select>')}
      ${field('', 'Spot S', '<input id="o-s" type="number" step="any">')}${field('', 'Strike K', '<input id="o-k" type="number" step="any">')}${field('', 'Days to expiry', '<input id="o-t" type="number" value="30" min="1">')}
      ${field('', 'Vol (%)', '<input id="o-sig" type="number" step="0.1">')}${field('', 'Rate r (%)', '<input id="o-r" type="number" step="0.05" value="4">')}${field('', 'Dividend q (%)', '<input id="o-q" type="number" step="0.05" value="0">')}
      ${field('', 'Market price (for IV)', '<input id="o-mp" type="number" step="any" placeholder="optional">')}</div>
      <div class="bar">${field('', 'Portfolio value', '<input id="o-v" type="number" value="1000000">')}${field('', 'Portfolio beta (from risk)', '<input id="o-beta" type="number" step="0.01">')}
      ${field('', 'Tail loss % (MC 99% VaR)', '<input id="o-tail" type="number" step="0.1">')}${field('', 'Hedge ratio', '<input id="o-hr" type="number" step="0.05" value="1">')}${field('', 'Put strike (% of spot)', '<input id="o-mny" type="number" step="1" value="95">')}${run('bs', 'Price and size hedge')}</div>
      <div id="o-note"></div><div class="cards" id="o-cards"></div>
      <div class="grid g2">${panel('Payoff and value', 'o-pay', 'tall')}${panel('Greeks vs spot', 'o-greeks', 'tall', 'delta, gamma, theta, vega, rho')}</div>
      <div class="info">Hedge sizing uses the underlying above as the index, so keep it set to your benchmark. Contracts use a multiplier of 100.</div>
      <div class="cards" id="o-hcards"></div>
      ${panel('Portfolio P&L: hedged vs unhedged', 'o-hedge', 'tall', 'beta-scaled index puts')}`,
  };
  $('#panes').innerHTML = MOD.map(m => `<section class="pane" id="p-${m.id}">${P[m.id]}</section>`).join('');
}

// ---------- chips, search, wiring
function renderChips() {
  $('#chips').innerHTML = S.tickers.map(t => `<span class="chip">${t}<button aria-label="Remove ${t}" data-rm="${t}">\u00d7</button></span>`).join('');
}
function addTicker(sym) {
  sym = sym.trim().toUpperCase(); if (!sym || S.tickers.includes(sym)) return;
  if (S.tickers.length >= 12) return toast('Up to 12 tickers.');
  S.tickers.push(sym); renderChips(); stale();
}
let st;
function attachSearch(input, onPick) {
  const box = input.parentElement.querySelector('.results'); let t;
  const hide = () => box.hidden = true;
  const pick = sym => { hide(); onPick(sym); };
  input.addEventListener('input', () => {
    clearTimeout(t); const q = input.value.trim(); if (!q) return hide();
    t = setTimeout(async () => {
      try { const r = (await (await fetch('/api/search?q=' + encodeURIComponent(q))).json()).results;
        box.innerHTML = r.map(x => `<button type="button" data-pick="${x.symbol}"><b>${x.symbol}</b><span>${x.name}</span></button>`).join(''); box.hidden = !r.length; } catch (e) {}
    }, 250);
  });
  box.addEventListener('mousedown', e => { const b = e.target.closest('[data-pick]'); if (b) { e.preventDefault(); pick(b.dataset.pick); } });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); const b = box.querySelector('[data-pick]'); pick(!box.hidden && b ? b.dataset.pick : input.value.trim().toUpperCase()); }
    if (e.key === 'Escape') hide();
  });
  input.addEventListener('blur', () => setTimeout(hide, 120));
}
function wire() {
  attachSearch($('#g-bench'), sym => { const i = $('#g-bench'); i.value = sym.toUpperCase(); i.dispatchEvent(new Event('change')); });
  attachSearch($('#o-sym'), sym => { $('#o-sym').value = sym.toUpperCase(); });
  document.addEventListener('click', e => {
    const g = e.target.closest('[data-go]'); if (g) show(g.dataset.go);
    const r = e.target.closest('[data-run]'); if (r) exec(r.dataset.run).catch(() => {});
    const x = e.target.closest('[data-rm]'); if (x) { S.tickers = S.tickers.filter(t => t !== x.dataset.rm); renderChips(); stale(); }
    const s = e.target.closest('[data-sym]'); if (s) { addTicker(s.dataset.sym); $('#cmd').value = ''; $('#cmd-results').hidden = true; }
    if (!e.target.closest('.cmd')) $('#cmd-results').hidden = true;
  });
  const cmd = $('#cmd');
  cmd.addEventListener('input', () => {
    clearTimeout(st); const q = cmd.value.trim(); if (q.length < 1) { $('#cmd-results').hidden = true; return; }
    st = setTimeout(async () => {
      try { const j = await (await fetch('/api/search?q=' + encodeURIComponent(q))).json();
        $('#cmd-results').innerHTML = j.results.map(r => `<button data-sym="${r.symbol}"><b>${r.symbol}</b><span>${r.name}</span><span>${r.exch}</span></button>`).join(''); $('#cmd-results').hidden = !j.results.length; } catch (e) {}
    }, 250);
  });
  cmd.addEventListener('keydown', e => { if (e.key === 'Enter') { const first = $('#cmd-results button'); addTicker(first ? first.dataset.sym : cmd.value); cmd.value = ''; $('#cmd-results').hidden = true; } if (e.key === 'Escape') $('#cmd-results').hidden = true; });
  const bind = (id, key, conv = v => v) => $(id).addEventListener('change', e => { S[key] = conv(e.target.type === 'checkbox' ? e.target.checked : e.target.value); stale(); });
  bind('#g-bench', 'bench', v => v.trim().toUpperCase() || '^GSPC'); bind('#g-years', 'years', Number); bind('#g-rf', 'rf', Number);
  bind('#g-mu', 'mu'); bind('#g-short', 'short'); bind('#g-cap', 'cap', Number); bind('#g-v', 'V', Number);
  $('#g-mult').addEventListener('change', e => { S.mult = +e.target.value; ['kelly', 'risk', 'bs'].forEach(k => status[k] = 'idle'); delete L.risk; renderChain(); renderLink(); show(current); });
  $('#run-all').addEventListener('click', async () => { for (const m of MOD) { show(m.id); try { await exec(m.id); } catch (e) { break; } } });
  document.querySelectorAll('#k-seg button').forEach(b => b.addEventListener('click', () => { kmode = b.dataset.m; exec('kelly').catch(() => {}); }));
  $('#k-use').addEventListener('click', async () => { if (!L.bt) { try { await exec('backtest'); } catch (e) { return; } } const s = L.bt.stats; $('#k-p').value = s.p == null ? '' : s.p.toFixed(3); $('#k-b').value = s.b == null ? '' : s.b.toFixed(2); exec('kelly').catch(() => {}); });
  ['#o-beta', '#o-tail'].forEach(i => $(i).addEventListener('input', e => e.target.dataset.touched = '1'));
  $('#c-sel').addEventListener('change', plotScatter);
  document.addEventListener('keydown', e => { if (e.target.matches('input,select,textarea')) return; const n = +e.key; if (n >= 1 && n <= MOD.length) show(MOD[n - 1].id); });
  setInterval(() => $('#clock').textContent = new Date().toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'medium' }), 1000);
}

buildPanes(); renderChips(); wire(); renderChain(); renderLink(); show('market');
