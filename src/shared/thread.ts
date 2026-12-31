// Myelin has one continuous chat. Its messages live in vault/.harness/sessions/default.json, the
// file every build before the one-chat change already wrote for the default conversation, so an
// existing vault keeps its history without a migration.
export const CHAT_THREAD_ID = 'default';
