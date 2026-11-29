import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const options = { cwd: root, stdio: 'inherit' };
const entry = process.env.npm_execpath;
const nodeEntry = entry && /\.(?:[cm]?js)$/i.test(entry) && existsSync(entry);

function git(args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

function pnpm(args) {
  if (nodeEntry) return spawnSync(process.execPath, [entry, ...args], options);
  if (process.platform === 'win32') {
    // All arguments are fixed below, never interpolated from user input.
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', ['pnpm', ...args].join(' ')], options);
  }
  return spawnSync('pnpm', args, options);
}

const sha = git(['rev-parse', 'HEAD']);
const before = git(['status', '--porcelain']);
console.log('VAARG local source checks; Node ' + process.version + '; SHA ' + (sha ?? 'unknown'));
if (before !== '') console.log('Working tree dirty or unknown; not exact clean-commit evidence.');
const steps = [
  ['install', ['install', '--frozen-lockfile']],
  ...['build', 'lint', 'typecheck', 'test'].map(name => [name, ['-r', '--workspace-concurrency=1', 'run', name]]),
];
let failed = false;
for (const [name, args] of steps) {
  console.log('> pnpm ' + args.join(' '));
  const started = Date.now();
  const result = pnpm(args);
  const ok = result.status === 0 && !result.error && !result.signal;
  console.log(name + ': ' + (ok ? 'PASS' : 'FAIL') + ' (exit ' + (result.status ?? 'none') + ', ' + (Date.now() - started) + 'ms' + (result.error ? ', ' + (result.error.code ?? 'spawn error') : '') + ')');
  if (!ok) {
    failed = true;
    break;
  }
}
const after = git(['status', '--porcelain']);
const clean = sha !== null && before === '' && after === '' && git(['rev-parse', 'HEAD']) === sha;
console.log(failed ? 'FAIL_LOCAL_SOURCE' : clean ? 'PASS_LOCAL_SOURCE' : 'PASS_LOCAL_SOURCE_DIRTY_OR_UNKNOWN');
console.log('External integration and release gates are separate; skipped tests are not passes.');
process.exitCode = failed ? 1 : 0;
