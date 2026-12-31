// Runs once before the whole suite: make sure the Python sandbox's interpreter is on disk.
//
// The ~40 MB CPython-WASI build is not in git (scripts/bundle-python-wasi.mjs fetches it, pinned
// and SHA-256-checked, into vendor/python-wasi). A fresh clone or CI runner has none, and every
// python3 test would otherwise fail with "files are missing". This is the same script `npm run
// build:server` runs, so tests exercise exactly what ships — and with the assets present it is a
// no-op that needs no network.
//
// A failed fetch (offline first run) must not take down the ~200 test files that never touch
// Python: it is reported loudly here, and the python3 tests then fail naming the same fix.
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export default function setup(): void {
  const script = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'bundle-python-wasi.mjs');
  try {
    execFileSync(process.execPath, [script], { stdio: 'inherit' });
  } catch (e) {
    console.error(`\n[tests] could not fetch the Python sandbox assets (${(e as Error).message}).\n`
      + '[tests] python3 tests will fail until `npm run bundle:python-wasi` succeeds (needs network once).\n');
  }
}
