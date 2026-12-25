# Contributing to TraderTrain

Thanks for your interest in improving TraderTrain. This project is a local-first
trading simulator built with native ES modules, Vela charts, and a small
Python/Node toolchain. Contributions of bug reports, documentation, tests,
translations, and focused code changes are welcome.

## Before You Start

- Read [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- For security vulnerabilities, follow [SECURITY.md](SECURITY.md) instead of
  opening a public issue.
- Search existing issues and discussions first to avoid duplicates.
- Keep changes focused. Small pull requests are easier to review and safer to
  release.

## Development Setup

Requirements:

- Node.js (for tests, linting, and building vendor bundles)
- Python 3 (for the local static server and helper scripts)
- Chrome or Edge on Windows (for browser-based testing)

```powershell
npm install
.\start.bat
```

Or start only the local server:

```powershell
python tools/serve.py --port 8733 --root .
```

Open `http://127.0.0.1:8733/` with the same browser profile, address, and port
when testing local data persistence. Do not commit browser profiles, local
market data, logs, or credentials.

## Project Layout

| Path | Purpose |
| --- | --- |
| `app/` | Browser application, including pages, native ES modules, styles, and course content |
| `app/src/` | UI, charting, replay, trading, backtest, archive, factor lab, and i18n modules |
| `app/courses/` | Local course index and Markdown lessons |
| `server/` | Optional local/server-side APIs |
| `tools/` | Tests, reference checks, build scripts, and local helpers |
| `docs/` | Design notes, manuals, screenshots, and release documentation |
| `packaging/` | Windows packaging and release scripts |

## Coding Guidelines

- Keep the browser app framework-free unless a change explicitly requires a
  dependency. Prefer native ES modules.
- Do not commit generated vendor bundles or release artifacts unless the change
  is specifically a release/build update.
- Keep user-visible text localizable. Add matching `zh-CN` and `en-US` keys in
  `app/src/i18n/zh-CN.js` and `app/src/i18n/en-US.js`; use `t()` / `data-i18n`
  and keep stored stable identifiers unchanged.
- Escape untrusted or stored text before inserting it into HTML templates.
  Prefer `textContent` when building DOM nodes.
- Preserve local-first behavior and existing IndexedDB data compatibility.
- Avoid adding telemetry or network calls by default.

## Testing and Checks

Run the checks relevant to your change before opening a pull request:

```powershell
npm run lint
npm run test:i18n
npm run test:factor-lab
npm run test:course
npm run test:pine-backtest
node tools/check_refs.mjs
```

Unit tests can also be invoked directly with `node --test`. Browser tests and
selftests may require local fixture data or a running local server; document any
manual steps in your pull request.

## Pull Requests

- Fork the repository and create a topic branch from `vela` (or the current
  default branch for the change you are targeting).
- Use clear commit messages, for example `fix: ...`, `feat: ...`, `test: ...`,
  or `docs: ...`.
- Describe the problem, the approach, and any user-visible impact.
- Include or update tests where practical.
- Add screenshots for UI changes, using sample data only.
- Complete the pull request template, including the testing checklist.
- Keep unrelated refactors out of bug-fix pull requests.

## Reporting Bugs and Requesting Features

Use the GitHub issue templates in `.github/ISSUE_TEMPLATE/` and include:

- Operating system, browser version, app version/commit, and launch mode
  (portable, installer, or local server)
- Exact steps to reproduce
- Expected and actual behavior
- Relevant logs or screenshots, with personal data removed
- Whether the issue is reproducible with sample data

For accessibility barriers, see [ACCESSIBILITY.md](ACCESSIBILITY.md).

## Data and Privacy

TraderTrain stores accounts, drawings, trades, and evaluations locally in the
browser. Never attach private trading data, account exports, browser profiles,
signing certificates, API keys, or production server configuration to issues or
pull requests. Use synthetic fixtures or minimally redacted sample data.
