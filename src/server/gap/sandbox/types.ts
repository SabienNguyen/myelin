// Shared shapes for the sandbox layer. Kept free of imports from exec.ts / runner.ts so both can
// import the sandbox without a cycle (exec.ts's Runtime extends SandboxRuntime, not the reverse).

/** Where untrusted code runs. `wasm` is in-process WebAssembly in a one-shot child (always there);
 *  `docker` is a hardened container. An OS-sandbox tier (MXC / Seatbelt / bwrap) is a follow-up. */
export type Tier = 'wasm' | 'docker';

export interface SandboxStatus {
  available: boolean;
  tier?: Tier;
  /** Human-readable engine: 'quickjs-wasm', 'cpython-wasi', 'docker'. */
  backend?: string;
  /** When unavailable: what is missing and, where actionable, the exact command that fixes it. */
  reason?: string;
}

/** Which engine runs a runtime. There is deliberately no 'host' value: a runtime without a
 *  sandbox is unavailable, never an unsandboxed spawn. */
export type SandboxKind = 'wasm-js' | 'wasm-py' | 'docker';

/** The slice of exec.ts's Runtime the sandbox needs to run or probe one program. */
export interface SandboxRuntime {
  id: string;
  sandbox: SandboxKind;
  /** Program file name inside the temp dir — some runtimes care about the extension. */
  file: string;
  /** docker: image, and the in-container command the program path is appended to. */
  image?: string;
  containerCmd?: string[];
  /** docker, compiled languages: run ONCE per suite inside the same container flags as the run,
   *  with $SRC/$OUT substituted. The binary then runs per case in the same image. */
  compileArgv?: string[];
  /** The program travels on stdin instead of as an argv path. */
  stdinProgram?: boolean;
  /** Pass the host GPUs through (cuda). Docker only. */
  gpus?: boolean;
}

export interface ProgramRun { stdout: string; exitCode: number | null; killed: boolean; spawnError?: string }
