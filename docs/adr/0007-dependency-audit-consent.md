# ADR-0007: Dependency audit consent

- Status: Accepted
- Date: 2026-12-07

## Context

Phase 5 adds a dependency audit to Standard and Deep runs. The package manager sends dependency names and versions from the lockfile to a registry. Projects may use private registries, so consent must identify the destination, and the audit must not silently contact a different registry when configuration cannot be interpreted.

The static scanner is local and read-only. Dependency audit is a separate, optional operation: its failure or absence must not make the scanner incomplete or lower the score.

## Decision

Dependency audit is off by default. The user grants consent before a run for a canonical project and an exact registry destination origin. Desktop consent is given in Dashboard or Settings. The CLI may use `--allow-audit-registry <origin>` for the current session alongside stored consents; MCP uses stored consents and a launch flag. Consent is never accepted as a tool argument, and a run never pauses to ask for it. Consents are stored under `security.auditConsents` and can be revoked.

Before each audit, Verdict resolves the registry in this order: environment, project `.npmrc`, user `~/.npmrc`, then the package manager default. The user file is read-only, capped at 256 KB, and only its registry key is used. Registry values are literal: `$`, user information, query strings or fragments make the destination unresolved. Registry settings in a parent `.npmrc`, global npmrc, or `pnpm-workspace.yaml` also make it unresolved. Bind addresses are refused. Yarn Classic is supported only with its default registry; Yarn Berry and bun are reported as unsupported.

The audit runs only in a trusted workspace through `CommandPolicy.prepareAudit`, which prepares the fixed `<pm> audit --json` command. Trust and consent are checked again immediately before spawn. The child receives an allowlisted environment with the resolved registry pinned, provider keys and `VERDICT_*` variables removed, `NODE_OPTIONS` removed, update checks and Corepack downloads disabled. Package-manager versions selected by the project are refused. The audit has a 60 second timeout, capped output, redacted stderr, and process-tree termination on cancellation. A failed or skipped audit does not lower the score; parsed advisories become deterministic security findings.

## Alternatives considered

- **No audit.** This avoids registry traffic but omits useful deterministic dependency advisories.
- **Always-on audit.** Rejected because the package and version list leaves the user's machine on every run without an explicit choice.
- **Consent per registry only.** Rejected because consent for one registry would be too broad across projects; consent is scoped to both the canonical project and exact destination origin.
- **Run the audit through an egress proxy.** This would allow Verdict to inspect and restrict package-manager network traffic, but adds a proxy service and operational complexity to every supported host. It is not part of this phase.

## Consequences

- A project can use audit findings without changing the existing default of local-only scanning.
- A changed registry requires fresh consent, and unresolved configuration fails closed as `not_run`.
- Package-manager audit behavior remains constrained to a fixed command, trusted workspaces, a pinned registry and a reduced child environment.

## Residual risk

Verdict pins the registry where audit requests start and strips the child environment, but cannot see or block an HTTP redirect or other requests the package manager makes on its own (for example scoped metadata) without an egress proxy. The builtin npmrc inside the npm installation is not inspected.
