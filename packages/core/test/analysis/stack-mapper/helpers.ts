import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { PathPolicy } from '../../../src/policy/path-policy.js';

// Shared helpers for the StackMapper tests: a temporary workspace (with a sibling folder outside
// it), a real TS → JS compilation with a source map, and position lookup in generated text.

export interface TempWorkspace {
  /** Workspace root (canonical). */
  readonly root: string;
  /** A directory next to the workspace, outside it. */
  readonly outside: string;
  readonly policy: PathPolicy;
  write(relative: string, content: string): string;
  cleanup(): void;
}

export async function createWorkspace(): Promise<TempWorkspace> {
  const base = mkdtempSync(path.join(tmpdir(), 'verdict-stack-'));
  const root = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  const policy = await PathPolicy.create(root);
  return {
    root: policy.root,
    outside,
    policy,
    write(relative, content) {
      const target = path.resolve(policy.root, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
      return target;
    },
    cleanup() {
      rmSync(base, { recursive: true, force: true });
    },
  };
}

export interface RawSourceMap {
  version: 3;
  file?: string;
  sourceRoot?: string;
  sources: string[];
  sourcesContent?: string[];
  names: string[];
  mappings: string;
}

/** Compiles TypeScript to JavaScript with a source map; the `sourceMappingURL` comment is removed. */
export function compileTs(source: string, fileName = 'app.ts'): { js: string; map: RawSourceMap } {
  const output = ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      sourceMap: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  });
  if (output.sourceMapText === undefined) throw new Error('No source map emitted');
  const js = output.outputText.replace(/\/\/# sourceMappingURL=.*\s*$/, '');
  return { js, map: JSON.parse(output.sourceMapText) as RawSourceMap };
}

/** 1-based position of the first occurrence of `needle`. */
export function positionOf(text: string, needle: string): { line: number; column: number } {
  const index = text.indexOf(needle);
  if (index < 0) throw new Error(`${needle} not found`);
  const before = text.slice(0, index).split('\n');
  return { line: before.length, column: (before.at(-1)?.length ?? 0) + 1 };
}

export const APP_TS = [
  'export function render(count: number): string {',
  '  const label: string = `count ${String(count)}`;',
  '  return label;',
  '}',
  '',
  'export function explode(value: number): never {',
  '  const doubled: number = value * 2;',
  "  throw new Error('exploded ' + String(doubled));",
  '}',
  '',
].join('\n');

export const identity = (text: string): string => text;
