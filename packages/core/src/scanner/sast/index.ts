import { posix } from 'node:path';
import type { DirectoryEntry, PathPolicy } from '../../policy/path-policy.js';
import { CandidateBuffer, MAX_SAST_SECRETS, registerSecret } from '../limits.js';
import type { SastInput, SastLimits, SastResult } from '../types.js';
import type { SourceFile } from './rules.js';
import { createScannerWorker } from './worker-client.js';

/** Default walk limits (SPEC §4.7). */
export const SAST_LIMITS: SastLimits = Object.freeze({
  maxFiles: 10_000,
  maxTotalBytes: 64 * 1024 * 1024,
  maxFileBytes: 1024 * 1024,
  maxDepth: 20,
  ignoreDirs: Object.freeze([
    'node_modules',
    '.git',
    'dist',
    'build',
    'out',
    '.next',
    '.nuxt',
    '.svelte-kit',
    '.turbo',
    '.cache',
    '.vercel',
    'coverage',
    'vendor',
    'target',
  ]),
});

const CODE_EXTENSIONS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);
const CONFIG_EXTENSIONS = new Set(['.json', '.yml', '.yaml', '.toml', '.ini', '.properties']);
const LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'deno.lock',
  'composer.lock',
]);
const TEST_DIRS = new Set(['__tests__', 'test', 'tests', 'e2e', '__mocks__']);
const BATCH_FILES = 24;
const BATCH_BYTES = 2 * 1024 * 1024;

/** Default OpenSSH private-key file names, which have no extension. */
const KEY_FILES = new Set(['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519']);
const KEY_EXTENSIONS = new Set(['.pem', '.key', '.p8']);

function sourceKind(filename: string): SourceFile['kind'] | undefined {
  if (filename === '.env.example' || filename === 'dockerfile') return 'config';
  if (filename.startsWith('.env') || LOCKFILES.has(filename)) return undefined;
  if (KEY_FILES.has(filename)) return 'key';
  const extension = posix.extname(filename);
  if (CODE_EXTENSIONS.has(extension)) return 'code';
  if (CONFIG_EXTENSIONS.has(extension)) return 'config';
  return KEY_EXTENSIONS.has(extension) ? 'key' : undefined;
}

type SourceEntry = Omit<SourceFile, 'content'>;

async function readDirectory(
  paths: PathPolicy,
  directory: string,
): Promise<DirectoryEntry[] | null> {
  try {
    if (paths.relative(await paths.resolve(directory)) !== directory) return null;
    const entries = await paths.readDir(directory);
    if (paths.relative(await paths.resolve(directory)) !== directory) return null;
    return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return null;
  }
}

async function* eligibleFiles(
  input: SastInput,
  ignore: ReadonlySet<string>,
  maxDepth: number,
  skip: () => void,
  directory = '',
  depth = 0,
  inTestDir = false,
): AsyncGenerator<SourceEntry> {
  // A function call, so the check after each await is not narrowed away.
  const stopped = (): boolean => input.signal.aborted;
  if (stopped()) return;
  const entries = await readDirectory(input.paths, directory);
  if (entries === null) {
    skip();
    return;
  }
  for (const entry of entries) {
    if (stopped()) return;
    const name = entry.name.toLowerCase();
    const path = directory === '' ? entry.name : `${directory}/${entry.name}`;
    if (entry.kind === 'directory') {
      // Apply ignored names to children of the workspace, never to the workspace root.
      if (ignore.has(name)) continue;
      if (depth >= maxDepth) {
        skip();
        continue;
      }
      yield* eligibleFiles(
        input,
        ignore,
        maxDepth,
        skip,
        path,
        depth + 1,
        inTestDir || TEST_DIRS.has(name),
      );
    } else if (entry.kind === 'symlink') {
      // Directory entries cannot distinguish a file link from a junction without following it.
      skip();
    } else if (entry.kind === 'file') {
      const kind = sourceKind(name);
      if (kind !== undefined) {
        yield {
          path,
          kind,
          test: inTestDir || /\.(?:test|spec)\./.test(name),
          ...(name.endsWith('.min.js') ? { minified: true } : {}),
        };
      }
    }
  }
}

type ReadResult =
  { readonly kind: 'skipped' | 'bytes' } | { readonly kind: 'read'; readonly data: Buffer };

