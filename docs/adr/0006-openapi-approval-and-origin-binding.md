# ADR-0006: OpenAPI operation approval and origin binding

- Status: Accepted
- Date: 2026-12-05

## Context

OpenAPI smoke (SPEC §9.4) turns every parameter-free or example-filled GET operation of a document into an `api_get` spec. A GET can still have side effects in a poorly designed API, and the document is untrusted input that may point at other hosts. Phase 4 had to settle several things the specification left open:

- The DSL's `api_get` step has no origin field, and adding one would change the shared TestSpec contract (ADR-0003) and every stored spec.
- Kept specs run again in later runs, possibly against a different service, so the origin cannot be an implicit run property.
- The approval question must reach the desktop app, the CLI and MCP, which have different (or no) interactive channels.
- A document can try to redirect discovery or an operation to another host.

## Decision

- **Origin binding through `schemaRef`.** Each `api_get` spec carries `schemaRef = "<service origin>#/paths/<path>/get/responses/<code>"`. Before every execution the runner reads the origin and the operation from it, requires the origin to be in the run's `OriginSet` and, for an attached or reused service, the operation to be in the current approval; otherwise the spec is `skipped` with the reason. Slug and step identity include the origin, so the same operation on another origin is a separate spec rather than a duplicate. The `servers` field of the document is ignored. The runner needs the run's parsed document to validate the body; without it a kept spec is skipped as `document_unavailable`.
- **No redirects.** Document discovery and `api_get` requests go through `SafeHttpClient` without following redirects, with identity encoding. A redirect status is the result; the target is never contacted.
- **Approval is per project and origin**, stored in `openapi_approvals`. A managed launch of a trusted workspace runs every eligible GET without a question. For an attached or reused service the run sends the checklist (method, path, operationId, pre-checked when parameterless) as a `log` event carrying `openapiApproval`, while browser tests continue, and the front end answers with `engine.run.openapiApproval.answer`. Keys outside the pending checklist are rejected. No new event type was added, because that would need a `run_events` CHECK migration.
- **Unanswered means not called.** The question is withdrawn when nothing else is pending (after a 2 s grace for locating documents); the operations are skipped and the next run asks again.
- **Front ends.** The desktop dialog answers the request. The CLI asks in a TTY and otherwise honours `--approve-openapi "GET /path"` (repeatable) and `--approve-openapi-all-parameterless`; `--yes` does not imply either. MCP never waits: with no stored approval the operations are skipped (SPEC §4.8).
- **Settings can only revoke.** `engine.openapi.approvals.set` may reduce an existing approval to a subset, and `engine.openapi.approvals.clear` forgets an origin. Granting an operation outside a run's question is not possible.
- **Export refuses schema-bound `api_get`.** `verdict export` skips such specs, because the exported file cannot carry the schema and a status-only check would pass a body that violates it.

## Consequences

- No change to the TestSpec DSL or the shared package for the origin; kept `api_get` specs need no extra stored field.
- The origin lives in a string that must be parsed defensively; the runner rejects kept paths that disagree with the approved operation, and paths that URL parsing would normalise to another path.
- A CI or MCP user must pass approvals explicitly (CLI flags) or have approved once in the desktop app; otherwise attached services get no OpenAPI coverage and the run says so.
- Documents that rely on a redirect to reach the real API are not followed; this is deliberate.
- The UI checklist shows operationId and a generic "uses example or default values" note, because the wire entry carries no summary or concrete values.
