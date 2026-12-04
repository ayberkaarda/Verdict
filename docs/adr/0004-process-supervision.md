# ADR-0004: Process supervision scoped to observed descendants

- Status: Accepted (amended 2026-12-04 for [ADR-0005](0005-tauri-shell-node-sidecar.md))
- Date: 2026-12-04

## Context

Managed launch starts the project's dev servers through a package manager (SPEC §4.5). Those commands spawn their own children: the package manager starts a shell or `node`, which starts a bundler, which may start workers or a second server. Cancel must stop all of them within 2 s and must not leave ports occupied, otherwise the next run fails with `EADDRINUSE`.

The usual tools do not give a hard guarantee:

- `taskkill /pid <pid> /T /F` walks the tree from the given PID at the moment it runs. A descendant whose parent already exited is re-parented away from that tree and is not reached.
- On Linux, signalling a process group misses any descendant that called `setsid` or moved to another group.
- Inspecting the original PID's tree after teardown can falsely pass for the same reason: the survivor is no longer in that tree.

The robust mechanisms are a Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and an owned Linux cgroup (killed with `cgroup.kill`). Node has no built-in API for either. Using them from the engine would need a native addon or a helper executable, and on Linux a delegated cgroup subtree, which desktop sessions do not always provide.

The engine runs in three front ends ([ADR-0001](0001-monorepo-core-package.md)): the desktop sidecar, the CLI and the MCP server. Since [ADR-0005](0005-tauri-shell-node-sidecar.md), the desktop sidecar has a native parent, the Rust shell, which can provide these mechanisms from outside the engine. The CLI and MCP server do not.

## Decision

Verdict's guarantee is narrowed to what it can check: **every process Verdict started, and every descendant it observed while the run was active**.

- Ownership is recorded from creation: the spawned PID plus its start time.
- A `ProcessTracker` samples the descendant tree every 500 ms during the run and adds new descendants (PID plus start time) to the owned set. Ownership survives the parent's exit.
- Teardown kills each owned root's tree (`taskkill /T /F` on Windows, `SIGTERM` then `SIGKILL` to owned process groups on Linux), then kills every owned PID that is still alive individually.
- PID reuse: identity is checked **before** signalling, not only afterwards. Direct children are signalled through their `ChildProcess` handle; any other PID or group is signalled only if its start time (a group's leader's) is re-read immediately before the signal and matches the recorded value. If ownership cannot be established, the PID is not signalled and is reported as a possible survivor. The remaining window between that check and the signal is milliseconds, against PID reuse that needs the process to exit and its number to be reassigned.
- Verification checks each owned PID independently (alive and same start time) and checks that each owned port is free. Survivors are reported, never ignored.
- Services Verdict did not start (attach mode, reused listeners) are never owned and never killed.

The test that locks this in starts a child that starts a listening grandchild, waits at least 1 s (two sampling intervals) so the tracker observes the grandchild, and then exits; it cancels the run and asserts that the grandchild's PID and port are gone. A descendant that detaches within one sampling interval is outside the guarantee (below) and is not tested.

This descendant tracking stays in core and is used by every front end: it is what makes **cancel** and end-of-run teardown work while the engine is alive.

**Desktop: containment by the shell.** In the desktop app, the Rust shell adds a second layer that does not depend on sampling (ADR-0005, SPEC §4.5): on Windows the sidecar runs in a kill-on-close Job Object that all its descendants inherit; on Linux the sidecar gets `PR_SET_PDEATHSIG` (with a parent-PID recheck) and its own process group, and the shell kills that group when the sidecar exits. On Windows this layer covers what tracking cannot: a crash of the engine or of the app, and descendants that detach between two samples. On Linux it covers only descendants that stay in the sidecar's process group.

## Consequences

- The cancel guarantee in SPEC §3.1 and the Phase 1 acceptance criterion are stated in terms of observed descendants, for every front end.
- **Residual limits.**
  - CLI and MCP runs: a descendant that starts and detaches between two samples can be missed, and nothing contains the engine's descendants if the engine process itself is killed. This is accepted for a tool whose usual children are dev servers and bundlers that live for the whole run.
  - Desktop on Windows: none for processes created through the engine's own process tree; the Job Object terminates them when the app exits for any reason. Processes started indirectly through other OS services (a scheduled task, a service the project registers) are outside any tree and outside the guarantee.
  - Desktop on Linux: descendants that left the sidecar's process group (project services run in their own groups) are stopped only by the engine's teardown, so they can survive a sidecar crash. If the shell exits without cleanup (`SIGKILL`, crash), `PR_SET_PDEATHSIG` stops the sidecar alone and any descendant can survive. The shell deliberately does not act as a subreaper, because it could not tell adopted engine processes from unrelated ones.
- Sampling costs a little CPU during a run; on Windows one long-lived query process is used instead of spawning a new one per sample.
- **Follow-up.** If the evaluation harness or users report leaked processes from CLI runs or from the desktop app on Linux, an owned cgroup where delegation is available (Linux) and a small helper that gives CLI runs a kill-on-close Job Object (Windows) are the next step. That change gets its own ADR, because it adds a native or helper binary to the CLI packaging.