async function readSource(
  { paths, signal }: SastInput,
  path: string,
  maxFileBytes: number,
  remaining: number,
): Promise<ReadResult> {
  try {
    const file = await paths.open(path);
    try {
      if (paths.relative(file.path) !== path || file.size > maxFileBytes) {
        return { kind: 'skipped' };
      }
      if (file.size > remaining) return { kind: 'bytes' };
      // The verified size bounds the read even if the file grows while the scanner holds it open.
      const data = Buffer.alloc(file.size);
      let offset = 0;
      while (offset < data.length) {
        signal.throwIfAborted();
        const { bytesRead } = await file.handle.read(data, offset, data.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      return { kind: 'read', data: data.subarray(0, offset) };
    } finally {
      await file.handle.close();
    }
  } catch {
    return { kind: 'skipped' };
  }
}

/** Walks the project through PathPolicy and scans bounded batches in a cancellable worker. */
export async function runSast(
  input: SastInput,
): Promise<SastResult & { readonly candidateLimitHit: boolean; readonly secretLimitHit: boolean }> {
  const { signal, limits = SAST_LIMITS } = input;
  const candidates = new CandidateBuffer();
  const secretValues = new Set<string>();
  let filesScanned = 0;
  let codeFilesScanned = 0;
  // Code the rules may have missed: a link or unreadable directory (it can hide source), the depth
  // cap, or a non-test code file that was not read or not analysed. Other skipped files (an
  // oversized JSON file, a binary key) are counted but leave the result complete.
  let coverageGap = false;
  let secretLimitHit = false;
  let filesSkipped = 0;
  let filesRead = 0;
  let bytesRead = 0;
  let batchBytes = 0;
  let limitHit: SastResult['limitHit'];
  let worker: ReturnType<typeof createScannerWorker> | undefined;
  let workerFailed = false;
  const batch: SourceFile[] = [];

  const flush = async (): Promise<void> => {
    if (batch.length === 0 || signal.aborted) return;
    worker ??= createScannerWorker(signal);
    const result = await worker.scan(batch);
    for (const candidate of result.candidates) candidates.add(candidate);
    if (result.secretLimitHit) secretLimitHit = true;
    for (const value of result.secretValues) {
      if (!registerSecret(secretValues, value, MAX_SAST_SECRETS)) secretLimitHit = true;
    }
    filesScanned += result.filesScanned;
    codeFilesScanned += result.codeFilesScanned;
    if (result.codeFilesSkipped > 0) coverageGap = true;
    filesSkipped += result.filesSkipped;
    batch.length = 0;
    batchBytes = 0;
  };

  function reachedLimit(): SastResult['limitHit'] {
    if (filesRead >= limits.maxFiles) return 'files';
    if (bytesRead >= limits.maxTotalBytes) return 'bytes';
    return undefined;
  }

  try {
    const ignore = new Set(limits.ignoreDirs.map((name) => name.toLowerCase()));
    const skip = (): void => {
      filesSkipped += 1;
      coverageGap = true;
    };
    for await (const entry of eligibleFiles(input, ignore, limits.maxDepth, skip)) {
      // A cap counts as hit only when another eligible file is left over, so a project with
      // exactly `maxFiles` files (or bytes) still completes.
      limitHit = reachedLimit();
      if (limitHit !== undefined) {
        filesSkipped += 1;
        break;
      }
      const file = await readSource(
        input,
        entry.path,
        limits.maxFileBytes,
        limits.maxTotalBytes - bytesRead,
      );
      if (file.kind !== 'read') {
        filesSkipped += 1;
        // A `*.min.js` bundle too large to read counts as vendored, as it would when read.
        if (entry.kind === 'code' && !entry.test && entry.minified !== true) coverageGap = true;
        if (file.kind === 'bytes') {
          limitHit = 'bytes';
          break;
        }
        continue;
      }
      filesRead += 1;
      bytesRead += file.data.length;
      batchBytes += file.data.length;
      batch.push({ ...entry, content: file.data.toString('utf8') });
      if (signal.aborted) break;
      if (batch.length >= BATCH_FILES || batchBytes >= BATCH_BYTES) await flush();
    }
    await flush();
  } catch {
    workerFailed = !signal.aborted;
  } finally {
    await worker?.close();
    // The caller redacts these before anything leaves the run, aborted or not.
    input.registerSecrets([...secretValues]);
  }
  const aborted = signal.aborted;
  const incomplete =
    aborted ||
    workerFailed ||
    limitHit !== undefined ||
    coverageGap ||
    codeFilesScanned === 0 ||
    candidates.limitHit ||
    secretLimitHit;
  return {
    status: incomplete ? 'incomplete' : 'completed',
    filesScanned,
    filesSkipped: filesSkipped + batch.length,
    ...(limitHit === undefined ? {} : { limitHit }),
    candidates: [...candidates.values()],
    candidateLimitHit: candidates.limitHit,
    secretLimitHit,
    aborted,
  };
}
