import { basename, join } from 'node:path';
import { isReadme, htmlFrameworks, type PackageSnapshot, type ProjectSnapshot } from './snapshot.js';
import type { LaunchPlan, LaunchService, ProjectAnalysis, RouteEntry } from './types.js';
import { launchScript } from './workspace-detector.js';

const launchPlans = new WeakMap<ProjectAnalysis, LaunchPlan>();
const scriptName = /^[A-Za-z0-9_:][\w:.-]{0,99}$/;
const healthPaths = ['/health', '/healthz', '/api/health', '/ready', '/readyz'];

function readmeScript(pkg: PackageSnapshot): string | undefined {
  for (const file of [...pkg.files.keys()].sort()) {
    if (!isReadme(file)) continue;
    const text = pkg.files.get(file) ?? '';
    for (const match of text.matchAll(/\b(?:npm\s+run|pnpm(?:\s+run)?|yarn(?:\s+run)?|bun\s+run)\s+([\w:.-]+)(?=[\s`]|$)/g)) {
      const script = match[1];
      if (script && scriptName.test(script) && pkg.scripts.has(script) && /^(?:dev|start|serve)(?:[:._-]|$)/.test(script)) return script;
    }
  }
  return undefined;
}

function port(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  return Number.isInteger(number) && number > 0 && number <= 65535 ? number : undefined;
}

function scriptPort(command: string): number | undefined {
  return port(/(?:^|\s)(?:--port(?:=|\s+)|-p\s+)["']?(\d{1,5})(?=["'\s;&|]|$)/.exec(command)?.[1]) ??
    port(/(?:^|\s)PORT\s*=\s*["']?(\d{1,5})(?=["'\s;&|]|$)/.exec(command)?.[1]);
}

function expectedPort(pkg: PackageSnapshot, command: string): number | undefined {
  const wired = scriptPort(command);
  if (wired !== undefined) return wired;
  for (const name of ['.env.development.local', '.env.local', '.env.development', '.env']) {
    const configured = port(/^\s*(?:export\s+)?PORT\s*=\s*["']?(\d{1,5})["']?\s*(?:#.*)?$/m.exec(pkg.files.get(name) ?? '')?.[1]);
    if (configured !== undefined) return configured;
  }
  for (const file of [...pkg.files.keys()].sort()) {
    if (!/^(?:vite|nuxt|astro|vue)\.config\./.test(file)) continue;
    const configured = port(/\b(?:server|devServer)\s*:\s*\{[^}]*\bport\s*:\s*(\d{1,5})\b/.exec(pkg.files.get(file) ?? '')?.[1]);
    if (configured !== undefined) return configured;
  }
  // The invoked JS entry point may configure its own listening port.
  const entry = /(?:^|\s)["']?((?:\.\/)?[\w./-]+\.[cm]?[jt]s)(?=["'\s;&|]|$)/.exec(command)?.[1];
  if (entry) {
    const source = pkg.files.get(entry.replace(/^\.\//, '')) ?? '';
    const literal = /\.listen\s*\(\s*(?:\{\s*port\s*:\s*)?(\d{1,5})\b/.exec(source)?.[1];
    const fallback = /\bprocess\.env\.PORT\s*(?:\?\?|\|\|)\s*["']?(\d{1,5})\b/.exec(source)?.[1];
    const configured = port(literal ?? fallback);
    if (configured !== undefined) return configured;
  }
  if (pkg.frameworks.has('nextjs') && /\bnext\s+(?:dev|start)\b/.test(command)) return 3000;
  if (pkg.frameworks.has('vite') && /(?:^|\s)vite(?:\s|$)/.test(command)) return /\bvite\s+preview\b/.test(command) ? 4173 : 5173;
  if (pkg.frameworks.has('react-scripts') && /\breact-scripts\s+start\b/.test(command)) return 3000;
  return port(/^\s*PORT\s*=\s*["']?(\d{1,5})["']?\s*(?:#.*)?$/m.exec(pkg.files.get('.env.example') ?? '')?.[1]);
}

function detectedHealth(routes: RouteEntry[], directory: string, workspaces: string[]): string {
  return healthPaths.find((path) => routes.some((route) => {
    if (route.path !== path || (route.method !== undefined && route.method !== 'GET')) return false;
    if (directory !== '') return route.file.startsWith(`${directory}/`);
    return !workspaces.some((workspace) => route.file.startsWith(`${workspace}/`));
  })) ?? '/';
}

function makeService(
  pkg: PackageSnapshot,
  directory: string,
  snapshot: ProjectSnapshot,
  routes: RouteEntry[],
  script = launchScript(pkg) ?? (directory === '' ? readmeScript(pkg) : undefined),
): LaunchService | undefined {
  if (script === undefined) return undefined;
  const command = pkg.scripts.get(script);
  if (command === undefined) return undefined;
  const cwd = join(snapshot.root, directory);
  const servesHtml = [...pkg.frameworks].some((framework) => htmlFrameworks.has(framework));
  const service: LaunchService = {
    name: pkg.name ?? (directory || basename(snapshot.root) || 'app'),
    cwd,
    command: script === 'start' ? { pm: snapshot.workspace.packageManager, verb: 'start' } :
      { pm: snapshot.workspace.packageManager, verb: 'run', script },
    healthPath: servesHtml ? '/' : detectedHealth(routes, directory, snapshot.workspace.workspaces),
    servesHtml,
  };
  const expected = expectedPort(pkg, command);
  if (expected !== undefined) service.expectedPort = expected;
  return service;
}

export function recordLaunchPlan(analysis: ProjectAnalysis, snapshot: ProjectSnapshot): void {
  const root = snapshot.packages.get('');
  const rootService = root && makeService(root, '', snapshot, analysis.routes);
  const launchScripts = snapshot.workspace.launchScripts;
  const children: LaunchService[] = [];
  for (const [directory, pkg] of snapshot.packages) {
    if (directory === '') continue;
    const script = launchScripts?.get(directory);
    if (launchScripts ? script === undefined : pkg.frameworkDependencies.size === 0) continue;
    const service = makeService(pkg, directory, snapshot, analysis.routes, script);
    if (service) children.push(service);
  }

  if (snapshot.workspace.kind === 'root-script' && rootService) {
    const entry = children.find((service) => service.servesHtml) ?? children[0];
    if (entry) {
      rootService.servesHtml = entry.servesHtml;
      rootService.healthPath = entry.healthPath;
      if (entry.expectedPort === undefined) delete rootService.expectedPort;
      else rootService.expectedPort = entry.expectedPort;
    }
    launchPlans.set(analysis, { kind: 'root-script', services: [rootService], entryService: rootService.name });
    return;
  }

  const services = [...children];
  if (!launchScripts && rootService && (services.length === 0 || root.frameworkDependencies.size > 0)) services.unshift(rootService);
  const names = new Set<string>();
  for (const service of services) {
    const base = service.name;
    for (let suffix = 2; names.has(service.name); suffix += 1) service.name = `${base}-${String(suffix)}`;
    names.add(service.name);
  }
  const entry = services.find((service) => service.servesHtml) ?? services[0];
  launchPlans.set(analysis, { kind: services.length > 1 ? 'multi' : 'single', services, entryService: entry?.name ?? '' });
}

/** Plans launch for an analysis returned by analyzeProject. */
export function planLaunch(analysis: ProjectAnalysis): LaunchPlan {
  const plan = launchPlans.get(analysis);
  if (!plan) throw new Error('Launch planning requires the result of analyzeProject');
  return structuredClone(plan);
}
