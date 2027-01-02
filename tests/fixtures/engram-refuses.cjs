// Stands in for an Engram that refuses to start because another Engram holds the vault. Mimics
// engram's real refusal (src/vault/vaultLock.ts): a human line and the ENGRAM_VAULT_LOCKED marker
// on stderr, then exit 75 — without needing an engram checkout, so the harness side of the contract
// is tested wherever the suite runs. With a first argument, exits with that status instead, to prove
// only 75 is read as "vault locked".
const code = process.argv[2] ? Number(process.argv[2]) : 75;
console.error(code === 75
  ? 'vault X is already in use by Engram pid 4242\nENGRAM_VAULT_LOCKED {"pid":4242}'
  : 'some other failure');
process.exit(code);
