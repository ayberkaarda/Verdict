# Provider probe results

`pnpm probe:providers` writes one `<YYYY-MM-DD>.json` file per day here (a second run on the same
day replaces it). Each file lists, per configured local server, the model used, the server
version where the server reports one, whether the strict JSON schema was accepted without a
fallback, whether the planner and generator answers validated against their Zod schemas, whether
token usage arrived in the stream, and short redacted errors. The JSON files stay local and are
not committed.
