import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const projectRoot = new URL('../', import.meta.url);

test('packs the repository as a DSH web plugin', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

  assert.equal(manifest.name, 'dsh-web-voice');
  assert.notEqual(manifest.private, true);
  assert.equal(manifest.main, 'src/index.js');
  assert.equal(manifest.exports['.'], './src/index.js');
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');

  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  assert.match(patch, /id:\s*web-voice/);
  assert.match(patch, /name:\s*dsh-web-voice/);

  const { stdout } = await execFileAsync(
    process.env.ComSpec || 'cmd.exe',
    ['/d', '/s', '/c', 'npm.cmd pack --dry-run --json'],
    { cwd: projectRoot },
  );
  const packed = JSON.parse(stdout)[0];
  const paths = new Set(packed.files.map((file) => file.path));

  assert.ok(paths.has('src/index.js'));
  assert.ok(paths.has('cordis.patch.yml'));
  assert.ok(paths.has('README.md'));
  assert.ok(!paths.has('tests/client-ui.test.mjs'));
  assert.ok(![...paths].some((path) => path.includes('__pycache__') || path.endsWith('.pyc')));
});
