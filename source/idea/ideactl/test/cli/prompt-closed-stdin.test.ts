import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const main = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));

function promptWith(input: string) {
  const script = `
    const { liveDeps } = await import(${JSON.stringify(main)});
    try { console.log('ANSWER', JSON.stringify(await liveDeps().prompt({ message: 'Continue?', default: true }))); }
    catch (e) { console.log('ERROR', e.message); }`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], { input, encoding: 'utf8', timeout: 20000 });
}

test('a confirmation with stdin closed fails with the reason instead of exiting 0 having done nothing', () => {
  // 2026-12-01: a nohup'd upgrade-cluster on idea-collab printed the first prompt and exited 0 untouched
  const result = promptWith('');
  assert.match(result.stdout, /ERROR no answer to "Continue\?": stdin is closed\. .*--force/);
});

test('a piped answer is still read', () => {
  assert.match(promptWith('n\n').stdout, /ANSWER false/);
  assert.match(promptWith('\n').stdout, /ANSWER true/);
});
