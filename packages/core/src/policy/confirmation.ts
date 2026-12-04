// User confirmations the policy layer and the launcher need (SPEC §3.4, §4.4). Front ends implement
// the port: the desktop app shows a dialog, the CLI asks in a TTY or refuses, MCP uses elicitation.

export type ConfirmationRequest =
  | {
      /** A script whose body contains a highlighted marker (`rm`, `curl`, `sudo`, `|`, `;`, `&&`). */
      readonly kind: 'risky-script';
      readonly cwd: string;
      readonly script: string;
      readonly body: string;
      readonly markers: readonly string[];
    }
  | {
      /** Something Verdict cannot identify already listens on a service's expected port. */
      readonly kind: 'reuse-listener';
      readonly service: string;
      readonly port: number;
      readonly pid: number | undefined;
    };

export interface ConfirmationPort {
  /** Resolves `true` only if the user explicitly agreed. */
  confirm(request: ConfirmationRequest): Promise<boolean>;
}

/** A port that declines everything; the safe default for non-interactive callers. */
export const declineAll: ConfirmationPort = {
  confirm: () => Promise.resolve(false),
};
