import express from 'express';
import type { NextFunction, Request, Response } from 'express';

const port = Number(process.env.API_PORT ?? 3201);
const app = express();

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/items', (_req, res) => {
  res.json([
    { id: 1, name: 'Notebook' },
    { id: 2, name: 'Pen' },
  ]);
});

function loadReport(): never {
  // SEEDED server_error (logged): throws, error handler logs the stack to stderr
  throw new Error('report generation failed');
}

app.get('/api/report', (_req, res) => {
  res.json(loadReport());
});

app.get('/api/stats', (_req, res) => {
  // SEEDED server_error (silent): answers 500 without logging anything
  res.status(500).json({ error: 'stats unavailable' });
});

app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  const stack = err instanceof Error ? (err.stack ?? err.message) : String(err);
  console.error(`Unhandled error on ${req.method} ${req.path}\n${stack}`);
  res.status(500).json({ error: 'internal server error' });
});

app.listen(port, '127.0.0.1', () => {
  console.log(`api listening on http://127.0.0.1:${port}`);
});
