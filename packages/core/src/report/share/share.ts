import { Buffer } from 'node:buffer';
import { constants, type BigIntStats } from 'node:fs';
import { access, lstat, mkdir, open, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  HistoryIdSchema,
  type ParamsOf,
  type ReportShareFile,
  type ReportShareResult,
} from '@verdict/shared';
import type { DatabaseService } from '../../db/database.js';
import { PathPolicy, realpathNative } from '../../policy/path-policy.js';
import { buildSharedReport, type SharedReportOptions } from './document.js';
import { renderSharedReport } from './html.js';

export type ReportShareParams = ParamsOf<'engine.runs.share'>;

export interface ReportShareDeps extends SharedReportOptions {
  /** App data and evidence root. Defaults to the directory of the on-disk database. */
  readonly dataDir?: string | undefined;
}

interface CheckedDirectory {
  readonly path: string;
  readonly stat: BigIntStats;
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

function sameEntry(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function checkDirectory(directory: string): Promise<CheckedDirectory> {
  const stat = await lstat(directory, { bigint: true });
  if (!stat.isDirectory() || path.relative(directory, await realpathNative(directory)) !== '') {
    throw new Error('Report directory is redirected or is not a directory');
  }
  return { path: directory, stat };
}

async function verifyDirectory(checked: CheckedDirectory): Promise<void> {
  const current = await checkDirectory(checked.path);
  if (!sameEntry(checked.stat, current.stat)) throw new Error('Report directory changed');
}

async function validateDestination(
  destination: string,
  dataDir: string | undefined,
): Promise<CheckedDirectory> {
  if (
    !path.isAbsolute(destination) ||
    destination.includes('\0') ||
    (process.platform === 'win32' && !/^[a-z]:[/\\]/i.test(destination))
  ) {
    throw new Error('Report destination must be an absolute local path');
  }

  // Check components before PathPolicy canonicalises the path. This also rejects a link in an
  // input such as link/../folder before normalisation drops that component.
  let current = path.parse(destination).root;
  const components = destination
    .slice(current.length)
    .split(process.platform === 'win32' ? /[/\\]+/ : /\/+/);
  for (const component of components) {
    if (component === '') continue;
    current = path.join(current, component);
    if (!(await lstat(current)).isDirectory()) throw new Error('Invalid report destination');
  }
  const checked = await checkDirectory(current);
  const policy = await PathPolicy.create(current);
  const canonical = await policy.resolveDirectory(current);
  if (path.relative(current, canonical) !== '') {
    throw new Error('Report destination was redirected');
  }

  if (dataDir !== undefined) {
    const protectedRoot = await realpathNative(path.resolve(dataDir)).catch((error: unknown) => {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw error;
    });
    if (protectedRoot !== undefined) {
      const relative = path.relative(protectedRoot, canonical);
      if (
        relative === '' ||
        (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
      ) {
        throw new Error('Report destination is inside the app data directory');
      }
    }
  }
  await access(canonical, constants.W_OK);
  const verified = { path: canonical, stat: checked.stat };
  await verifyDirectory(verified);
  return verified;
}

/** Highest `-n` suffix tried before giving up (one `mkdir` per existing folder). */
const MAX_SUFFIX = 1_000;

async function reserveDirectory(parent: CheckedDirectory, runId: string): Promise<string> {
  const base = `verdict-report-${runId}`;
  for (let suffix = 0; suffix <= MAX_SUFFIX; suffix += 1) {
    await verifyDirectory(parent);
    const directory = path.join(parent.path, suffix === 0 ? base : `${base}-${String(suffix)}`);
    try {
      await mkdir(directory, { mode: 0o700 });
      return directory;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
  }
  throw new Error('Too many shared reports of this run in the destination');
}

async function writeBundleFile(
  directory: CheckedDirectory,
  name: ReportShareFile['name'],
  content: string,
  ownedFiles: Map<string, BigIntStats>,
): Promise<ReportShareFile> {
  await verifyDirectory(directory);
  const filePath = path.join(directory.path, name);
  const handle = await open(filePath, 'wx', 0o600);
  try {
    const opened = await handle.stat({ bigint: true });
    ownedFiles.set(filePath, opened);
    await verifyDirectory(directory);
    const entry = await lstat(filePath, { bigint: true });
    if (!entry.isFile() || !sameEntry(opened, entry)) throw new Error('Report file was redirected');
    await handle.writeFile(content, 'utf8');
  } finally {
    await handle.close();
  }
  return { name, path: filePath, bytes: Buffer.byteLength(content, 'utf8') };
}

async function discardBundle(
  directory: CheckedDirectory,
  ownedFiles: Map<string, BigIntStats>,
): Promise<void> {
  await verifyDirectory(directory);
  await Promise.allSettled(
    [...ownedFiles].map(async ([file, opened]) => {
      const current = await lstat(file, { bigint: true });
      if (current.isFile() && sameEntry(opened, current)) await unlink(file);
    }),
  );
  await verifyDirectory(directory);
  await rmdir(directory.path);
}

/** Build a share bundle from history without writing to the database or exporting evidence. */
export async function shareRunReport(
  db: DatabaseService,
  params: ReportShareParams,
  deps: ReportShareDeps,
): Promise<ReportShareResult> {
  const notFound = { ok: false, code: 'not_found', message: 'Run not found.' } as const;
  const invalidDestination = {
    ok: false,
    code: 'invalid_destination',
    message:
      'Choose an existing, writable local directory outside Verdict app data, without links or junctions.',
  } as const;
  const writeFailed = {
    ok: false,
    code: 'write_failed',
    message: 'Could not write the shared report.',
  } as const;

  if (!HistoryIdSchema.safeParse(params.runId).success) return notFound;
  try {
    const report = buildSharedReport(db, params.runId, deps);
    if (report === null) return notFound;
    const html = renderSharedReport(report);
    const json = `${JSON.stringify(report, null, 2)}\n`;
    const dataDir =
      deps.dataDir ?? (db.filePath === ':memory:' ? undefined : path.dirname(db.filePath));
    let parent: CheckedDirectory;
    try {
      parent = await validateDestination(params.destination, dataDir);
    } catch {
      return invalidDestination;
    }
    let directoryPath: string;
    try {
      directoryPath = await reserveDirectory(parent, params.runId);
    } catch (error) {
      const code = errorCode(error);
      return code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
        ? invalidDestination
        : writeFailed;
    }
    const directory = { path: directoryPath, stat: await lstat(directoryPath, { bigint: true }) };
    const ownedFiles = new Map<string, BigIntStats>();
    try {
      await verifyDirectory(parent);
      const htmlFile = await writeBundleFile(directory, 'report.html', html, ownedFiles);
      const jsonFile = await writeBundleFile(directory, 'report.json', json, ownedFiles);
      return { ok: true, directory: directory.path, files: [htmlFile, jsonFile] };
    } catch {
      await discardBundle(directory, ownedFiles).catch(() => undefined);
      return writeFailed;
    }
  } catch {
    return writeFailed;
  }
}
