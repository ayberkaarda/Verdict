// Project-derived text (file names, advisory titles, verifier rationale, script bodies) reaches a
// terminal and MCP clients. Terminal controls (C0, DEL, C1) and Unicode directional or line
// separator controls are shown as visible escapes instead: deleting them would change what the
// text says (`a\nb` would read `ab`), keeping them lets a project redraw or reorder the output.

// eslint-disable-next-line no-control-regex -- these are the controls the output must neutralise
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u206f]/g;

const NAMED: Readonly<Record<string, string>> = { '\n': '\\n', '\t': '\\t', '\r': '\\r' };

/**
 * `text` with every control shown as an escape (`\n`, `\t`, `\r`, `\u001b`, `\u202e`). With
 * `multiline`, newlines and tabs are kept as they are.
 */
export function displayText(text: string, multiline = false): string {
  return text.replace(CONTROLS, (char) => {
    if (multiline && (char === '\n' || char === '\t')) return char;
    return NAMED[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
}
