import type {
  AiRun,
  Calibration,
  Evidence,
  Finding,
  LocatorFingerprint,
  Page,
  Project,
  Run,
  RunEventRecord,
  Setting,
  SpecRevision,
  TestResult,
  TestSpecRecord,
  VisualBaseline,
  WorkspaceTrust,
} from '@verdict/shared';

// One consistent object graph: project -> run -> page / spec -> revision -> result -> findings.

export const project: Project = {
  id: 'proj-1',
  path: '/home/dev/shop',
  name: 'shop',
  fingerprint: 'sha256:abc',
  analysis: { framework: 'next', routes: ['/', '/login'], monorepo: false },
  launchPlan: { services: [{ name: 'web', command: ['pnpm', 'dev'], port: 3000 }] },
  createdAt: 1_700_000_000_000,
  lastRunAt: null,
};

export const workspaceTrust: WorkspaceTrust = {
  id: 'trust-1',
  canonicalPath: '/home/dev/shop',
  scriptsHash: 'sha256:scripts',
  lockfileHash: null,
  trustedAt: 1_700_000_000_000,
  revokedAt: null,
};

export const run: Run = {
  id: 'run-1',
  projectId: project.id,
  target: { kind: 'managed', projectPath: project.path },
  origins: ['http://localhost:3000'],
  mode: 'quick',
  status: 'completed',
  phase: 'done',
  startedAt: 1_700_000_001_000,
  finishedAt: 1_700_000_200_000,
  partial: true,
  score: { functional: 0.5, stability: null, a11y: 0.85, overall: null },
  metrics: { totalMs: 199_000, llmCalls: 4, byPurpose: { plan: 1, generate: 1 } },
};

export const runEvent: RunEventRecord = {
  id: 1,
  runId: run.id,
  ts: 1_700_000_001_500,
  type: 'phase',
  payload: { type: 'phase', phase: 'discovering', status: 'started', elapsedMs: 0 },
};

export const page: Page = {
  id: 'page-1',
  runId: run.id,
  url: 'http://localhost:3000/login',
  documentStatus: 200,
  pageErrors: 0,
  consoleErrors: 2,
  httpErrorResponses: 1,
  transportFailures: 0,
  axeStatus: 'ok',
  axeViolations: [{ ruleId: 'color-contrast', impact: 'serious', nodes: 3 }],
  lcpMs: 812.5,
  cls: 0.02,
  ttfbMs: 41,
  screenshotPath: 'runs/run-1/pages/page-1.png',
};

export const testSpec: TestSpecRecord = {
  id: 'spec-1',
  projectId: project.id,
  slug: 'login-works',
  origin: 'llm',
  status: 'kept',
  currentRevisionId: null,
  createdRunId: run.id,
  healedCount: 1,
  pendingHeal: { step: 2, from: { role: 'button', name: 'Sign in' }, to: { testId: 'login' } },
};

export const specRevision: SpecRevision = {
  id: 'rev-1',
  specId: testSpec.id,
  revision: 1,
  spec: {
    slug: 'login-works',
    title: 'Login works',
    steps: [{ action: 'goto', path: '/login' }],
  },
  reason: 'created',
  createdRunId: run.id,
  createdAt: 1_700_000_050_000,
};

export const testResult: TestResult = {
  id: 'result-1',
  runId: run.id,
  specRevisionId: specRevision.id,
  status: 'flaky',
  attempts: 2,
  durationMs: 4200,
  failedStepIndex: null,
  errorMessage: null,
  actionHistory: [
    { step: 0, ok: true, ms: 300 },
    { step: 1, ok: true, ms: 120 },
  ],
  healed: false,
  heal: null,
};

export const locatorFingerprint: LocatorFingerprint = {
  id: 'fp-1',
  specRevisionId: specRevision.id,
  resultId: testResult.id,
  stepIndex: 1,
  fingerprint: { role: 'button', name: 'Sign in', testId: null, label: null },
  createdAt: 1_700_000_060_000,
};

export const flakyFinding: Finding = {
  id: 'finding-flaky',
  runId: run.id,
  resultId: testResult.id,
  pageId: null,
  source: 'runner',
  severity: 'low',
  confidence: 1,
  category: 'flaky',
  title: 'Login works passed only on retry',
  observations: [],
  hypothesis: 'The first attempt failed; the retry in a fresh context passed.',
  recommendation: 'Check for timing-dependent state on the login page.',
  reproductionSteps: [],
  patchDiff: null,
  patchStatus: 'none',
  files: [],
  critic: null,
  groupKey: 'flaky:spec-1',
  ruleId: null,
  target: null,
};

