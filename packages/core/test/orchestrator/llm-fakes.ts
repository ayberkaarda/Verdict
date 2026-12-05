// Helpers for LLM pipeline tests: a recorded-format Ollama mock (NDJSON frames as Ollama sends
// them) that answers calibration, plan and generate calls by their system prompt, and an LLM stage
// over in-memory profiles and consents.
import type { ServerResponse } from 'node:http';
import { Calibrator, MemoryCalibrationCache } from '../../src/ai/calibrator.js';
import type { CapabilityTable } from '../../src/ai/capabilities.js';
import { SessionConsents, type CloudConsentCheck } from '../../src/ai/consent.js';
import type { ResolvedApiKey } from '../../src/ai/profiles/keys.js';
import type { ProviderProfile, RoleAssignments } from '../../src/ai/profiles/types.js';
import {
  createLlmStage,
  type LlmStage,
  type LlmStageOptions,
} from '../../src/orchestrator/index.js';
import {
  replay,
  type MockHandler,
  type MockServer,
  type RecordedRequest,
} from '../ai/providers/mock-server.js';

export const MODEL = 'qwen2.5-coder:7b';

const CREATED = '2026-12-01T10:00:00.000Z';

/** One NDJSON content frame as Ollama streams it. */
export function contentFrame(content: string): string {
  return `${JSON.stringify({ model: MODEL, created_at: CREATED, message: { role: 'assistant', content }, done: false })}\n`;
}

/** The final NDJSON frame with Ollama's counters (`eval_duration` in ns). */
export function doneFrame(evalCount = 500, evalDurationNs = 1_000_000_000): string {
  return `${JSON.stringify({
    model: MODEL,
    created_at: CREATED,
    message: { role: 'assistant', content: '' },
    done: true,
    done_reason: 'stop',
    prompt_eval_count: 400,
    eval_count: evalCount,
    eval_duration: evalDurationNs,
  })}\n`;
}

/** Splits text into content frames of `size` characters. */
export function contentFrames(text: string, size = 40): string[] {
  const frames: string[] = [];
  for (let i = 0; i < text.length; i += size) frames.push(contentFrame(text.slice(i, i + size)));
  return frames;
}

export interface SpecInput {
  readonly slug: string;
  readonly title: string;
  readonly path: string;
  readonly heading?: string;
  readonly requiresAuth?: boolean;
}

/** A generated spec in the LLM-facing shape. */
export function specJson({ slug, title, path, heading, requiresAuth }: SpecInput): string {
  return JSON.stringify({
    slug,
    title,
    category: 'navigation',
    priority: 'p1',
    requiresAuth: requiresAuth ?? false,
    steps: [
      { action: 'goto', path },
      { action: 'expect_visible', target: { by: 'role', role: 'heading', name: heading ?? title } },
    ],
  });
}

export const SPECS: readonly SpecInput[] = [
  { slug: 'home-heading', title: 'Home page shows its heading', path: '/' },
  { slug: 'about-team', title: 'About page lists the team', path: '/about' },
  { slug: 'contact-form', title: 'Contact form is reachable', path: '/contact' },
];

/** Frames of a generate answer for raw elements: the opening, one per element, the close. */
export function elementFrames(elements: readonly string[]): string[] {
  return [
    contentFrame('{"specs":['),
    ...elements.map((element, index) => contentFrame(`${index === 0 ? '' : ','}${element}`)),
    contentFrame(']}'),
  ];
}

/** Frames of a generate answer: one frame for the opening, one per spec, one for the close. */
export function batchFrames(specs: readonly SpecInput[]): string[] {
  const frames = [contentFrame('{"specs":[')];
  specs.forEach((spec, index) => {
    frames.push(contentFrame(`${index === 0 ? '' : ','}${specJson(spec)}`));
  });
  frames.push(contentFrame(']}'));
  return frames;
}

export const PLAN_TEXT = JSON.stringify({
  tests: [
    {
      title: 'Home page shows its heading',
      category: 'navigation',
      priority: 'p1',
      entryPath: '/',
      goal: 'The home page renders its main heading',
      requiresAuth: false,
    },
  ],
});

export const CALIBRATION_TEXT = JSON.stringify({
  numbers: Array.from({ length: 40 }, (_, i) => i + 1),
});

export type CallKind = 'warmup' | 'calibrate' | 'plan' | 'generate' | 'adapt' | 'analyze';

