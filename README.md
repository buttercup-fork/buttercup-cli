# Buttercup CLI

**CodeKunde fork** of [buttercup/buttercup-cli](https://github.com/buttercup/buttercup-cli), rebuilt on the current Buttercup core. Work in progress: not on npm and not released yet.

Buttercup password vaults on the command line, with the same `.bcup` files as the [desktop app](https://github.com/buttercup-fork/buttercup-desktop).

## Install

Needs Node.js 22 or later.

```sh
git clone https://github.com/buttercup-fork/buttercup-cli.git
cd buttercup-cli
npm ci              # installs the locked dependencies and builds the cli
npm install -g .    # puts the bcup command on your PATH
```

A direct `npm install -g` from git does not work yet: a dependency's build step fails outside a checkout.

## Use

```sh
bcup vault add ~/vaults/personal.bcup          # add a vault file (asks for its password)
bcup vault add ~/vaults/new.bcup --create      # or make a new one
bcup list                                      # groups and entries, without secrets
bcup list personal/Email                       # one group, by path
bcup lock --all
bcup unlock personal
bcup status
bcup daemon stop
```

Run `bcup help` for every command and option. With one vault, the vault part of a path can be left out (`bcup list Email`).

More commands (`get`, `copy`, `search`, `otp`, `generate`, entry and group editing, import and export, `ssh add`) are being added.

### Scripts

- `--json` prints `{ "version": 1, ... }`; an error is `{ "version": 1, "error": { "code", "message" } }`.
- Exit codes: 0 ok, 1 error, 2 usage, 3 not found, 4 locked, 5 ambiguous.
- Master passwords are never taken as arguments, since other users can see a process's arguments. Pipe them in with `--password-stdin`, for example `bcup unlock personal --password-stdin < secret-file`.

## How it works

The first command starts a background daemon that keeps your vaults open. It stops after 10 minutes without use and locks everything.

- It listens on `127.0.0.1` only, on a port the system picks.
- Every request must carry a random token from `~/.buttercup/cli/daemon.json`, a file only you can read.
- Before sending a command, the cli checks that the daemon holds that token too, so a program that took the port after the daemon stopped gets nothing.
- Vault encryption is Buttercup core's; the cli adds none of its own.

## Development

```sh
npm install
npm test        # builds, then runs the tests (they start real daemons in temporary homes)
```

## License

MIT, see [LICENSE](LICENSE).
