import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The sibling engram checkout the integration tests spawn as the real MCP server.
//
// This used to be `${HOME}/Dev/personal/engram` in every test file, which forced anyone whose
// checkouts live elsewhere (CI, a fresh clone) to symlink that exact path into place before the
// suite would run. Resolving it from THIS file's location instead — the sibling of the harness repo
// — makes the whole suite run wherever it sits, the same layout resolveEngram() already falls
// back to. The historical path stays as a last resort so an existing symlinked setup keeps working.
const HARNESS_ROOT = dirname(dirname(fileURLToPath(import.meta.url))); // tests/ -> repo root
const sibling = join(HARNESS_ROOT, '..', 'engram');

export const LW_REPO = existsSync(sibling)
  ? sibling
  : `${process.env.HOME}/Dev/personal/engram`;

// How the integration tests start that checkout's MCP server: tsx's CLI under this node, not
// `npx tsx` — on Windows `npx` is npx.cmd, which spawn() with shell:false cannot start (ENOENT).
export const ENGRAM_SERVER = {
  command: process.execPath,
  args: [createRequire(import.meta.url).resolve('tsx/cli'), join(LW_REPO, 'src/server.ts')],
};
