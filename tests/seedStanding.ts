import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Put `slug` at `practicing` for `student` by writing the student file the way Engram would have
 *  left it after two earlier sittings. Tests that need a KNOWN page used to get one by calling
 *  record_evidence twice, but Engram now lets a page climb at most one rung per UTC day, so two
 *  same-day calls reach `exposed` and the test's premise silently stops holding. Seeding on disk
 *  (the precedent in anki-inbound.test.ts's stale-clock case) states the standing the test
 *  actually depends on. Merges into an existing file so several pages can be seeded for one student. */
export function seedPracticing(vault: string, student: string, slug: string): void {
  const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
  const file = join(vault, 'students', `${student}.json`);
  mkdirSync(join(vault, 'students'), { recursive: true });
  const state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  state[slug] = {
    level: 'practicing',
    evidence: [
      { date: day(2), kind: 'explained-correctly', note: 'seed 1' },
      { date: day(1), kind: 'applied-correctly', note: 'seed 2' },
    ],
    misconceptions: [],
    last_reinforced: day(1),
    last_promoted: day(1),
  };
  writeFileSync(file, JSON.stringify(state));
}
