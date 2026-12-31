// The single place that decides what environment a sandbox-related child process sees.
//
// Every child used to be spawned with `{ ...process.env }`, so a function the learner, a model or
// a mined repo controlled could read ANTHROPIC_API_KEY and friends (security.md finding 8).
// The rule here is an allow-list: a name not listed does not reach the child, which fails closed
// when a new secret-bearing variable appears. Callers pass what a child additionally needs as
// `extra`; nothing is inherited implicitly.

/** What a Tier-0 host child needs to start: nothing but the electron-as-node switch (added by the
 *  caller) and, on Windows, the system root that Node's own startup consults. The guest never
 *  sees this env at all — it has no process.env — so this is about the host child's own memory. */
export const BASE_ALLOW: readonly string[] = ['SystemRoot'];

/** What the docker CLI needs to find its binary, its config dir and its daemon. It does NOT hand
 *  any of this to the container (`docker run` forwards only `-e` flags), but the CLI itself has no
 *  business seeing API keys either. */
export const DOCKER_CLI_ALLOW: readonly string[] = [
  ...BASE_ALLOW,
  'PATH', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'TEMP', 'TMP', 'TMPDIR', 'ProgramData', 'ProgramFiles', 'ProgramW6432', 'USERNAME', 'USER', 'LOGNAME',
  'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME',
  'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY',
];

/**
 * An env containing only allow-listed names from `source` plus `extra`. Names match
 * case-insensitively because Windows env names are case-insensitive (`Path` vs `PATH`), and a
 * plain-object copy of process.env loses the case-insensitive lookup the real one has. `extra`
 * wins and is not filtered: it is the caller naming exactly what it passes on purpose.
 */
export function scrubbedEnv(
  extra: Record<string, string> = {},
  allow: readonly string[] = BASE_ALLOW,
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const wanted = new Set(allow.map((n) => n.toUpperCase()));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && wanted.has(name.toUpperCase())) out[name] = value;
  }
  return { ...out, ...extra };
}

/** Env for a Tier-0 host child: electron-as-node (without it the packaged app's binary opens a
 *  second window instead of running the script) and nothing else. */
export const guestHostEnv = (): Record<string, string> => scrubbedEnv({ ELECTRON_RUN_AS_NODE: '1' });

/** Env for a docker CLI invocation. */
export const dockerCliEnv = (): Record<string, string> => scrubbedEnv({}, DOCKER_CLI_ALLOW);
