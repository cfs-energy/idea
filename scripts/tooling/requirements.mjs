import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { root, run } from './common.mjs';

export function checkLocks(directory, trackedDirectory) {
  let drift = false;
  for (const file of readdirSync(directory).filter(name => name.endsWith('.txt'))) {
    if (!existsSync(join(directory, file.replace(/\.txt$/, '.in')))) throw new Error(`Orphan lock: ${file}`);
    const tracked = join(trackedDirectory, file);
    if (!existsSync(tracked) || readFileSync(tracked, 'utf8') !== readFileSync(join(directory, file), 'utf8')) {
      drift = true;
      try { run('diff', ['-u', tracked, join(directory, file)]); } catch { /* diff reports drift with exit 1 */ }
    }
  }
  if (drift) throw new Error('Requirements locks differ');
}

export function compileRequirements() {
  const { values } = parseArgs({ options: {
    check: { type: 'boolean' },
    name: { type: 'string' }, upgrade: { type: 'boolean' },
    package: { type: 'string' }, 'package-name': { type: 'string' },
  } });
  const config = readFileSync(join(root, 'mise.toml'), 'utf8');
  // uv resolves for the Linux image from any host, so macOS needs no container.
  const python = config.match(/^python = "(\d+\.\d+)/m)[1];
  const temporary = values.check ? mkdtempSync(join(tmpdir(), 'idea-locks-')) : null;
  const directory = temporary ? join(temporary, 'requirements') : join(root, 'requirements');
  try {
    if (temporary) cpSync(join(root, 'requirements'), directory, { recursive: true });
    let inputs = readdirSync(directory).filter(name => name.endsWith('.in')).sort();
    if (values.name) {
      const name = values.name.replace(/\.(in|txt)$/, '');
      if (!inputs.includes(`${name}.in`)) throw new Error(`Unknown requirements: ${values.name}`);
      inputs = [`${name}.in`];
    }
    const uv = run('mise', ['which', 'uv'], { stdio: 'pipe', encoding: 'utf8' }).trim();
    for (const input of inputs) {
      // Hashes for every pin, setuptools included (sanic needs it), so installs can require them.
      // uv strips extras, emits setuptools and leaves the index URL out by default.
      const args = ['pip', 'compile', '--generate-hashes', '--python-version', python, '--python-platform', 'linux',
        '--output-file', input.replace(/\.in$/, '.txt')];
      if (values.upgrade) args.push('--upgrade');
      if (values.package || values['package-name']) args.push('--upgrade-package', values.package ?? values['package-name']);
      // relative paths keep the generated header identical in the --check copy
      run(uv, [...args, input], { cwd: directory });
    }
    if (values.check) {
      checkLocks(directory, join(root, 'requirements'));
      console.log('Requirements locks unchanged (byte-for-byte).');
    }
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}

// true however the path was spelled: spaces, symlinks, relative
if (import.meta.main) compileRequirements();
