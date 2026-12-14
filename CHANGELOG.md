# Buttercup CLI changelog

## v1.0.0 (CodeKunde fork, 2026-12-17)

The first release of the fork, on npm as `@buttercup-fork/cli`. The cli was closed upstream in March 2025. This fork rebuilds it on the current Buttercup core (8.2.0); almost nothing of 0.5.0's command line is left, so read the README before you upgrade a script.

 * **Breaking**:
   * Requires NodeJS 22 or newer. The cli is now ESM and TypeScript 6 (strict), built on the fork's core instead of `buttercup` 5 from npm
   * New command line: `bcup <command> [options]` with `util.parseArgs` in strict mode, vault paths (`Vault/Group/.../Title`), `--json` on every command and fixed exit codes (0 ok, 1 error, 2 usage, 3 not found, 4 locked, 5 ambiguous). The old interactive menus are replaced by these commands
   * The daemon speaks a new protocol (below); a cli of this version cannot talk to an older daemon, and the reverse
 * **Security**:
   * The daemon listens on `127.0.0.1` only, on a port the system picks, instead of every network interface on a fixed port (51020, which also sat inside a range Windows reserves)
   * Requests are authenticated with a random 32-byte token in `~/.buttercup/cli/daemon.json`, written `0600` in a `0700` folder and deleted when the daemon stops, compared in constant time. This replaces a scheme in which anyone holding the daemon's public key could send commands. No key file is written and no keys pass through environment variables any more
   * Before sending a command, the cli asks the daemon to prove it holds the token, on the same connection, so a program that took the port of a stopped daemon never receives one
   * Requests with a foreign `Host` or any `Origin` header are refused (DNS rebinding, web pages), every request needs the token (`GET /` too, which used to answer anyone), and bodies over 1 MiB are refused (the limit was 100 MB)
   * `sources.json` and `cache.json` are written so only you can read them
   * Master passwords are never taken as arguments: `--password-stdin` or a hidden prompt. Secret values for `entry add` and `entry set` come from stdin, `--generate` or the prompt
   * A vault that fails to add is removed again, instead of staying in the list, locked and impossible to unlock
   * `vault add` refuses to replace an existing file with a new empty vault
   * WebDAV: plain `http` to another computer is refused unless `--allow-http`, and the sign-in is dropped when the server redirects to another port or host (core now makes WebDAV requests with NodeJS' own fetch)
   * `copy` clears the clipboard after 30 seconds, only if it still holds the copied value; the helper that clears it gets a salted hash, not the value
   * Text from a vault (entry titles, usernames, URLs, group names, and messages that quote them) shows control characters as `\xNN` instead of passing them to the terminal, which could act on them (set the clipboard, rewrite the screen). `--json` output and the values `get` prints are unchanged
   * On Windows, `copy` marks the value so clipboard history (Win+V) and cloud clipboard skip it, with the same three clipboard formats Buttercup desktop sets; it used to be a plain `Set-Clipboard`, which both kept
   * `express`, `iocane`, `minimist`, `body-parser` and the other packages of the old daemon and menus are no longer used
   * `npm audit` finds nothing in this repository: an override gives core's `webdav` `minimatch` 11.0.11 or newer (installed from npm, see Known issues)
 * **Features**:
   * Vaults: `status`, `list`, `unlock`, `lock` (`--all`), `vault add` (a file, `--create`, or a WebDAV `https://` URL with `--username`), `vault list`, `vault remove`, `daemon stop`. The prompts name the password they ask for: `Vault password:` for the vault's master password, then `WebDAV password:` for a WebDAV vault, and `Password:` for an entry's password
   * Entries: `get` and `copy` (`--field`), `otp` (time-based codes, computed in the daemon, which sends only the current code), `search`, `generate`
   * Editing: `entry add`, `entry edit`, `entry set`, `entry unset`, `entry move`, `entry delete` (to Trash, or `--permanent --yes`), `group add`, `group rename`, `group move`, `group delete`
   * `export` (Buttercup CSV, a new file only you can read) and `import` (nine formats, into a group of its own)
   * `ssh add`: an SSH key entry into `ssh-agent` on stdin, for a limited time, optionally with `--confirm`
   * `bcup run`: start a program with secrets as environment variables, from an entry's custom fields (`--env`) or `bcup://Vault/Group/Entry/field` references (`--env-file`). No shell; on Windows `.cmd` and `.bat` files only with `--allow-batch`, with every argument escaped for `cmd.exe`; an entry cannot set `PATH`, `NODE_OPTIONS` and other loader variables without `--allow-var`
   * `bcup inject`: fill `{{ bcup://... }}` placeholders in a template, into a new file only you can read or into a pipe
   * `bcup env import` and `env show`: move a `.env` file into an entry's custom fields, and back
   * Presets for command-line tools: `bcup run --preset <name> --entry <entry>` gives a tool its token from the vault, and `bcup setup <preset> <entry>` prints a shell function (bash, zsh, fish or PowerShell) for your startup file. 17 presets ship (`gh`, `aws`, `npm`, `glab`, `cargo`, `twine`, `wrangler`, `doctl`, `flyctl`, `netlify`, `heroku`, `sentry-cli`, `terraform`, `openai`, `anthropic`, `huggingface` and `gh-enterprise`), and you can add your own as JSON files; `bcup preset list` shows them. A preset runs only its own programs, reads only its own fields, removes old values of the same credential from the environment, and gives publish tokens (`npm`, `cargo`, `twine`) only to publishing commands. The printed function holds the entry's path only when it is plain text, otherwise its id, so a title from a shared vault cannot run as code when your shell starts
   * Credential helpers for docker, git and AWS: `bcup helper docker|git|aws` maps an entry to a registry, server or profile and prints the tool's config (`credHelpers`, a `.gitconfig` section, a `credential_process` profile); `docker-credential-bcup` and `bcup credential git|aws` answer the tools. Entries are named, never matched by URL; helpers only read, never prompt or start the daemon, and do not keep it from stopping when idle; git gets an answer only for `https://` and the exact host; AWS keys are given a 15-minute expiry so a lock takes effect; the printed lines name Node and bcup by full path, so a program named `bcup` in the working folder cannot answer instead
 * **Documentation**:
   * A user guide, `docs/guide.md`: each feature in detail (moved from the README, which now keeps install, quick start and a link), the `--json` output of every command, exit codes, and the security behaviour: the daemon, what crosses its connection, the files on disk, secrets and arguments, the clipboard's limits, and what the cli does not protect against. A test keeps its command table in step with the cli's commands
 * **Known issues**:
   * `npm audit` on an installed copy lists `minimatch` 11.0.3 under core's `webdav` (GHSA-cf2h-pxjq-68xw, high; GHSA-c859-jr93-m5j4 and GHSA-hqmv-qgp3-jx75, moderate), because npm uses a package's `overrides` only in its own repository. bcup does not reach it: `webdav` uses `minimatch` only for its `glob` option, which core does not pass
   * In PowerShell, write `'--'` quoted before the program of `bcup run`: PowerShell drops a bare `--` when it calls `bcup.ps1`. Without it, `bcup run` stops with a usage error that says the `--` is missing (on Windows with this hint) and the program does not start

## 0.5.0 and earlier (upstream)

Upstream kept no changelog. See the history of [buttercup/buttercup-cli](https://github.com/buttercup/buttercup-cli).
