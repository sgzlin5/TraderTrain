# TraderTrain · Vela

[简体中文](README.md) | **English**

TraderTrain is a Vela-powered futures trading simulator for manual backtesting, historical market replay, and prop firm (PF) evaluations. The trading workspace supports multi-chart layouts, native drawing tools, and Pine indicators. Its library includes 107 native Vela indicators alongside LuxAlgo SMC, ICT Concepts, and ICT Unicorn Model. The interface supports **简体中文 / English** via the language selector in the top-right corner; the Vela chart language switches with it, and the preference is stored locally and included in configuration transfers. Accounts, drawings, trades, and evaluation results are stored locally in the browser's IndexedDB database.

![Dashboard](docs/screenshots/dashboard.jpg)

![Trading workspace](docs/screenshots/workspace.jpg)

| Indicator library | Session report |
| --- | --- |
| ![Indicator library](docs/screenshots/indicator-library.jpg) | ![Session report](docs/screenshots/review-report.jpg) |

> The screenshots use sample data.

| Strategy backtest: Supertrend + RSI | Strategy backtest: DMI Winner |
| --- | --- |
| ![Strategy backtest Supertrend + RSI](docs/screenshots/strategy-backtest.jpg) | ![Strategy backtest DMI Winner](docs/screenshots/strategy-backtest-dmi.jpg) |

![Strategy comparison](docs/screenshots/strategy-compare.jpg)

![Strategy editor](docs/screenshots/strategy-editor.jpg)

![Course library](docs/screenshots/course.jpg)

![Factor Lab](docs/screenshots/factor-lab.jpg)

> Backtest screenshots use local ES 1m data aggregated to 1h (2020–2024) and open-source strategies from GitHub (Supertrend + RSI, DMI Winner), sized at 1 contract with $100k initial capital.

## Quick Start

On Windows, install Python 3 and Chrome or Edge. Run the following commands to launch the application.

```powershell
git clone --branch vela https://github.com/sgzlin5/TraderTrain.git
cd TraderTrain
.\start.bat
```

