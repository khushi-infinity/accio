import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = new URL('../scripts/vercel-build.mjs', import.meta.url);

test('Vercel build writes only a validated HTTPS backend origin', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'krikbuzz-vercel-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const build = (origin, outputDir = directory) => spawnSync(process.execPath, [script.pathname], {
    encoding: 'utf8',
    env: { KRIKBUZZ_BACKEND_ORIGIN: origin, VERCEL_OUTPUT_DIR: outputDir }
  });

  const success = build('https://api.example.com');
  assert.equal(success.status, 0, success.stderr);
  assert.equal(
    await readFile(join(directory, 'backend-config.js'), 'utf8'),
    'globalThis.KRIKBUZZ_BACKEND_ORIGIN = "https://api.example.com";\n'
  );

  for (const invalid of ['http://api.example.com', 'https://api.example.com/path', 'https://api.example.com/']) {
    const failure = build(invalid, join(directory, 'invalid'));
    assert.notEqual(failure.status, 0, `${invalid} should be rejected`);
  }
});
