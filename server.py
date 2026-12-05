"""Mini Market Terminal - Flask backend.

Linked pipeline: every endpoint rebuilds the upstream state it needs from the same
global parameters (tickers, benchmark, years, rf, mu_source, ...), so results stay
consistent across modules:
  dashboard -> capm -> frontier -> backtest -> kelly -> risk-mc -> black-scholes
Set MTERM_DEMO=1 to run on synthetic prices (offline demo / testing).
"""
import math
import os
from datetime import date, datetime, timedelta

import numpy as np
import pandas as pd
import yfinance as yf
from flask import Flask, jsonify, request, send_from_directory
from scipy import optimize, stats
from scipy.stats import norm
from werkzeug.exceptions import HTTPException

PPY = 252
app = Flask(__name__, static_folder="static", static_url_path="/static")


# ----------------------------------------------------------------- helpers
def clean(o):
    """Recursively convert numpy/pandas objects to JSON-safe types; NaN/inf -> null."""
    if isinstance(o, dict):
        return {str(k): clean(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [clean(v) for v in o]
    if isinstance(o, (np.ndarray, pd.Series, pd.Index)):
        return clean(o.tolist())
    if isinstance(o, (np.bool_, bool)):
        return bool(o)
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (np.floating, float)):
        f = float(o)
        return f if math.isfinite(f) else None
    if isinstance(o, (pd.Timestamp, datetime, date)):
        return o.strftime("%Y-%m-%d")
    return o


def ok(data):
    return jsonify(clean(data))


@app.errorhandler(ValueError)
def on_value_error(e):
    return jsonify({"error": str(e)}), 400


@app.errorhandler(Exception)
def on_error(e):
    if isinstance(e, HTTPException):
        return e
    app.logger.exception(e)
    return jsonify({"error": f"{type(e).__name__}: {e}"}), 500


def P():
    d = request.args.to_dict()
    d.update(request.get_json(silent=True) or {})
    return d


def getf(d, k, default):
    v = d.get(k)
    return default if v in (None, "") else float(v)


def getb(d, k, default=False):
    v = d.get(k, default)
    return v if isinstance(v, bool) else str(v).lower() in ("1", "true", "yes", "on")


def tick(d, minimum=1):
    t = d.get("tickers", "")
    if isinstance(t, str):
        t = t.split(",")
    t = list(dict.fromkeys(s.strip().upper() for s in t if s and s.strip()))[:12]
    if len(t) < minimum:
        raise ValueError(f"Select at least {minimum} ticker(s).")
    return t


def bench_of(d):
    return (d.get("benchmark") or "^GSPC").strip().upper()


# ------------------------------------------------------------------- data
_cache = {}


def synth(symbols, years):
    n = int(PPY * years) + 1
    idx = pd.bdate_range(end=pd.Timestamp.today().normalize(), periods=n)
    mk = np.random.default_rng(7).normal(0.0004, 0.01, n)
    out = {}
    for s in symbols:
        seed = sum(map(ord, s))
        r = np.random.default_rng(seed)
        beta = 0.6 + (seed % 10) / 10
        out[s] = 100 * np.cumprod(1 + 0.0002 + beta * mk + r.normal(0, 0.008, n))
    return pd.DataFrame(out, index=idx)


def prices(symbols, years):
    key = (tuple(symbols), round(years, 2), date.today())
    if key in _cache:
        return _cache[key].copy()
    if os.environ.get("MTERM_DEMO"):
        close = synth(symbols, years)
    else:
        end = datetime.now()
        start = end - timedelta(days=int(365.25 * years) + 5)
        df = yf.download(symbols, start=start, end=end, auto_adjust=True,
                         progress=False, group_by="column", threads=True)
        if df is None or df.empty:
            raise ValueError("No price data returned. Check the symbols or your connection.")
        if isinstance(df.columns, pd.MultiIndex):
            close = df["Close"]
            if isinstance(close, pd.Series):
                close = close.to_frame(symbols[0])
        else:
            close = df[["Close"]].copy()
            close.columns = [symbols[0]]
        missing = [s for s in symbols if s not in close.columns or close[s].dropna().empty]
        if missing:
            raise ValueError("No data for: " + ", ".join(missing))
        close = close[symbols]
    px = close.dropna(how="any")
    if len(px) < 60:
        raise ValueError(f"Only {len(px)} overlapping observations; need at least 60. "
                         "Use fewer tickers or a longer lookback.")
    _cache[key] = px
    return px.copy()


def market(tk, bench, years):
    syms = list(dict.fromkeys(tk + [bench]))
    px = prices(syms, years)
    return px, px.pct_change().dropna()


def perf(r, rf):
    r = pd.Series(np.asarray(r, float))
    eq = (1 + r).cumprod()
    vol = r.std() * math.sqrt(PPY)
    dd = eq / eq.cummax() - 1
    return {"total": eq.iloc[-1] - 1, "cagr": eq.iloc[-1] ** (PPY / max(len(r), 1)) - 1,
            "vol": vol, "sharpe": (r.mean() * PPY - rf) / vol if vol > 0 else None,
            "maxdd": dd.min()}


# --------------------------------------------------------- CAPM / frontier
def capm_stats(rets, tk, bench, rf):
    rfd = rf / PPY
    xm = rets[bench] - rfd
    rows = {}
    for s in tk:
        y = rets[s] - rfd
        if s == bench:
            rows[s] = dict(beta=1.0, alpha=0.0, r2=1.0, p=0.0, vol=y.std() * math.sqrt(PPY),
                           sys_vol=y.std() * math.sqrt(PPY), idio_vol=0.0, sys_pct=1.0)
            continue
        lr = stats.linregress(xm.values, y.values)
        tot = y.var() * PPY
        sysv = lr.slope ** 2 * xm.var() * PPY
        idio = max(tot - sysv, 0.0)
        rows[s] = dict(beta=lr.slope, alpha=lr.intercept * PPY, r2=lr.rvalue ** 2, p=lr.pvalue,
                       vol=math.sqrt(tot), sys_vol=math.sqrt(sysv), idio_vol=math.sqrt(idio),
                       sys_pct=sysv / tot if tot > 0 else None)
    return rows


def solve_portfolios(mu, cov, rf, short):
    m, S = mu.values, cov.values
    n = len(m)
    bnds = [(-1.0, 2.0)] * n if short else [(0.0, 1.0)] * n
    w0 = np.ones(n) / n
    sum1 = {"type": "eq", "fun": lambda w: w.sum() - 1}
    opts = {"maxiter": 500, "ftol": 1e-12}
    mv = optimize.minimize(lambda w: w @ S @ w, w0, bounds=bnds, constraints=[sum1],
                           method="SLSQP", options=opts)
    ms = optimize.minimize(lambda w: -(w @ m - rf) / math.sqrt(max(w @ S @ w, 1e-14)), w0,
                           bounds=bnds, constraints=[sum1], method="SLSQP", options=opts)

    def pack(w):
        w = np.asarray(w)
        r, v = float(w @ m), math.sqrt(float(w @ S @ w))
        return {"w": w, "ret": r, "vol": v, "sharpe": (r - rf) / v if v > 0 else None}

    mvp, tp = pack(mv.x), pack(ms.x)
    hi = m.max() if not short else 1.5 * m.max()
    front = []
    for t in np.linspace(mvp["ret"], hi, 45):
        c = [sum1, {"type": "eq", "fun": lambda w, t=t: w @ m - t}]
        res = optimize.minimize(lambda w: w @ S @ w, mv.x, bounds=bnds, constraints=c,
                                method="SLSQP", options=opts)
        if res.success:
            front.append({"vol": math.sqrt(float(res.x @ S @ res.x)), "ret": float(t)})
    return mvp, tp, front


def core(d, minimum=2):
    """Shared state: returns, mu, Sigma, rf, betas, min-var and tangency portfolios."""
    tk = tick(d, minimum)
    bench, years, rf = bench_of(d), getf(d, "years", 3), getf(d, "rf", 0.04)
    short = getb(d, "allow_short")
    px, rets = market(tk, bench, years)
    R = rets[tk]
    mu_hist = R.mean() * PPY
    cov = R.cov() * PPY
    capm = capm_stats(rets, tk, bench, rf)
    beta = pd.Series({s: capm[s]["beta"] for s in tk})
    mkt_prem = rets[bench].mean() * PPY - rf
    mu_capm = rf + beta * mkt_prem
    src = d.get("mu_source", "hist")
    mu = mu_capm if src == "capm" else mu_hist
    mvp, tp, front = solve_portfolios(mu, cov, rf, short)
    var_t = tp["vol"] ** 2
    edge = tp["ret"] - rf
    f_full = min(max(edge / var_t, 0.0), 10.0) if var_t > 0 else 0.0
    return dict(tk=tk, bench=bench, years=years, rf=rf, px=px, rets=rets, R=R, mu=mu,
                mu_hist=mu_hist, mu_capm=mu_capm, cov=cov, capm=capm, beta=beta, mvp=mvp,
                tp=tp, front=front, f_full=f_full, src=src, short=short, mkt_prem=mkt_prem)


# --------------------------------------------------------------- endpoints
@app.route("/")
def index():
    return send_from_directory("static", "index.html")


@app.route("/api/search")
def search():
    q = (request.args.get("q") or "").strip()
    if not q:
        return ok({"results": []})
    out = []
    try:
        for it in yf.Search(q, max_results=8).quotes:
            out.append({"symbol": it.get("symbol"), "name": it.get("shortname") or it.get("longname") or "",
                        "exch": it.get("exchDisp") or it.get("exchange") or "", "type": it.get("quoteType") or ""})
    except Exception:
        pass
    if not out:
        out = [{"symbol": q.upper(), "name": "Use as typed", "exch": "", "type": ""}]
    return ok({"results": out})


@app.route("/api/dashboard", methods=["GET", "POST"])
def dashboard():
    d = P()
    tk, bench = tick(d), bench_of(d)
    years, rf, win = getf(d, "years", 3), getf(d, "rf", 0.04), int(getf(d, "window", 30))
    px, rets = market(tk, bench, years)
    syms = list(dict.fromkeys(tk + [bench]))
    growth = (px[syms] / px[syms].iloc[0] * 100)
    dd = growth / growth.cummax() - 1
    rv = rets[syms].rolling(win).std() * math.sqrt(PPY)
    rows = {}
    for s in syms:
        p = perf(rets[s], rf)
        rows[s] = dict(spot=px[s].iloc[-1], mu=rets[s].mean() * PPY, **p)
    R = rets[tk]
    return ok({"dates": px.index, "growth": {s: growth[s] for s in syms},
               "dd": {s: dd[s] for s in syms},
               "rolling_vol_dates": rv.index, "rolling_vol": {s: rv[s] for s in syms},
               "stats": rows, "mu": R.mean() * PPY, "labels": tk,
               "cov": (R.cov() * PPY).values, "n_obs": len(rets), "window": win,
               "start": px.index[0], "end": px.index[-1]})


@app.route("/api/capm", methods=["GET", "POST"])
def capm_ep():
    d = P()
    tk, bench = tick(d), bench_of(d)
    years, rf = getf(d, "years", 3), getf(d, "rf", 0.04)
    px, rets = market(tk, bench, years)
    c = capm_stats(rets, tk, bench, rf)
    syms = list(dict.fromkeys(tk + [bench]))
    corr = rets[syms].corr()
    rfd = rf / PPY
    xm = (rets[bench] - rfd) * 100
    scatter = {}
    for s in tk:
        y = (rets[s] - rfd) * 100
        scatter[s] = dict(x=xm.round(4), y=y.round(4), beta=c[s]["beta"], alpha_d=c[s]["alpha"] / PPY * 100)
    mkt_mu = rets[bench].mean() * PPY
    return ok({"corr": {"labels": syms, "z": corr.values}, "table": c, "scatter": scatter,
               "mkt_mu": mkt_mu, "mkt_prem": mkt_mu - rf, "rf": rf, "bench": bench,
               "sml": {s: dict(beta=c[s]["beta"], mu=rets[s].mean() * PPY,
                               capm=rf + c[s]["beta"] * (mkt_mu - rf)) for s in tk}})


@app.route("/api/frontier", methods=["GET", "POST"])
def frontier():
    d = P()
    c = core(d, 2)
    tk, mu, cov, rf = c["tk"], c["mu"], c["cov"], c["rf"]
    rng = np.random.default_rng(1)
    cloud = []
    for w in rng.dirichlet(np.ones(len(tk)), 500):
        r, v = float(w @ mu.values), math.sqrt(float(w @ cov.values @ w))
        cloud.append({"vol": v, "ret": r, "sharpe": (r - rf) / v})
    vmax = max(c["tp"]["vol"], max(math.sqrt(cov.values[i, i]) for i in range(len(tk)))) * 1.3
    slope = c["tp"]["sharpe"] or 0
    return ok({"tickers": tk, "mu_source": c["src"], "rf": rf,
               "assets": {s: dict(vol=math.sqrt(cov.loc[s, s]), ret=mu[s], mu_hist=c["mu_hist"][s],
                                  mu_capm=c["mu_capm"][s], beta=c["beta"][s]) for s in tk},
               "frontier": c["front"], "cloud": cloud,
               "minvar": dict(c["mvp"], w=dict(zip(tk, c["mvp"]["w"]))),
               "tangency": dict(c["tp"], w=dict(zip(tk, c["tp"]["w"]))),
               "cml": [{"vol": 0, "ret": rf}, {"vol": vmax, "ret": rf + slope * vmax}],
               "f_full": c["f_full"], "allow_short": c["short"]})


# ---- backtest
def ma(s, n, kind):
    return s.rolling(n).mean() if kind == "sma" else s.ewm(span=n, adjust=False).mean()


def run_bt(px, fast, slow, kind, mode, cost):
    f, s = ma(px, fast, kind), ma(px, slow, kind)
    sig = pd.Series(np.where(f > s, 1.0, -1.0 if mode == "longshort" else 0.0), index=px.index)
    sig = sig.where(s.notna(), 0.0)
    pos = sig.shift(1).fillna(0.0)  # signal at close t-1 earns return t -> no look-ahead
    ret = px.pct_change().fillna(0.0)
    turn = pos.diff().abs().fillna(pos.abs())
    return pos, pos * ret - turn * cost


def backtest_core(d):
    sym = (d.get("symbol") or tick(d)[0]).upper()
    years, rf = getf(d, "years", 3), getf(d, "rf", 0.04)
    fast, slow = int(getf(d, "fast", 20)), int(getf(d, "slow", 50))
    kind = d.get("kind", "sma")
    mode = d.get("mode", "long")
    cost = (getf(d, "fee_bps", 5) + getf(d, "slip_bps", 5)) / 1e4
    if fast >= slow:
        raise ValueError("Fast window must be smaller than slow window.")
    px = prices([sym], years + 1.0)[sym]  # extra year warms up the slow MA
    px = px[px.index >= px.index[-1] - pd.Timedelta(days=int(365.25 * years) + 5)] \
        if len(px) > slow * 3 + PPY * years else px
    pos, strat = run_bt(px, fast, slow, kind, mode, cost)
    ret = px.pct_change().fillna(0.0)

    seg = (pos != pos.shift()).cumsum()
    trades = []
    for _, g in pos.groupby(seg):
        side = g.iloc[0]
        if side == 0:
            continue
        idx = g.index
        i0 = px.index.get_loc(idx[0])
        r = float(np.prod(1 + strat.loc[idx]) - 1)
        trades.append({"entry": idx[0], "exit": idx[-1], "side": "Long" if side > 0 else "Short",
                       "entry_px": px.iloc[max(i0 - 1, 0)], "exit_px": px.loc[idx[-1]],
                       "ret": r, "open": bool(idx[-1] == px.index[-1])})
    rs = np.array([t["ret"] for t in trades])
    wins, losses = rs[rs > 0], rs[rs <= 0]
    p = len(wins) / len(rs) if len(rs) else None
    b = (wins.mean() / abs(losses.mean())) if len(wins) and len(losses) and losses.mean() != 0 else None
    eq = (1 + strat).cumprod()
    bh = (1 + ret).cumprod()
    ddv = eq / eq.cummax() - 1

    fasts = [5, 10, 15, 20, 30, 40, 50]
    slows = [20, 50, 75, 100, 150, 200]
    z = []
    for sl in slows:
        row = []
        for fa in fasts:
            if fa >= sl or len(px) < sl + 30:
                row.append(None)
                continue
            _, st = run_bt(px, fa, sl, kind, mode, cost)
            v = st.std() * math.sqrt(PPY)
            row.append((st.mean() * PPY - rf) / v if v > 0 else None)
        z.append(row)
    return dict(symbol=sym, dates=px.index, equity=eq, bh=bh, dd=ddv,
                stats=dict(perf(strat, rf), trades=len(trades), exposure=float((pos != 0).mean()),
                           bh_cagr=perf(ret, rf)["cagr"], bh_sharpe=perf(ret, rf)["sharpe"],
                           bh_maxdd=perf(ret, rf)["maxdd"], p=p, b=b,
                           avg_win=wins.mean() if len(wins) else None,
                           avg_loss=losses.mean() if len(losses) else None),
                trades=trades[-60:][::-1], grid=dict(fast=fasts, slow=slows, z=z),
                params=dict(fast=fast, slow=slow, kind=kind, mode=mode, cost_bps=cost * 1e4))


@app.route("/api/backtest", methods=["GET", "POST"])
def backtest():
    return ok(backtest_core(P()))


# ---- Kelly
def dd_path(eq):
    eq = np.asarray(eq, float)
    return eq / np.maximum.accumulate(eq) - 1


MULTS = [0.25, 0.5, 1.0, 1.5]


@app.route("/api/kelly", methods=["GET", "POST"])
def kelly():
    d = P()
    mode = d.get("mode", "portfolio")
    if mode == "strategy":
        p, b = d.get("p"), d.get("b")
        src = "manual/imported"
        if p in (None, "") or b in (None, ""):
            bt = backtest_core(d)["stats"]
            p, b, src = bt["p"], bt["b"], "backtest (default params)"
        p, b = float(p), float(b)
        if not (0 < p < 1) or b <= 0:
            raise ValueError("Need 0 < p < 1 and b > 0 (the backtest may have too few trades).")
        q = 1 - p
        fstar = p - q / b
        g = lambda f: p * math.log(1 + b * f) + q * math.log(1 - f)
        fs = np.linspace(0, 0.99, 100)
        n = int(getf(d, "n_trades", 250))
        rng = np.random.default_rng(int(getf(d, "seed", 42)))
        draws = rng.random((400, n)) < p
        curves = {}
        for m in MULTS:
            f = min(max(fstar, 0) * m, 0.99)
            steps = np.where(draws, 1 + b * f, 1 - f)
            eqs = np.cumprod(steps, axis=1)
            eqs = np.hstack([np.ones((400, 1)), eqs])
            sample = eqs[0]
            curves[str(m)] = dict(f=f, g=g(f) if f > 0 else 0.0, sample=sample, median=np.median(eqs, 0),
                                  p5=np.percentile(eqs, 5, 0), p95=np.percentile(eqs, 95, 0),
                                  dd_sample=dd_path(sample),
                                  maxdd_median=float(np.median([dd_path(e).min() for e in eqs[:100]])),
                                  final_median=float(np.median(eqs[:, -1])),
                                  ruin_pct=float((eqs[:, -1] < 0.5).mean()))
        return ok({"mode": mode, "p": p, "b": b, "source": src, "fstar": fstar,
                   "edge": p * b - q, "growth_curve": {"f": fs, "g": [g(f) for f in fs]},
                   "g_star": g(fstar) if 0 < fstar < 1 else 0.0, "curves": curves, "n_trades": n})

    c = core(d, 2)
    tk, mu, cov, rf, tp = c["tk"], c["mu"].values, c["cov"].values, c["rf"], c["tp"]
    wstar = tp["w"]
    f_full = c["f_full"]
    try:
        k_uncon = np.linalg.solve(cov, mu - rf)
    except np.linalg.LinAlgError:
        k_uncon = np.linalg.pinv(cov) @ (mu - rf)
    growth = lambda w: rf + w @ (mu - rf) - 0.5 * w @ cov @ w
    rfd = rf / PPY
    Rv = c["R"].values
    dates = c["R"].index
    ks = np.linspace(0, 2.5, 101)
    out = {}
    for m in MULTS:
        w = m * f_full * wstar
        pr = Rv @ w + (1 - w.sum()) * rfd
        eq = np.cumprod(np.maximum(1 + pr, 0))
        s = perf(pr, rf)
        out[str(m)] = dict(lev=m * f_full, gross=float(np.abs(w).sum()), g=growth(w),
                           w=dict(zip(tk, w)), equity=np.r_[1, eq], dd=dd_path(np.r_[1, eq]), **s)
    return ok({"mode": mode, "tickers": tk, "dates": dates, "f_full": f_full, "mu_source": c["src"],
               "tangency": dict(ret=tp["ret"], vol=tp["vol"], sharpe=tp["sharpe"]),
               "no_edge": f_full <= 0, "kelly_unconstrained": dict(zip(tk, k_uncon)),
               "growth_curve": {"k": ks, "g": [growth(k * f_full * wstar) for k in ks]},
               "curves": out})


# ---- Monte Carlo VaR / CVaR
def scaled_weights(d):
    c = core(d, 2)
    mult = getf(d, "mult", 0.5)
    no_edge = c["f_full"] <= 0
    lev = mult * (1.0 if no_edge else c["f_full"])
    return c, lev, lev * c["tp"]["w"], no_edge


@app.route("/api/risk-mc", methods=["GET", "POST"])
def risk_mc():
    d = P()
    c, lev, w, no_edge = scaled_weights(d)
    tk, rf, cov, mu = c["tk"], c["rf"], c["cov"], c["mu"]
    V = getf(d, "V", 1_000_000)
    h = max(1, int(getf(d, "horizon", 10)))
    n = len(tk)
    N = int(min(getf(d, "sims", 5000), 3e7 / (h * n), 20000))
    rfd = rf / PPY
    cash = 1 - w.sum()
    rp = pd.Series(c["R"].values @ w + cash * rfd, index=c["R"].index)

    def block(loss_pct_ret):
        """loss_pct_ret: array of horizon returns."""
        res = {}
        for cl in (0.95, 0.99):
            q = np.quantile(loss_pct_ret, 1 - cl)
            tail = loss_pct_ret[loss_pct_ret <= q]
            res[str(int(cl * 100))] = dict(var=-q * V, var_pct=-q * 100,
                                           cvar=-tail.mean() * V, cvar_pct=-tail.mean() * 100)
        return res

    mu_p = float(w @ (mu.values / PPY) + cash * rfd)
    sd_p = math.sqrt(float(w @ (cov.values / PPY) @ w))
    par = {}
    for cl in (0.95, 0.99):
        z = norm.ppf(1 - cl)
        m_h, s_h = mu_p * h, sd_p * math.sqrt(h)
        par[str(int(cl * 100))] = dict(var=-(m_h + z * s_h) * V, var_pct=-(m_h + z * s_h) * 100,
                                       cvar=(-m_h + s_h * norm.pdf(z) / (1 - cl)) * V,
                                       cvar_pct=(-m_h + s_h * norm.pdf(z) / (1 - cl)) * 100)
    hr = np.expm1(np.log1p(rp).rolling(h).sum()).dropna().values if h > 1 else rp.values
    hist_note = None
    if len(hr) < 50:
        hr = rp.values * math.sqrt(h)
        hist_note = "Too little history for overlapping horizon returns; daily VaR scaled by sqrt(h)."
    hist = block(hr)

    # correlated GBM with Cholesky(Sigma)
    dt = 1 / PPY
    S = cov.values.copy()
    try:
        L = np.linalg.cholesky(S)
    except np.linalg.LinAlgError:
        L = np.linalg.cholesky(S + np.eye(n) * 1e-10)
    drift = (mu.values - 0.5 * np.diag(S)) * dt
    rng = np.random.default_rng(int(getf(d, "seed", 7)))
    z = rng.standard_normal((N, h, n))
    rel = np.exp(np.cumsum(drift + math.sqrt(dt) * (z @ L.T), axis=1))
    vals = (rel * (w * V)).sum(2) + V * cash * np.exp(rf * dt * np.arange(1, h + 1))
    paths = np.hstack([np.full((N, 1), V), vals])
    pnl_ret = paths[:, -1] / V - 1
    mc = block(pnl_ret)
    pct = {str(q): np.percentile(paths, q, 0) for q in (5, 25, 50, 75, 95)}
    cnt, edges = np.histogram(pnl_ret * 100, bins=60)

    cap = getf(d, "var_cap", 5.0)
    v95 = mc["95"]["var_pct"]
    breach = v95 > cap
    base_lev = lev
    max_lev = base_lev * cap / v95 if v95 > 0 else None
    beta_p = float(w @ c["beta"].values)
    return ok({"tickers": tk, "V": V, "horizon": h, "sims": N, "leverage": lev, "gross": float(np.abs(w).sum()),
               "cash_weight": cash, "no_edge": no_edge, "f_full": c["f_full"], "mult": getf(d, "mult", 0.5),
               "weights": dict(zip(tk, w)), "weights_dollars": dict(zip(tk, w * V)),
               "beta_p": beta_p, "var": {"parametric": par, "historical": hist, "monte_carlo": mc},
               "hist_note": hist_note, "cap_pct": cap, "breach": bool(breach), "var95_pct_mc": v95,
               "suggested_max_leverage": max_lev,
               "fan": {"x": list(range(h + 1)), **pct, "sample": paths[:25]},
               "hist_bins": {"edges": edges, "counts": cnt},
               "var_lines": {"p95": -mc["95"]["var_pct"], "p99": -mc["99"]["var_pct"],
                             "cvar95": -mc["95"]["cvar_pct"]}})


# ---- Black-Scholes
def bs_all(S, K, T, r, sig, q, typ):
    S = np.asarray(S, float)
    T = max(T, 1e-8)
    sq = sig * math.sqrt(T)
    d1 = (np.log(S / K) + (r - q + 0.5 * sig ** 2) * T) / sq
    d2 = d1 - sq
    eq_, er = np.exp(-q * T), math.exp(-r * T)
    if typ == "call":
        price = S * eq_ * norm.cdf(d1) - K * er * norm.cdf(d2)
        delta = eq_ * norm.cdf(d1)
        theta = (-S * eq_ * norm.pdf(d1) * sig / (2 * math.sqrt(T)) - r * K * er * norm.cdf(d2)
                 + q * S * eq_ * norm.cdf(d1))
        rho = K * T * er * norm.cdf(d2)
    else:
        price = K * er * norm.cdf(-d2) - S * eq_ * norm.cdf(-d1)
        delta = -eq_ * norm.cdf(-d1)
        theta = (-S * eq_ * norm.pdf(d1) * sig / (2 * math.sqrt(T)) + r * K * er * norm.cdf(-d2)
                 - q * S * eq_ * norm.cdf(-d1))
        rho = -K * T * er * norm.cdf(-d2)
    gamma = eq_ * norm.pdf(d1) / (S * sq)
    vega = S * eq_ * norm.pdf(d1) * math.sqrt(T)
    return dict(price=price, delta=delta, gamma=gamma, theta=theta / 365, vega=vega / 100, rho=rho / 100)


@app.route("/api/black-scholes", methods=["GET", "POST"])
def black_scholes():
    d = P()
    typ = d.get("type", "call")
    r = getf(d, "r", getf(d, "rf", 0.04))
    q = getf(d, "q", 0.0)
    T = getf(d, "T", 30 / 365)
    S, sig, K = d.get("S"), d.get("sigma"), d.get("K")
    sym = (d.get("symbol") or bench_of(d)).upper()
    note = None
    if S in (None, "") or sig in (None, ""):
        px = prices([sym], min(getf(d, "years", 3), 2))[sym]
        S = float(px.iloc[-1]) if S in (None, "") else float(S)
        sig = float(px.pct_change().dropna().tail(60).std() * math.sqrt(PPY)) if sig in (None, "") else float(sig)
        note = f"Spot and 60-day realised volatility loaded from {sym}."
    S, sig = float(S), float(sig)
    K = round(S, 0) if K in (None, "") else float(K)
    if S <= 0 or K <= 0 or sig <= 0 or T <= 0:
        raise ValueError("S, K, sigma and T must all be positive.")
    res = bs_all(S, K, T, r, sig, q, typ)
    single = {k: float(v) for k, v in res.items()}
    other = float(bs_all(S, K, T, r, sig, q, "put" if typ == "call" else "call")["price"])
    parity = float(bs_all(S, K, T, r, sig, q, "call")["price"] - bs_all(S, K, T, r, sig, q, "put")["price"]
                   - (S * math.exp(-q * T) - K * math.exp(-r * T)))

    iv = None
    mp = d.get("market_price")
    if mp not in (None, ""):
        mp = float(mp)
        try:
            iv = optimize.brentq(lambda s: float(bs_all(S, K, T, r, s, q, typ)["price"]) - mp, 1e-4, 5.0)
        except ValueError:
            note = "Implied volatility not found: price is outside no-arbitrage bounds for this S, K, T."

    grid = np.linspace(0.5 * S, 1.5 * S, 121)
    cur = bs_all(grid, K, T, r, sig, q, typ)
    prem = single["price"]
    payoff = np.maximum(grid - K, 0) if typ == "call" else np.maximum(K - grid, 0)
    curves = {"S": grid, "payoff": payoff, "pnl_expiry": payoff - prem,
              **{k: cur[k] for k in cur}}

    hedge = None
    V = d.get("V")
    if V not in (None, ""):
        V, beta_p = float(V), getf(d, "beta_p", 1.0)
        hr_ = getf(d, "hedge_ratio", 1.0)
        mny = getf(d, "put_moneyness", 0.95)
        Kh = S * mny
        mult = 100
        put = bs_all(S, Kh, T, r, sig, q, "put")
        pp = float(put["price"])
        n_ct = beta_p * V * hr_ / (S * mult)
        premium = n_ct * mult * pp
        tail_pct = getf(d, "tail_loss_pct", 5.0) / 100
        shock = -tail_pct / beta_p if beta_p > 0 else -tail_pct
        ST = S * (1 + shock)
        payoff_t = n_ct * mult * max(Kh - ST, 0)
        unh = V * tail_pct
        moves = np.linspace(-0.4, 0.2, 61)
        un_pnl = beta_p * V * moves
        pay = n_ct * mult * np.maximum(Kh - S * (1 + moves), 0)
        hedge = dict(strike=Kh, put_price=pp, put_delta=float(put["delta"]), contracts=n_ct,
                     contracts_rounded=int(round(n_ct)), notional=beta_p * V * hr_, premium=premium,
                     premium_pct=premium / V * 100, tail_loss=unh, index_shock=shock * 100,
                     put_payoff=payoff_t, net_tail_loss=unh - payoff_t + premium,
                     net_tail_pct=(unh - payoff_t + premium) / V * 100,
                     breakeven_move=-(premium / (n_ct * mult) / S) * 100 if n_ct > 0 else None,
                     scenario=dict(move=moves * 100, unhedged=un_pnl, hedged=un_pnl + pay - premium))
    return ok({"inputs": dict(S=S, K=K, T=T, r=r, q=q, sigma=sig, type=typ, symbol=sym),
               "result": single, "other_price": other, "parity_err": parity, "iv": iv,
               "curves": curves, "hedge": hedge, "note": note})


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=int(os.environ.get("PORT", 5000)), debug=False)
