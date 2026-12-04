# ADR-0003: The LLM produces a declarative TestSpec DSL, not code

- Status: Accepted
- Date: 2026-12-04

## Context

Verdict asks a local language model to propose end-to-end tests for an arbitrary project. The obvious approach is to let the model write Playwright code and run it. That raises three problems:

- **Safety.** Generated code runs with the user's privileges. Page content and project files that reach the model can carry prompt injection, so executing model output means executing attacker-influenced code.
- **Reliability.** Small local models often produce code that does not compile, uses non-existent APIs, or reaches for brittle CSS selectors. Each such error costs a retry, and the speed budget allows very few LLM calls.
- **Traceability.** Free-form code is hard to validate, deduplicate, heal, diff between runs or report step by step.

## Decision

The model's only test output is a `TestSpec` document validated by a Zod schema (SPEC §5):

- A closed set of step actions (`goto`, `click`, `fill`, `select`, `press`, `wait_for_url`, `expect_*`).
- Locators restricted to role, label, placeholder, text and test id; no CSS or XPath.
- URL patterns in a small grammar defined in SPEC §5.1: literal segments, `*` for exactly one segment, an optional trailing `/**`, and a query string that is either ignored or compared literally. No regular expressions and no glob library. Glob libraries compile patterns to backtracking regular expressions, so a length limit on the pattern alone does not bound matching time. The in-house matcher compares segment by segment in time linear in pattern plus candidate length, both of which are length-bounded, and a worst-case timing test locks this in.
- Observation assertions (`expect_document_status`, `expect_no_page_errors`, `expect_no_console_errors`, `expect_no_server_errors`) evaluated over listeners installed before navigation, so smoke checks are deterministic.
- Length limits on every string field.

A deterministic `SpecRunner` interprets specs with Playwright. The model's output is never `eval`ed or spawned. Navigation targets are relative paths (network-path references such as `//host` are rejected by the schema) resolved against the app origin; the **resolved** origin is checked by `NetworkPolicy` against the run's verified origins.

The same schema, converted with `z.toJSONSchema()`, constrains generation through the provider's structured-output feature. Malformed output is rejected before execution.

## Consequences

- Model output can be validated, deduplicated, streamed element by element, stored as regression memory, healed deterministically and exported to `.spec.ts` (`SpecExporter`).
- URL patterns are less expressive than globs (no partial-segment wildcards, no alternation). Patterns the model produces outside the grammar are rejected by validation, like any other malformed step.
- Tests are limited to what the DSL can express. Complex flows (drag and drop, file upload, iframes) need explicit DSL extensions, each with its own validation, instead of arbitrary code.
- Internal producers such as `OpenApiSpecFactory` may use actions (`api_get`) that the LLM-facing schema does not expose.
