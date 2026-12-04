export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

export interface ProjectFiles {
  /** Paths are absolute and use the platform's separators. */
  readFile(path: string): Promise<string>;
  /** Returns immediate entry names. Missing paths and files may report normal I/O errors. */
  listDir(path: string): Promise<string[]>;
}

export interface LaunchService {
  name: string;
  cwd: string;
  command: { pm: PackageManager; verb: 'run' | 'start' | 'dev'; script?: string };
  expectedPort?: number;
  /** Where launch planning found the expected port, or 'none' when it could not infer one. */
  expectedPortSource?: 'flag' | 'script-env' | 'config' | 'dotenv' | 'source' | 'framework-default' | 'none';
  healthPath: string;
  servesHtml: boolean;
}

export interface LaunchPlan {
  kind: 'single' | 'root-script' | 'multi';
  services: LaunchService[];
  entryService: string;
}

export interface RouteEntry {
  path: string;
  source:
    | 'nextjs-app'
    | 'nextjs-pages'
    | 'react-router'
    | 'vue-router'
    | 'express'
    | 'fastify'
    | 'nestjs'
    | 'hono'
    | 'laravel'
    | 'rails';
  /** Path relative to the analyzed root, with forward slashes. */
  file: string;
  line: number;
  method?: string;
}

export interface ProjectAnalysis {
  root: string;
  packageManager: PackageManager;
  frameworks: string[];
  /** Package directories relative to root, with forward slashes. */
  workspaces: string[];
  hasAuth: boolean;
  demoCredentialHints: string[];
  routes: RouteEntry[];
  openApiCandidates: string[];
  fingerprint: string;
}