The startup script runs a local server at `127.0.0.1:8733` and opens the dashboard using a dedicated `.chrome-profile`. Create a backtest or resume an existing session from the dashboard to enter the charting workspace. Select **Home** in the upper-left corner of the chart to return to the dashboard. [Open the dashboard](http://127.0.0.1:8733/)

To use an online account, enter the server address (domain or IP) and port provided by the administrator in the **Auth Server** section of the sign-in page. The setting is stored only on this device and can be changed later from the sign-in or profile page.

The packaged Windows client is available as the portable `packaging/dist/TraderTrain-<version>.exe` and the Windows x64 installer `packaging/dist/TraderTrain-<version>-x64-setup.exe`, both produced by `packaging/build.sh` / `packaging/build_setup.sh`. The current version is `0.3.21`. The installer uses `%LOCALAPPDATA%\Programs\TraderTrain` with a fixed `TraderTrain.exe` entry and shares `%LOCALAPPDATA%\TraderTrain` with the portable build, so existing IndexedDB data stays available; keep a former portable `data` folder via **Data → Data directories** (also `TT_DATA` / `--data-dir`). If historical market data is missing on first launch, open **Data** from the dashboard to import it.

Use the **Data** page to import local CSV or ZIP files, or import yearly data files placed in `data/bin` according to `data/manifest.json`. The repository includes the data manifest and a prebuilt Vela bundle. Historical market data files must be supplied separately. Daily use relies on local data imports. Online market data downloads and live data collection are currently disabled.

To run the local server only, execute `python tools/serve.py --port 8733 --root .` from the repository root. Use the same browser profile, address, and port to recover existing data. Opening the same address in a regular browser window accesses the data associated with that browser's profile.

## Create a Backtest

1. Select **New Backtest** on the dashboard. Choose an imported market dataset, enter a session name, and optionally add a strategy tag.
2. Choose **Continuous Replay**, **Fixed Session**, or **Random Trading Day**. Continuous replay starts at a manually selected one-minute candle. Fixed and random sessions each use a trading day selected from the local dataset. Fixed sessions use a custom time window, while random sessions run from 09:30 to 16:00 New York time (ET).
3. Select a standard or Micro contract for ES, NQ, or GC, and set the commission per contract per side. The contract specification is fixed when the session is created.
4. Select **Create and Start** to enter the trading workspace. Continuous sessions can be archived using **End Session** at the top of the chart. Single-day sessions settle automatically at the end of the trading window and can also be settled early. Each backtest has its own account and drawings, and unfinished sessions resume from their saved replay cursor. The dashboard lists individual backtests, with a **Review** shortcut to the most recently reviewed session report.

## Daily Challenges and Leaderboards

The **Daily Challenge** card on the dashboard opens the daily challenge. A new challenge is issued at 00:00 Beijing time, with all users replaying the same historical trading day from 09:30 to 16:00 ET. When a result is submitted, the client sends its `attemptId` and execution history. The server validates the result against the standard one-minute market data before recording its R-multiple on the daily, weekly, and all-time leaderboards. Daily and weekly ranking periods use Beijing time.

- Each daily challenge may be started once per day. Repeated submissions on the same day are evaluated using the first valid result.
- Account authentication, daily challenge selection, and leaderboards require the online authentication service. Historical replay, simulated trading, and PF evaluations remain available in offline local mode.

## Prop Firm Evaluations

Open **PF Exam** from the dashboard or use the **PF** button in the trading workspace. Practice can begin on a random trading day, within a selected date range, or from the current replay position. Standard and Micro contracts for ES, NQ, and GC are supported.

The evaluation begins with a simulated $50,000 account and applies local rules covering profit targets, consistency, trailing drawdown, and maximum contract size. Progress is saved when leaving an evaluation. Completed evaluation results can also be reviewed.

## Trading Workspace and Review

| Feature | How to use it |
| --- | --- |
| Replay | Advance or rewind candle by candle at speeds from 0.25× to 16×. Press `Space` to play or pause, `←` / `→` to step, and `R` to return to the start. A Vela-style loading animation appears while market data loads. |
| Charts and drawing tools | Chart tabs support layouts with one to four charts. Each chart can display a different timeframe, and secondary charts can display different instruments. Vela's native toolbar provides drawing tools such as trendlines. Press `Esc` to cancel a drawing or close a panel. |
| Indicators | The library organizes 107 native Vela indicators into trend and moving averages, oscillators, volatility and channels, volume and money flow, and market structure and key levels. LuxAlgo SMC, ICT Concepts, ICT Unicorn Model, local extensions, and custom Pine indicators are also available. Native indicators support parameter settings, favorites, and indicator templates. |
| Simulated trading | Supports market, limit, stop, stop-limit, and bracket orders. Every entry order requires a valid stop-loss price, which can be set while confirming the order on the chart. |
| Sessions and statistics | The dashboard summarizes the latest backtest, cumulative net P&L, equity curve, and all backtest sessions. Session management is available from the dashboard. |
| Review reports | View trade details, equity curves, a trading calendar, MAE/MFE metrics, and P&L reconciliation using Journal Core. Reports support saved notes, individual session deletion, JSON and CSV export, printing, and saving as PDF. The **Exam Statistics** control in PF charts opens the live evaluation report. |
| Data migration | Export configuration JSON and market data in `.ttdata` format from the dashboard's **Data** page. Configuration includes session records and screenshot indexes. Original screenshots must be backed up separately. |

The Pine editor also provides a dedicated **Strategy Backtest** feature for running `strategy()` scripts over a historical date range and saving the results for comparison. It supports standard and Micro contract specifications for ES, NQ and GC, cross-symbol and multi-timeframe requests (including weekly, monthly and nested requests), minute and actual Tick execution, and PF 50K simulation with shared manual exam rules. New archives retain source, configuration, engine version, data descriptors and individual trades.

The **Courses / Knowledge Base** page provides a local structured course reader with Markdown lessons, extracted charts, search, lesson progress, bookmarks and related indicators. Built-in courses are available in Chinese and English, including a study edition of *Trading Hub 3.0 — Identify Liquidity or Become Liquidity* covering SMC structure, liquidity, order blocks, FVG, POI, multi-timeframe entries and risk management, and an ICT course based on Inner Circle Trader tutorials covering market structure, Two Candle CRT and Candle Range Theory.

The **Factor Lab** page searches factor formulas on local market data: 12 technical features and 12 StackVM operators, random/genetic search, train/validation splits, fees and slippage, drawdown and minimum-trade filters, a leaderboard, equity curves and saved experiments. Any candidate can be converted into a Pine `strategy()` and launched in the existing strategy backtest. It runs entirely offline without external APIs or PyTorch.

The native chart preview supports local market data, charting, and basic replay. Order placement, PF evaluations, and session management are available in the full trading workspace. [Open the native chart preview](http://127.0.0.1:8733/app/native-workspace.html)

## Current Limitations

- When a random starting point lands on the first candle after a market closure, a standard date jump may occasionally display a single candle.
- Long one-minute backtests support up to 12,000,000 candles with continuous strategy state and a 65,536-bar retained history window. The local ES 2007–2026 archive (6,926,401 bars) completed a full run. Actual tick execution requires matching imported Tick CSV data and supports chart periods up to one hour. Missing or inconsistent data stops the run. Verify strategies that explicitly enable `barmerge.lookahead_on` for look-ahead bias.
- Market data coverage and volume-based indicators depend on the imported ES, NQ, and GC datasets.

## Development and Testing

The source distribution includes prebuilt bundles. Install Node.js dependencies when changing dependencies or rebuilding bundles. The following commands cover core behavior, reference checks, futures calculations, and Journal reconciliation.

```powershell
npm ci
npm run test:unit
node tools/check_refs.mjs
node --test tools/test_i18n.mjs tools/test_course.mjs
node --test tools/test_futures_backtest.mjs tools/test_report_journal.mjs tools/test_prop_firm_controller.mjs
python -m unittest tools/test_serve_download_phase.py
```

Browser workflow tests require Chrome and the Python `websockets` package.

```powershell
python tools/test_prop_firm_store_browser.py --app
python tools/test_prop_firm_store_browser.py --dashboard
python tools/test_prop_firm_store_browser.py --audit-period
python tools/test_native_workspace_browser.py --ui
```

Build commands for the charting, UI, standalone preview, and Journal bundles are defined in [package.json](package.json). See [packaging/build.sh](packaging/build.sh) and the [release history](docs/RELEASES.md) for Windows packaging instructions.

## Documentation and License

- See the [user manual](docs/MANUAL.md) for operating instructions, data formats, and migration procedures. Some screenshots and runtime notes from older versions are retained as historical references.
- See the [Vela migration notes](docs/VELA-REMAINING.md) and [Pine porting notes](docs/PINE-LUXALGO-PORT.md) for compatibility details.
- The project is licensed under Apache 2.0. Third-party components and sample scripts include their respective licenses and attributions. [LICENSE](LICENSE) · [NOTICE](NOTICE.md) · [Vela NOTICE](Vela-NOTICE.txt)

## Community and Contributing

- Contribution guide and local development/testing instructions: [CONTRIBUTING.md](CONTRIBUTING.md)
- Code of Conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- Security vulnerability reporting: [SECURITY.md](SECURITY.md)
- Accessibility statement and feedback: [ACCESSIBILITY.md](ACCESSIBILITY.md)
- Bug reports and feature requests: use the repository's GitHub Issue templates
