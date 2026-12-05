# Mini Market Terminal

Flask + yfinance + numpy/pandas/scipy backend, standalone Plotly.js frontend (no Streamlit).

## Layout
```
mini-market-terminal/
  server.py          Flask API (/api/search, dashboard, capm, frontier, backtest, kelly, risk-mc, black-scholes)
  requirements.txt
  static/
    index.html       terminal shell
    styles.css       dark terminal theme
    app.js           modules, charts, linked state
```

## Run
```bash
cd mini-market-terminal
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python server.py
```
Open http://127.0.0.1:5000 (needs internet for Yahoo Finance data and the Plotly CDN).

Offline demo with synthetic prices: `MTERM_DEMO=1 python server.py`
(Windows PowerShell: `$env:MTERM_DEMO=1; python server.py`). Change port with `PORT=5001`.

## How the modules link
Global controls (tickers, benchmark, lookback, rf, expected-return source, Kelly multiplier, VaR cap,
portfolio value) feed every endpoint, so all modules rest on the same data.
1. Market: prices, returns, mu, Sigma, rolling vol, S0.
2. CAPM: correlations and OLS beta, alpha, R-squared, systematic vs idiosyncratic risk.
3. Frontier: min-variance and max-Sharpe tangency w* (historical or CAPM mu), via scipy SLSQP.
4. Backtest: SMA/EMA crossover, costs in bps, signal lagged one bar (no look-ahead), trade log,
   Sharpe grid; exports win rate p and payoff ratio b.
5. Kelly: portfolio mode (full Kelly leverage on w* = (mu_t - rf) / var_t) and strategy mode
   (f* = p - (1-p)/b using backtest p, b); 0.25x, 0.5x, 1x, 1.5x comparison.
6. Risk: weights f*w* (f = multiplier x full Kelly leverage), parametric / historical / Monte Carlo
   (Cholesky GBM) VaR and CVaR at 95/99%, with a VaR-cap warning.
7. Black-Scholes: prices, IV, Greeks, and protective-put sizing from portfolio beta and tail loss.

Shortcuts: keys 1-7 switch tabs. "Run full pipeline" runs all seven in order.
Not investment advice.
