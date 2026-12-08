# ADR-0009: No in-app accounts; the OS user is the boundary

- **Status:** Accepted
- **Date:** 2026-12-07

## Context

Verdict is a local-first desktop application and CLI. Its data is local to the user's machine, and secrets are stored in the operating-system keyring. In-app accounts and admin roles would imply a separation of users and privileges that the local application cannot enforce against processes running as the same OS user. Phase 7 needs a clear record of trust and consent decisions, and a safe way to share reports, without introducing a false account boundary.

## Decision

The operating-system user account is Verdict's security and privacy boundary. Verdict stores its data in that user's app data directory and secrets in the OS keyring. There are no in-app accounts or admin roles.

Phase 7 adds an append-only trust and consent history for trust grants and revocations, cloud consent, audit consent, MCP approvals and probe authorisations. Each record contains the time, decision and target, and contains no secrets. Settings displays this history read-only.

Report sharing is read-only and redacted. Verdict can create an HTML report and JSON bundle; it never shares raw logs or evidence files.

Multi-user, team and server modes are out of scope. A role system is appropriate only with a shared server mode, designed after Phase 7, with server-side authorization, SSO/OIDC, TLS, tenant isolation and auditing.

## Alternatives considered

- **Local accounts with passwords:** rejected because they do not create a real boundary against the same OS user and would give a false sense of security.
- **A role system without a server:** rejected because roles cannot provide meaningful separation in a local app where users share the OS account's access.

## Consequences

- Anyone with access to the OS user account has full access to that user's Verdict data and secrets.
- Users must protect their OS account. Shared machines need separate OS user accounts for separate Verdict data and privacy boundaries.
- Trust and consent decisions can be reviewed in Settings, but the history cannot be edited there.
- Shared reports contain only redacted report data in HTML and JSON; raw logs and evidence files remain local.
- Teams needing shared access or role-based authorization must wait for a separately designed server mode.

## Residual risks

- Malware or another person running as the same OS user can access the user's Verdict data and use available secrets through the same account.
- A redacted report can still disclose information contained in its permitted report fields; users should review it before sharing.
