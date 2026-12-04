// Test sidecar for the shell's supervisor tests: a minimal NDJSON JSON-RPC 2.0 server on stdio.
// Roles: no argument = sidecar, `child` and `grandchild` = the process tree spawned by
// `fixture.spawnTree`. Sidecar flags: `--shutdown-marker <file>` records `engine.shutdown`;
// `--survive-stdin-eof` keeps running after stdin closes (so only containment can stop it).
import { spawn } from 'node:child_process';
import { writeFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const role = process.argv[2] ?? 'sidecar';
// Every fixture process ends on its own after this long, so one that a failed test could not
// clean up never outlives the test run for long.
const LIFETIME_MS = 120_000;
setTimeout(() => process.exit(0), LIFETIME_MS).unref();
const keepAlive = () => setInterval(() => {}, 1 << 30);

if (role === 'grandchild') {
  keepAlive();
} else if (role === 'child') {
  const grandchild = spawn(process.execPath, [self, 'grandchild'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  process.stdout.write(`${grandchild.pid}\n`);
  keepAlive();
} else {
  runSidecar();
}

function runSidecar() {
  const markerIndex = process.argv.indexOf('--shutdown-marker');
  const shutdownMarker = markerIndex === -1 ? undefined : process.argv[markerIndex + 1];
  const ignoreStdinEof = process.argv.includes('--survive-stdin-eof');
  const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const reply = (id, result) => write({ jsonrpc: '2.0', id, result });

  const methods = {
    'engine.ping': () => ({ pong: true, pid: process.pid }),
    'engine.shutdown': (_params, id) => {
      if (shutdownMarker !== undefined) writeFileSync(shutdownMarker, 'shutdown');
      reply(id, {});
      setImmediate(() => process.exit(0));
      return undefined;
    },
    'fixture.echo': (params) => params ?? null,
    'fixture.delayed': (params, id) => {
      setTimeout(() => reply(id, params.value), params.ms);
      return undefined;
    },
    'fixture.notify': (params) => {
      for (let seq = 1; seq <= params.count; seq += 1) {
        write({ jsonrpc: '2.0', method: 'run.event', params: { seq } });
      }
      return { sent: params.count };
    },
    'fixture.crash': (params) => {
      // Synchronous writes: everything is in the pipe before the process exits.
      if (params.stderrFill !== undefined) writeSync(2, `${'e'.repeat(params.stderrFill)}\n`);
      if (params.secret !== undefined) writeSync(2, `config ${params.secret}\n`);
      writeSync(2, `fixture crashing with code ${params.code}\n`);
      process.exit(params.code);
    },
    'fixture.garbage': () => {
      process.stdout.write('this is not json\n');
      return undefined;
    },
    'fixture.unknownId': () => {
      write({ jsonrpc: '2.0', id: 987654, result: 'stray' });
      return undefined;
    },
    'fixture.oversize': (params) => {
      const chunk = 'x'.repeat(1 << 20);
      let remaining = params.bytes;
      while (remaining > 0) {
        const size = Math.min(remaining, chunk.length);
        process.stdout.write(chunk.slice(0, size));
        remaining -= size;
      }
      // `terminate: false` leaves the oversized line open.
      if (params.terminate !== false) process.stdout.write('\n');
      return undefined;
    },
    'fixture.spawnTree': (_params, id) => {
      const child = spawn(process.execPath, [self, 'child'], {
        stdio: ['ignore', 'pipe', 'inherit'],
        windowsHide: true,
      });
      createInterface({ input: child.stdout }).once('line', (line) => {
        reply(id, { sidecar: process.pid, child: child.pid, grandchild: Number(line) });
      });
      return undefined;
    },
  };

  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    if (line.trim() === '') return;
    const request = JSON.parse(line);
    const handler = methods[request.method];
    if (handler === undefined) {
      write({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32601, message: `unknown method ${request.method}` },
      });
      return;
    }
    const result = handler(request.params, request.id);
    if (result !== undefined) reply(request.id, result);
  });
  lines.on('close', () => {
    if (ignoreStdinEof) {
      keepAlive();
      return;
    }
    process.exit(0);
  });
}
