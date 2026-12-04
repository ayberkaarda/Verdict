import { configPort, entryPort, parsePort, type PortSetting } from './ast-ports.js';
import type { PackageSnapshot } from './snapshot.js';
import type { LaunchService } from './types.js';
import { scriptEntries } from './workspace-detector.js';

type PortSource = NonNullable<LaunchService['expectedPortSource']>;
type PortDetection = Pick<LaunchService, 'expectedPort'> & { expectedPortSource: PortSource };

function flagPort(command: string): number | undefined {
  for (const match of command.matchAll(/(?:^|[\s;&|"'])(?:--port(?:=|\s+)|-p\s+)(["']?)(\d+)\1(?=[\s;&|"']|$)/g)) {
    const port = parsePort(match[2]);
    if (port !== undefined) return port;
  }
  return undefined;
}

function scriptEnvPort(command: string, configEnv: string | undefined, sourceEnv: string | undefined): number | undefined {
  const defaults = new Map<string, number>();
  const fallback = /\$\{([A-Za-z_]\w*):?-(\d+)\}/g;
  for (const match of command.matchAll(fallback)) {
    const port = parsePort(match[2]);
    if (match[1] !== undefined && port !== undefined) defaults.set(match[1], port);
  }
  const assignments = new Map<string, number>();
  for (const match of command.matchAll(/(?:^|[\s;&|"'])([A-Za-z_]\w*)\s*=\s*(["']?)(\d+)\2(?=[\s;&|"']|$)/g)) {
    const port = parsePort(match[3]);
    if (match[1] !== undefined && port !== undefined) assignments.set(match[1], port);
  }
  for (const match of command.matchAll(/(?:^|[\s;&|"'])(?:--port(?:=|\s+)|-p\s+)"?\$\{([A-Za-z_]\w*):?-(\d+)\}/g)) {
    const port = parsePort(match[2]);
    if (match[1] !== undefined && port !== undefined) return assignments.get(match[1]) ?? port;
  }
  for (const env of [configEnv, sourceEnv, 'PORT']) {
    if (env === undefined) continue;
    const port = assignments.get(env) ?? defaults.get(env);
    if (port !== undefined) return port;
  }
  for (const [env, port] of defaults) {
    if (env.endsWith('_PORT')) return assignments.get(env) ?? port;
  }
  return undefined;
}

function frameworkConfig(pkg: PackageSnapshot, command: string): PortSetting | undefined {
  const invoked = /(?:^|[\s;&|"'])(vite|nuxt|astro|vue-cli-service|next|react-scripts)(?=[\s;&|"']|$)/.exec(command)?.[1];
  const framework = invoked === 'vue-cli-service' ? 'vue' : invoked;
  for (const file of [...pkg.files.keys()].sort()) {
    const configured = /^(vite|nuxt|astro|vue)\.config\./.exec(file)?.[1];
    if (configured === undefined || (framework !== undefined && configured !== framework)) continue;
    const content = pkg.files.get(file);
    if (content === undefined) continue;
    const sections = configured === 'vite' ? [/\bvite\s+preview\b/.test(command) ? 'preview' : 'server'] : ['server', 'devServer'];
    const setting = configPort(file, content, sections);
    if (setting !== undefined) return setting;
  }
  return undefined;
}

function dotenvPort(pkg: PackageSnapshot): number | undefined {
  for (const file of ['.env.development.local', '.env.local', '.env.development', '.env']) {
    const content = pkg.files.get(file) ?? '';
    const port = parsePort(/^[ \t]*(?:export[ \t]+)?PORT[ \t]*=[ \t]*(["']?)(\d+)\1[ \t]*(?:#.*)?\r?$/m.exec(content)?.[2]);
    if (port !== undefined) return port;
  }
  return undefined;
}

function entrySource(pkg: PackageSnapshot, command: string): PortSetting | undefined {
  for (const entry of scriptEntries(command)) {
    const content = pkg.files.get(entry);
    if (content === undefined) continue;
    const setting = entryPort(entry, content, pkg.frameworks.has('nextjs'));
    if (setting !== undefined) return setting;
  }
  return undefined;
}

export function expectedPort(pkg: PackageSnapshot, command: string): PortDetection {
  const flag = flagPort(command);
  if (flag !== undefined) return { expectedPort: flag, expectedPortSource: 'flag' };
  const config = frameworkConfig(pkg, command);
  const source = entrySource(pkg, command);
  const env = scriptEnvPort(command, config?.env, source?.env);
  if (env !== undefined) return { expectedPort: env, expectedPortSource: 'script-env' };
  if (config?.port !== undefined) return { expectedPort: config.port, expectedPortSource: 'config' };
  const dotenv = dotenvPort(pkg);
  if (dotenv !== undefined) return { expectedPort: dotenv, expectedPortSource: 'dotenv' };
  if (source?.port !== undefined) return { expectedPort: source.port, expectedPortSource: 'source' };
  if (pkg.frameworks.has('vite') && /(?:^|\s)vite(?:\s|$)/.test(command)) {
    const vitePreview = /\bvite\s+preview\b/.test(command);
    return { expectedPort: vitePreview ? 4173 : 5173, expectedPortSource: 'framework-default' };
  }
  if ((pkg.frameworks.has('nextjs') && /\bnext\s+(?:dev|start)\b/.test(command)) ||
      (pkg.frameworks.has('react-scripts') && /\breact-scripts\s+start\b/.test(command))) {
    return { expectedPort: 3000, expectedPortSource: 'framework-default' };
  }
  return { expectedPortSource: 'none' };
}
