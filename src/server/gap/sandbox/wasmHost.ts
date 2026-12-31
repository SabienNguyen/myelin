// The one-shot child that hosts a Tier-0 guest. Started by wasm.ts as
//
//   <execPath> --permission --allow-fs-read=<asset dirs> --input-type=module -e <HOST_SOURCE>
//
// with ELECTRON_RUN_AS_NODE=1 and a scrubbed env. The job arrives as one JSON document on stdin;
// the answer leaves as ONE line on stdout, prefixed with RESULT_MARK.
//
// Why a marker and not "the last stdout line": the WASI shim logs debug lines with console.log,
// and a protocol that trusts bare stdout lets any stray write corrupt or forge a result. The
// parent keeps only marker-prefixed lines, and console is silenced in the child for good
// measure. The guest cannot write to this process's stdout at all (it has no such import).
//
// Why `--permission --allow-fs-read=...`: Node's own docs say the permission model is a seat belt
// and no guarantee against malicious code — and it is not what this design relies on. The wasm
// engine is the boundary; this makes a bug in it land in a child that can read only the asset
// dirs, cannot spawn processes or workers, holds no secrets in its env, and dies after one job.
//
// HOST_SOURCE travels in argv, so it must stay under the Windows command-line limit (32,767
// characters, and Node escapes quotes on the way). tests/sandboxBackends.test.ts pins its size.

import { CAP_MEMORY_SRC, RUN_PY_SOURCE } from './pythonWasi.js';
import { RUN_JS_SOURCE } from './quickjs.js';

export const RESULT_MARK = '@@MYELIN-RESULT@@';

const MAIN_SOURCE = String.raw`
const readStdin = async () => { const cs = []; for await (const c of process.stdin) cs.push(c); return Buffer.concat(cs).toString('utf8'); };
const emit = (o) => new Promise((resolve) => process.stdout.write(MARK + JSON.stringify(o) + '\n', resolve));
const request = JSON.parse(await readStdin());
for (const k of ['log', 'info', 'warn', 'error', 'debug']) console[k] = () => {};
try {
  const value = request.mode === 'py-program' ? await runPy(request) : await runJs(request);
  await emit({ ok: true, value });
} catch (e) {
  await emit({ ok: false, error: String((e && e.stack) || e).slice(0, 2000) });
}
process.exit(0);
`;

export const HOST_SOURCE = [
  `const MARK = ${JSON.stringify(RESULT_MARK)};`,
  CAP_MEMORY_SRC,
  RUN_JS_SOURCE,
  RUN_PY_SOURCE,
  MAIN_SOURCE,
].join('\n');
