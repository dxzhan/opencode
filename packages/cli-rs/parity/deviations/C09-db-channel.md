# C09: the database name in `debug paths`

TypeScript: `databasePath` names the file after the channel embedded at build time (`version.ts`):
`opencode.db` for `latest`, `dev`, `beta`, `next`, `prod`, and `local`, else `opencode-<channel>.db`.
A build run from source has channel `local`, so it shares the official `opencode.db`.

Rust: the same rule, `OPENCODE_DB` and `OPENCODE_DISABLE_CHANNEL_DB` included, but the channel is read at run
time: `OPENCODE_CHANNEL`, else `latest`. With no variable, or with `OPENCODE_CHANNEL=local`, it prints
`opencode.db`.

Reason: the Rust client has no build channel, and `latest` is the channel whose service and
database it uses by default. Remaining difference is only that TypeScript chooses its channel at build time
while Rust reads `OPENCODE_CHANNEL` at run time; preview channels still differ accordingly.
