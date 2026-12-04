// Errors raised by the policy layer (SPEC §4.4). Each refusal carries a stable code so callers can
// map it to a user-facing message without parsing text.

export type PolicyViolationCode =
  | 'invalid_path'
  | 'outside_workspace'
  | 'not_a_file'
  | 'not_a_directory'
  | 'file_swapped'
  | 'file_too_large'
  | 'workspace_untrusted'
  | 'invalid_command'
  | 'invalid_script_name'
  | 'script_not_found'
  | 'script_declined'
  | 'unsafe_shim_path'
  | 'package_manager_not_found';

export class PolicyViolationError extends Error {
  override readonly name = 'PolicyViolationError';
  readonly code: PolicyViolationCode;

  constructor(code: PolicyViolationCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

export function isPolicyViolation(
  error: unknown,
  code?: PolicyViolationCode,
): error is PolicyViolationError {
  return error instanceof PolicyViolationError && (code === undefined || error.code === code);
}
