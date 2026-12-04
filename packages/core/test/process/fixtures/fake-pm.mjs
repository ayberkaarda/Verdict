// A stand-in package manager: `run <script>` / `start` runs the script body from ./package.json
// through a shell, like npm does.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [verb, script] = process.argv.slice(2);
const name = verb === 'run' ? script : verb;
const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts ?? {};
const body = scripts[name];
if (typeof body !== 'string') {
  console.error(`fake-pm: missing script ${String(name)}`);
  process.exit(1);
}
const child = spawn(body, { shell: true, stdio: 'inherit', windowsHide: true });
child.on('exit', (code) => process.exit(code ?? 1));
