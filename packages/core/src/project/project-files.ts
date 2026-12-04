import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectFiles } from './types.js';

export const defaultFiles: ProjectFiles = {
  readFile: (path) => readFile(path, 'utf8'),
  async listDir(path) {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() || entry.isFile()).map((entry) => entry.name);
  },
};

function isMissing(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  return (
    error.code === 'ENOENT' ||
    error.code === 'ENOTDIR' ||
    error.code === 'EISDIR' ||
    error.code === 'not_a_file' ||
    error.code === 'not_a_directory'
  );
}

export async function readOptional(deps: ProjectFiles, path: string): Promise<string | undefined> {
  try {
    return await deps.readFile(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
    return undefined;
  }
}

const ignored = new Set(['node_modules', 'dist', 'build', 'coverage', 'vendor', 'target']);

export async function listEntries(
  deps: ProjectFiles,
  root: string,
  relative: string,
): Promise<string[]> {
  try {
    const entries = await deps.listDir(join(root, relative));
    return [...new Set(entries)]
      .filter(
        (name) =>
          name !== '' &&
          name !== '.' &&
          name !== '..' &&
          !/[\\/:]/.test(name) &&
          !name.includes('\0') &&
          !ignored.has(name) &&
          (!name.startsWith('.') || /^(?:\.env(?:\.|$)|\.npmrc$|\.yarnrc(?:\.|$))/.test(name)),
      )
      .sort();
  } catch (error) {
    if (relative === '' || !isMissing(error)) throw error;
    return [];
  }
}

export function relativeJoin(directory: string, name: string): string {
  return directory === '' ? name : `${directory}/${name}`;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
  } catch {
    return undefined;
  }
}
