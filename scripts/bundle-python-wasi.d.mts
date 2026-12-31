// Types for scripts/bundle-python-wasi.mjs, so the test that drives it type-checks.
export const VERSION: string;
export const RELEASE_URL: string;
export const SHA256: string;
export const WASM_SHA256: string;
export const OUT_DIR: string;
export function readZip(buf: Buffer): { name: string; data: Buffer }[];
export function writeStoredZip(entries: { name: string; data: Buffer | Uint8Array }[]): Buffer;
export function bundle(opts?: { force?: boolean; url?: string; outDir?: string }): Promise<{ fetched: boolean; dir: string }>;
