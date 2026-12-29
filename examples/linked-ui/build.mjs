import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadProject, checkProjectInk, compileInk} from '../../index.mjs';

export function capture() {
  const panel = fileURLToPath(new URL('./panel.tsx', import.meta.url));
  return loadProject(panel, {jsxRuntime: 'automatic'});
}

// Ink.Web.Value.Text is variant 5. The compiled-state ABI represents the
// enum as a nested sum, with one Err per skipped variant and UTF-16 units.
function textArgument(text) {
  const units = text.split('').map(c => c.charCodeAt(0));
  let payload = {Ok: {item0: units}};
  for (let i = 0; i < 5; i++) payload = {Err: payload};
  return {payload};
}

function textResult(observation) {
  if (observation.value.kind !== 5) throw new Error('Expected an Ink text result');
  return observation.value.text.map(unit => String.fromCharCode(unit)).join('');
}

function machine(dir, key) {
  const filename = process.platform === 'win32' ? 'compiled-state.exe' : 'compiled-state';
  const binary = join(dir, 'target', 'debug', filename);
  const script = join(dir, 'invoke.json');
  function call(pure, ...args) {
    writeFileSync(script, JSON.stringify([{pure, args}]));
    const [value] = JSON.parse(execFileSync(binary, [script], {
      encoding: 'utf8', timeout: 120_000, maxBuffer: 8_000_000,
    }));
    if (value.host_error !== undefined) throw new Error(JSON.stringify(value.host_error));
    return value;
  }
  function observe(state) {
    const result = call('web_observe', state);
    if (result.status === 2) throw new Error('Project threw ' + textResult(result));
    if (result.status !== 1 || result.failure !== 0) {
      throw new Error('Ink status ' + result.status + ', failure ' + result.failure);
    }
    return result;
  }
  const loaded = call('web_advance', call('web_start'), 25_000);
  observe(loaded);
  return (title, href = '#meadow') => {
    const args = [textArgument(title), textArgument(href)];
    const invoked = call('web_invoke', loaded, key, args);
    return textResult(observe(call('web_advance', invoked, 100_000)));
  };
}

export function build(dir) {
  const compiler = process.env.INK_COMPILER ?? process.env.INK;
  if (!compiler) throw new Error('Set INK_COMPILER to the Ink compiler executable');
  const checked = checkProjectInk(capture(), {
    compiler, output: join(dir, 'checked'), entries: ['render'], timeoutMs: 120_000,
  });
  const rust = compileInk(checked, {target: 'rust', timeoutMs: 120_000});
  execFileSync('cargo', ['build', '--jobs', '1', '--bin', 'compiled-state', '--message-format=short'], {
    cwd: rust.destination, timeout: 180_000, stdio: 'pipe', maxBuffer: 16_000_000,
    env: {...process.env, CARGO_TARGET_DIR: join(dir, 'target'), CARGO_PROFILE_DEV_DEBUG: '0', CARGO_INCREMENTAL: '0'},
  });
  return machine(dir, checked.receipt.exports.find(row => row.source === 'render').key);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = mkdtempSync(join(tmpdir(), 'ink-linked-ui-'));
  try {
    const render = build(dir);
    process.stdout.write(render(process.argv[2] ?? 'Dusk & fireflies'));
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}
