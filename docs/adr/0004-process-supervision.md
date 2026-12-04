# ADR-0004: Process supervision scoped to observed descendants

- Status: Accepted
- Date: 2026-12-04

## Context

Managed launch starts the project's dev servers through a package manager (SPEC §4.5). Those commands spawn their own children: the package manager starts a shell or `node`, which starts a bundler, which may start workers or a second server. Cancel must stop all of them within 2 s and must not leave ports occupied, otherwise the next run fails with `EADDRINUSE`.

The usual tools do not give a hard guarantee:

- `taskkill /pid <pid> /T /F` walks the tree from the given PID at the moment it runs. A descendant whose parent already exited is re-parented away from that tree and is not reached.
- On Linux, signalling a process group misses any descendant that called `setsid` or moved to another group.
- Inspecting the original PID's tree after teardown can falsely pass for the same reason: the survivor is no longer in that tree.

The robust mechanisms are a Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and an owned Linux cgroup (killed with `cgroup.kill`). Node has no built-in API for either. Using them would need a native addon (with the ABI concerns of [ADR-0002](0002-sqlite-driver-abi.md)) or a helper executable, and on Linux a delegated cgroup subtree, which desktop sessions do not always provide.

## Decision

Verdict's guarantee is narrowed to what it can check: **every process Verdict started, and every descendant it observed while the run was active**.

- Ownership is recorded from creation: the spawned PID plus its start time.
- A `ProcessTracker` samples the descendant tree every 500 ms during the run and adds new descendants (PID plus start time) to the owned set. Ownership survives the parent's exit.
- Teardown kills each owned root's tree (`taskkill /T /F` on Windows, `SIGTERM` then `SIGKILL` to owned process groups on Linux), then kills every owned PID that is still alive individually.
- PID reuse: identity is checked **before** signalling, not only afterwards. Direct children are signalled through their `ChildProcess` handle; any other PID or group is signalled only if its start time (a group's leader's) is re-read immediately before the signal and matches the recorded value. If ownership cannot be established, the PID is not signalled and is reported as a possible survivor. The remaining window between that check and the signal is milliseconds, against PID reuse that needs the process to exit and its number to be reassigned.
- Verification checks each owned PID independently (alive and same start time) and checks that each owned port is free. Survivors are reported, never ignored.
- Services Verdict did not start (attach mode, reused listeners) are never owned and never killed.

The test that locks this in starts a child that starts a listening grandchild, waits at least 1 s (two sampling intervals) so the tracker observes the grandchild, and then exits; it cancels the run and asserts that the grandchild's PID and port are gone. A descendant that detaches within one sampling interval is outside the guarantee (below) and is not tested.

## Consequences

- The cancel guarantee in SPEC §3.1 and the Phase 1 acceptance criterion are stated in these terms.
- A descendant that starts and detaches between two samples can be missed. This is accepted for a desktop tool whose usual children are dev servers and bundlers that live for the whole run.
- Sampling costs a little CPU during a run; on Windows one long-lived query process is used instead of spawning a new one per sample.
- **Follow-up.** If the evaluation harness or users report leaked processes, a small helper that assigns launched processes to a kill-on-close Job Object (Windows) and an owned cgroup where delegation is available (Linux) is the next step. That change gets its own ADR, because it adds a native or helper binary to packaging.
