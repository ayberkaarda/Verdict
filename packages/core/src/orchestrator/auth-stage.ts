// The login page a front end gives for a run (the CLI's `--login-spec <path>`), checked before the
// run starts (SPEC §3.3).
import { LoginSpecFileSchema, type LoginSpecInput } from '../auth/bootstrap.js';

export type LoginSpecParse =
  | { readonly ok: true; readonly spec: LoginSpecInput }
  | { readonly ok: false; readonly message: string };

/** Validates a login spec document; a refusal names the fields, never their values. */
export function parseLoginSpec(value: unknown): LoginSpecParse {
  const parsed = LoginSpecFileSchema.safeParse(value);
  if (parsed.success) return { ok: true, spec: parsed.data };
  const fields = new Set(
    parsed.error.issues.map((issue) =>
      issue.path.length === 0 ? '(document)' : issue.path.map(String).join('.'),
    ),
  );
  return { ok: false, message: `invalid or unknown field(s): ${[...fields].join(', ')}` };
}
