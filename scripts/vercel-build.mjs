import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const value = process.env.KRIKBUZZ_BACKEND_ORIGIN;
let backend;
try {
  backend = new URL(value);
} catch {
  throw new Error('Set KRIKBUZZ_BACKEND_ORIGIN to the HTTPS origin of the long-running backend.');
}
if (backend.protocol !== 'https:' || backend.origin !== value) {
  throw new Error('KRIKBUZZ_BACKEND_ORIGIN must be an HTTPS origin without a path or trailing slash.');
}

const output = resolve(process.env.VERCEL_OUTPUT_DIR ?? 'public', 'backend-config.js');
await mkdir(dirname(output), { recursive: true });
await writeFile(output, `globalThis.KRIKBUZZ_BACKEND_ORIGIN = ${JSON.stringify(backend.origin)};\n`);
