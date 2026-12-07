import { parentPort } from 'node:worker_threads';
import type { SourceFile } from './rules.js';
import { scanBatch } from './scan-file.js';

const port = parentPort;
if (port === null) throw new Error('The SAST scanner must run in a worker');
port.on('message', (batch: readonly SourceFile[]) => {
  port.postMessage(scanBatch(batch));
});