/** Which call a recorded Ollama `/api/chat` request is. */
export function callKind(request: RecordedRequest): CallKind {
  const body = JSON.parse(request.body) as { messages?: { role: string; content: string }[] };
  const messages = body.messages ?? [];
  if (messages.length === 0) return 'warmup';
  const system = messages.find((message) => message.role === 'system')?.content ?? '';
  if (system.includes('Answer with JSON only')) return 'calibrate';
  if (system.includes('Plan functional browser tests')) return 'plan';
  if (system.includes('Diagnose one failed browser test')) return 'analyze';
  if (system.includes('Extend an existing browser test run')) return 'adapt';
  return 'generate';
}

export function streamOf(
  frames: readonly string[],
  options: Omit<Parameters<typeof replay>[0], 'frames' | 'contentType'> = {},
): MockHandler {
  return replay({ contentType: 'application/x-ndjson', frames, ...options });
}

export const ndjsonDone = (text: string): MockHandler =>
  streamOf([...contentFrames(text), doneFrame()]);

export interface LlmScript {
  readonly calibrate?: MockHandler[];
  readonly plan?: MockHandler[];
  readonly generate?: MockHandler[];
  readonly analyze?: MockHandler[];
  /** ADAPTING requests (Standard and Deep runs); none scripted answers 500. */
  readonly adapt?: MockHandler[];
}

/** Routes `POST /api/chat` by call kind; each kind answers from its own queue. */
export function routeOllama(server: MockServer, script: LlmScript): void {
  const queues: Record<CallKind, MockHandler[]> = {
    warmup: [],
    calibrate: [...(script.calibrate ?? [ndjsonDone(CALIBRATION_TEXT)])],
    plan: [...(script.plan ?? [ndjsonDone(PLAN_TEXT)])],
    generate: [...(script.generate ?? [streamOf([...batchFrames(SPECS), doneFrame()])])],
    analyze: [...(script.analyze ?? [])],
    adapt: [...(script.adapt ?? [])],
  };
  // The local model list (the gate may read it to classify cloud-backed models).
  server.route('GET /api/tags', (_request: RecordedRequest, res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: [{ name: MODEL, model: MODEL, size: 4_683_087_332 }] }));
  });
  server.route('POST /api/chat', (request: RecordedRequest, res: ServerResponse) => {
    const kind = callKind(request);
    if (kind === 'warmup') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ model: MODEL, created_at: CREATED, done: true, done_reason: 'load' }),
      );
      return;
    }
    const handler = queues[kind].shift();
    if (handler === undefined) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"no scripted answer"}');
      return;
    }
    return handler(request, res);
  });
}

/** The inference requests the mock received, by kind. */
export function inferenceKinds(server: MockServer): CallKind[] {
  return server.requests
    .filter((request) => request.method === 'POST' && request.url.startsWith('/api/chat'))
    .map(callKind)
    .filter((kind) => kind !== 'warmup');
}

export function localOllama(baseUrl: string): ProviderProfile {
  return {
    id: 'ollama',
    label: 'Ollama (local)',
    kind: 'ollama',
    adapter: 'ollama',
    baseUrl,
    builtIn: true,
    apiKeyRef: null,
    apiKeyEnv: null,
  };
}

export const CLOUD_ANTHROPIC: ProviderProfile = {
  id: 'anthropic',
  label: 'Anthropic',
  kind: 'anthropic',
  adapter: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  builtIn: true,
  apiKeyRef: null,
  apiKeyEnv: { name: 'ANTHROPIC_API_KEY', origin: 'https://api.anthropic.com:443' },
};

export interface TestStageOptions {
  readonly profiles: readonly ProviderProfile[];
  readonly roles: RoleAssignments;
  readonly consents?: CloudConsentCheck;
  readonly keys?: Readonly<Record<string, ResolvedApiKey>>;
  readonly calibrator?: Calibrator;
  readonly transport?: LlmStageOptions['transport'];
  readonly capabilities?: CapabilityTable;
}

export function testCalibrator(): Calibrator {
  return new Calibrator({ cache: new MemoryCalibrationCache(), machineId: 'test-machine' });
}

export function testLlmStage(options: TestStageOptions): LlmStage {
  return createLlmStage({
    profiles: {
      get: (id) => options.profiles.find((profile) => profile.id === id),
      roles: () => options.roles,
    },
    consents: options.consents ?? new SessionConsents([]),
    resolveKey: (profile) => Promise.resolve(options.keys?.[profile.id] ?? null),
    calibrator: options.calibrator ?? testCalibrator(),
    ...(options.transport === undefined ? {} : { transport: options.transport }),
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
  });
}