export const visualFinding: Finding = {
  id: 'finding-visual',
  runId: run.id,
  resultId: null,
  pageId: page.id,
  source: 'visual',
  severity: 'medium',
  confidence: 0.9,
  category: 'visual',
  title: 'Login page differs from the approved baseline',
  observations: [{ text: '4.2% of pixels changed in the header', evidenceIds: ['diff#1'] }],
  hypothesis: 'The header layout changed.',
  recommendation: 'Approve the new baseline if the change is intended.',
  reproductionSteps: ['Open /login at 1280x720'],
  patchDiff: null,
  patchStatus: 'none',
  files: [],
  critic: null,
  groupKey: 'visual:/login:1280x720',
  ruleId: null,
  target: null,
};

export const visualDiffEvidence: Evidence = {
  id: 'evidence-diff',
  runId: run.id,
  ownerKind: 'page',
  ownerId: page.id,
  kind: 'visual_diff',
  pathOrJson: 'runs/run-1/visual/page-1.diff.png',
};

export const llmFinding: Finding = {
  id: 'finding-llm',
  runId: run.id,
  resultId: testResult.id,
  pageId: null,
  source: 'llm',
  severity: 'high',
  confidence: 0.72,
  category: 'backend',
  title: 'Login API returns 500 on valid credentials',
  observations: [
    { text: 'POST /api/login returned 500', evidenceIds: ['net#1'] },
    { text: 'Server stderr shows a null dereference', evidenceIds: ['stderr#2', 'stack#1'] },
  ],
  hypothesis: 'session.user is read before the user lookup resolves.',
  recommendation: 'Await the user lookup before reading session.user.',
  reproductionSteps: ['Open /login', 'Fill valid credentials', 'Press Enter'],
  patchDiff:
    '--- a/src/api/login.ts\n+++ b/src/api/login.ts\n@@ -1,3 +1,3 @@\n-const user = find(id);\n+const user = await find(id);\n',
  patchStatus: 'applies',
  files: ['src/api/login.ts'],
  critic: {
    files: { kept: ['src/api/login.ts'], dropped: [] },
    observations: { kept: 2, dropped: 0 },
    patch: [{ file: 'src/api/login.ts', applies: true }],
  },
  groupKey: 'backend:login-500',
  ruleId: null,
  target: null,
};

export const llmEvidence: Evidence = {
  id: 'evidence-net',
  runId: run.id,
  ownerKind: 'result',
  ownerId: testResult.id,
  kind: 'http_response',
  pathOrJson: JSON.stringify({ url: '/api/login', status: 500, body: 'Internal error' }),
};

export const scannerFinding: Finding = {
  ...flakyFinding,
  id: 'finding-scanner',
  resultId: null,
  source: 'scanner',
  severity: 'critical',
  category: 'config',
  title: 'Hard-coded secret',
  groupKey: 'scanner:hardcoded-secret',
  ruleId: 'hardcoded-secret',
  target: 'src/config.ts',
};

export const visualBaseline: VisualBaseline = {
  id: 'baseline-1',
  projectId: project.id,
  pagePath: '/login',
  viewport: { width: 1280, height: 720 },
  imagePath: 'baselines/proj-1/baseline-1.png',
  approvedRunId: run.id,
  createdAt: 1_700_000_300_000,
};

export const aiRun: AiRun = {
  id: 'ai-1',
  runId: run.id,
  purpose: 'analyze_failure',
  profileId: 'local-ollama',
  providerOrigin: 'http://127.0.0.1:11434',
  model: 'qwen2.5-coder:7b',
  promptHash: 'sha256:prompt',
  inputTokens: 1800,
  outputTokens: null,
  usageReported: false,
  latencyMs: 5300,
  tokensPerSec: 31.5,
  parseOk: true,
  retryOf: null,
};

export const calibration: Calibration = {
  id: 'cal-1',
  profileId: 'local-ollama',
  model: 'qwen2.5-coder:7b',
  machineId: 'machine-a',
  tokensPerSec: 28.25,
  estimated: false,
  measuredAt: 1_700_000_000_500,
};

export const setting: Setting = {
  key: 'providers',
  value: { profiles: [{ id: 'local-ollama', baseUrl: 'http://127.0.0.1:11434' }], consents: [] },
};
