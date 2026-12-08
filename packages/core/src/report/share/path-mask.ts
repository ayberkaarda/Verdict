// Local path masking for shared reports (SPEC §9.8: a shared report carries no local absolute
// paths). Known roots (home, temp, app data, every workspace the engine knows) are masked
// literally wherever they appear; drive-letter, UNC, file-URL and common system paths are masked
// by pattern as a fallback. App routes (`/settings/billing`) and URL paths stay readable.

export const PATH_MASK = '[REDACTED:path]';

/** Characters that never belong to a path token (quotes, markup, line breaks). */
const HARD_STOP = String.raw`\r\n"'<>|?*\x60`;
/** Characters that end the last component of an unquoted path. */
const SOFT_STOP = String.raw`\s"'<>|?*\x60,;:()\[\]{}`;
/**
 * The rest of an unquoted path after its root: it may contain spaces up to its last separator
 * (Windows profile and project names often do), then one last component. A colon, a semicolon
 * or a space followed by a separator ends it, so a `:line:col` suffix, a following URL or a
 * following app route (` /settings`) is not swallowed.
 */
const PATH_CHAR = String.raw`(?:[^${HARD_STOP}:;\s]|[ \t](?![\\/\s]))`;
const PATH_REST = String.raw`(?:${PATH_CHAR}*[\\/])?[^${SOFT_STOP}]*`;

/** Slash-rooted prefixes that are system locations, not app routes (case-sensitive). */
const POSIX_PREFIXES = [
  'home',
  'Users',
  'root',
  'tmp',
  'var',
  'etc',
  'opt',
  'mnt',
  'media',
  'private',
  'srv',
  'usr',
  'Volumes',
  'run',
  'proc',
  'workspace',
  'workspaces',
];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const DRIVE_PATH = String.raw`[a-zA-Z]:[\\/]${PATH_REST}`;
const UNC_PATH = String.raw`\\\\[^\\/${SOFT_STOP}]+[\\/]${PATH_REST}`;
const FILE_URL = String.raw`[fF][iI][lL][eE]:[\\/]*(?:[a-zA-Z]:[\\/]?)?${PATH_REST}`;
const POSIX_PATH = String.raw`(?<![\p{L}\p{N}_.~/\\:@-])/(?:${POSIX_PREFIXES.join('|')})(?=/)${PATH_REST}`;
/** Any other URL: its path is kept, its userinfo and path-looking query values are not. */
const URL = String.raw`[a-zA-Z][a-zA-Z0-9+.-]*://[^\s"'<>\x60]+`;

const QUOTED_PATH = new RegExp(
  String.raw`(["'\x60])(?:[fF][iI][lL][eE]:|[a-zA-Z]:[\\/]|\\\\|/(?:${POSIX_PREFIXES.join('|')})/)(?:(?!\1)[^\r\n])*\1`,
  'gu',
);
// File URLs and paths come before other URLs, and a drive path is masked whatever precedes it.
const PATTERN = new RegExp(`(${FILE_URL})|(${URL})|${DRIVE_PATH}|${UNC_PATH}|${POSIX_PATH}`, 'gu');

function maskUrl(url: string): string {
  // Dev servers may expose their local paths under /@fs/.
  return url
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, '$1')
    .replace(/\/@fs\/[^?#]*/i, `/${PATH_MASK}`)
    .replace(
      /([?&#][^?&#=]+?=)(?:(?:file|[a-z])(?::|%3a))?(?:[/\\]|%2f|%5c)[^&#]*/gi,
      `$1${PATH_MASK}`,
    );
}

/** Each root in both separator styles, without a trailing separator; filesystem roots dropped. */
function rootVariants(roots: readonly string[]): string[] {
  const variants = new Set<string>();
  for (const raw of roots) {
    const root = raw.trim().replace(/[\\/]+$/, '');
    // `/`, `C:` and one-segment POSIX roots (`/app`) would mask app routes and unrelated text;
    // the pattern pass still masks drive-letter and system paths.
    if (root.length < 3 || !/[\\/]/.test(root)) continue;
    if (root.startsWith('/') && root.split('/').filter(Boolean).length < 2) continue;
    variants.add(root);
    variants.add(root.replaceAll('\\', '/'));
    variants.add(root.replaceAll('/', '\\'));
  }
  // Longest first, so a workspace below the home folder is masked as a whole.
  return [...variants].sort((left, right) => right.length - left.length);
}

/** A function that masks every local path in a string; `roots` are masked literally. */
export function createPathMasker(roots: readonly string[]): (text: string) => string {
  const variants = rootVariants(roots);
  const literal =
    variants.length === 0
      ? undefined
      : new RegExp(
          // A root matches only as a whole component, and takes the rest of its path with it.
          `(?:${variants.map(escapeRegExp).join('|')})(?![^\\\\/${SOFT_STOP}])(?:[\\\\/]${PATH_REST})?`,
          'giu',
        );
  return (text: string): string => {
    let result = literal === undefined ? text : text.replace(literal, PATH_MASK);
    result = result.replace(
      QUOTED_PATH,
      (_match: string, quote: string) => `${quote}${PATH_MASK}${quote}`,
    );
    return result.replace(PATTERN, (token: string, fileUrl?: string, url?: string) => {
      if (fileUrl === undefined && url !== undefined) return maskUrl(url);
      return PATH_MASK;
    });
  };
}
