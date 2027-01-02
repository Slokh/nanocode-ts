# Migrating to the app-host SDK layer

The Rust side of this package now runs on the SDK's `nanocode-app-host` crate. Sessions, turn commands, branches, side questions, budgets and the model catalog run in the SDK. This package keeps the Worker's transport, hands, remote children, storage and host programs. The TypeScript API was not in production, so this change breaks it on purpose.

## Wire types

- The host wire types are generated from the SDK's Rust types into `src/generated/` with `types/`. Run `cargo run --manifest-path types/Cargo.toml -- src/generated` after an SDK pin change to rebuild them.

## Shell

- `psh.wasm` is the only shell. The TypeScript bash interpreter and the utilities that psh ships are deleted.
- `Bash.create` loads the packaged `psh.wasm` in Node. A Worker passes the module as the `psh` option.
- The programs that psh calls on the host stay (python, node and js, cc, git and gh, sqlite3, curl, wasm, openssl, ffmpeg and the file systems). DECISIONS.md lists each gap between the two shells.

## Machine payments

- `Account` (the Worker and Vercel wallets) and the browser `Payments` client pay through `nanocode_payments.wasm`. `mppx` is not a dependency any more.
- Workers and browsers pass the module as the `payments` option of `cloudflare` `Wallets.create`, `Wallets.subclass`, `vercel` `Wallets.create`, `Account.create` or `Payments.create`. Node loads the packaged file.
- `Payment.receipts` and `Payment.Channel` are removed. `Payment.Closing` is `{ reference, state: 'closed', url }` or `{ reason, state: 'failed', url }`.
- Channels that `mppx` opened are not read by the new build. Close them with the earlier build before the update, or their deposits stay in the channel until a later close.
- A sponsor key that is a root key (no `account`) does not pay. The `rpc` option does not change the payments RPC, and a paid fetch ignores its `AbortSignal`.

## Saved sessions

Saved sessions do not have to open after this change. Start from empty storage when an older object fails to open.
