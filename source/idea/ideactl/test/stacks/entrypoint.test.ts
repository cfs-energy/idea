// Use a stub node executable to inspect ideactl arguments.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// this file's directory -> <repo>
const repoRoot = join(fileURLToPath(import.meta.url), '../../../../../..');
const entrypoint = join(repoRoot, 'deployment/ecr/idea-control-plane/entrypoint.sh');
const stubDir = mkdtempSync(join(tmpdir(), 'ideactl-entrypoint-'));
writeFileSync(join(stubDir, 'node'), '#!/bin/bash\necho "node $*"\n');
chmodSync(join(stubDir, 'node'), 0o755);

function run(args: string[], role?: string): { status: number; out: string } {
  try {
    const out = execFileSync('bash', [entrypoint, ...args], {
      env: { PATH: `${stubDir}:/usr/bin:/bin`, ...(role ? { IDEA_CONTAINER_ROLE: role } : {}) },
      encoding: 'utf8',
    });
    return { status: 0, out };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { status: err.status, out: `${err.stdout}${err.stderr}` };
  }
}

test('first argument selects the ideactl role', () => {
  const { status, out } = run(['ideactl', 'about']);
  assert.equal(status, 0);
  assert.match(out, /^node \/opt\/idea\/ideactl\/dist\/src\/cli\/main\.js about$/m);
});

test('IDEA_CONTAINER_ROLE still works with no arguments', () => {
  const { status, out } = run([], 'ideactl');
  assert.equal(status, 0);
  assert.match(out, /^node \/opt\/idea\/ideactl\/dist\/src\/cli\/main\.js$/m);
});

test('a first argument wins over IDEA_CONTAINER_ROLE', () => {
  const { out } = run(['ideactl', 'config', 'show'], 'cluster-manager');
  assert.match(out, /main\.js config show$/m);
});

test('neither argument nor env is an error', () => {
  const { status, out } = run(['--help']);
  assert.notEqual(status, 0);
  assert.match(out, /IDEA_CONTAINER_ROLE is required/);
});

test('each installed application exposes a distinct CLI independent of install order', () => {
  for (const [module, command, target] of [
    ['idea-cluster-manager', 'idea-cluster-manager-cli', 'ideaclustermanager'],
    ['idea-scheduler', 'idea-scheduler-cli', 'ideascheduler'],
    ['idea-virtual-desktop-controller', 'idea-vdc-cli', 'ideavirtualdesktopcontroller'],
  ]) {
    // Execute setup.py with setuptools stubbed: inspect the actual registration pip installs.
    const registration = execFileSync('python3', ['-c', `
import runpy, sys, types
from pathlib import Path
setup = Path(sys.argv[1])
sys.path.insert(0, str(setup.parent))
sys.modules['setuptools'] = types.SimpleNamespace(find_packages=lambda: [], setup=lambda **kw: print(kw['entry_points']))
runpy.run_path(str(setup))
`, join(repoRoot, 'source/idea', module!, 'src/setup.py')], { encoding: 'utf8' });
    assert.ok(registration.includes(`${command}=${target}.cli.cli_main:main`), registration);
  }
});

test('a module makes its own certificate pair outside /apps, and leaves a site-named one alone', async () => {
  const { readFileSync, existsSync, statSync } = await import('node:fs');
  const source = readFileSync(entrypoint, 'utf8');
  const start = source.indexOf('ensure_app_certs() {');
  const body = source.slice(start, source.indexOf('\n}\n', start) + 3);
  const script = `set -euo pipefail
setting() { case "$1" in cluster.home_dir) echo "$HOME_DIR";; vdc.server.tls_certificate_file) echo "$CONFIGURED";; *) echo example.invalid;; esac; }
${body}
ensure_app_certs
echo "file=\${IDEA_TLS_CERTIFICATE_FILE:-} key=\${IDEA_TLS_KEY_FILE:-}"`;
  const start_ = (configured: string, home: string, tls: string) => execFileSync('bash', ['-c', script], {
    env: { PATH: process.env.PATH, HOME_DIR: home, CONFIGURED: configured, IDEA_MODULE_ID: 'vdc', IDEA_TLS_DIR: tls }, encoding: 'utf8', stdio: 'pipe',
  });
  const home = mkdtempSync(join(tmpdir(), 'ideactl-certs-'));
  const tls = join(home, 'task');
  for (const configured of [`${home}/certs/idea.crt`, 'None']) {
    assert.match(start_(configured, home, tls), new RegExp(`file=${tls}/idea.crt key=${tls}/idea.key`));
  }
  assert.ok(!existsSync(join(home, 'certs')), 'nothing is written to the shared folder');
  assert.equal(statSync(join(tls, 'idea.key')).mode & 0o777, 0o600);
  // the key belongs to the certificate, and a restart makes another
  const pub = (args: string[]) => execFileSync('openssl', args, { encoding: 'utf8' });
  const certificateKey = pub(['x509', '-noout', '-pubkey', '-in', join(tls, 'idea.crt')]);
  assert.equal(certificateKey, pub(['pkey', '-pubout', '-in', join(tls, 'idea.key')]));
  start_('None', home, tls);
  assert.notEqual(pub(['x509', '-noout', '-pubkey', '-in', join(tls, 'idea.crt')]), certificateKey);
  const own = join(home, 'own');
  assert.match(start_('/etc/site/own.crt', home, own), /^file= key=$/m);
  assert.ok(!existsSync(own));
});
