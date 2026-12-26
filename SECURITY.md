# Security Policy

## Supported Versions

Security fixes are applied to the `vela` branch and the latest published
Windows release (`0.3.x`, currently `0.3.22`). Older releases and unmaintained
forks may not receive fixes.

## Reporting a Vulnerability

Please report security issues privately and do not open a public issue with
exploit details.

Preferred channels:

1. **GitHub Security Advisory**: use the repository's **Security → Report a
   vulnerability** flow, if available.
2. **Email**: `359632954@qq.com` with the subject `[TraderTrain Security]`.

Please include, when possible:

- A short description of the issue and its impact
- Affected version, commit, branch, and launch mode (portable, installer, or
  local server)
- Steps to reproduce or a minimal proof of concept
- Relevant logs, screenshots, or network traces with secrets removed
- Whether the issue requires local access, a malicious file, or a remote
  attacker

Do not include real account credentials, signing certificates, API keys, or
other users' private data.

## What to Expect

- Acknowledgement of your report, typically within 3 business days
- An initial assessment and next-step plan, typically within 7 business days
- Coordinated disclosure after a fix or mitigation is available
- Credit in the release notes if you want it and it is appropriate to do so

## Scope

In scope:

- Browser application code in `app/` (for example: unsafe HTML rendering, script
  injection, data exfiltration, authentication or authorization flaws)
- Local server and API behavior in `server/`
- Update manifest, installer, and code-signing verification logic in
  `packaging/` and release scripts
- Daily challenge, leaderboard, account, and license-related client/server
  interactions in this repository

Out of scope:

- Vulnerabilities in third-party dependencies (report them upstream; notify us
  as well if TraderTrain's usage makes the impact worse)
- Issues that require an attacker to already control the user's browser,
  operating system, local network, or local data directory
- Denial-of-service, brute-force, or social-engineering reports without a
  concrete security impact
- Public disclosure before a fix or coordinated release

## Safe Harbor

We welcome good-faith security research. Do not access other users' data,
disrupt services, modify production data, or publicly disclose details before a
fix is available. If you are unsure whether an action is safe, contact us first.
