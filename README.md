<h1 align="center">
  <br/>
  <img src="images/cli.svg" alt="Buttercup CLI">
  <br/>
  <br/>
  <br/>
</h1>

# Buttercup CLI

**CodeKunde fork** of [buttercup/buttercup-cli](https://github.com/buttercup/buttercup-cli), rebuilt on the current Buttercup core. See [`CHANGELOG.md`](CHANGELOG.md) for what has changed.

This fork is not affiliated with, endorsed by, or supported by the original Buttercup maintainers. It has not yet undergone an independent security audit (this line will be removed once/if one happens).

Buttercup password vaults on the command line, with the same `.bcup` files as the [desktop app](https://github.com/buttercup-fork/buttercup-desktop).

## Install

Needs [Node.js](https://nodejs.org) 22 or later; tested on 22 and 24. Use 22.24.0, 24.24.0 or newer, which fix security problems in Node.js itself.

```sh
npm install -g @buttercup-fork/cli    # puts the bcup command on your PATH
```

The same command updates it; run `bcup daemon stop` first, so the new version starts its own daemon. `npm uninstall -g @buttercup-fork/cli` removes it and leaves your vaults where they are.

Tested on Windows and Linux. macOS should work, but has not been tested.

## Use

```sh
bcup vault add ~/vaults/personal.bcup          # add a vault file (asks for its password)
bcup vault add ~/vaults/new.bcup --create      # or make a new one
bcup vault add https://dav.example.com/v.bcup --username me   # or one on a WebDAV server
bcup list                                      # groups and entries, without secrets
bcup list personal/Email                       # one group, by path
bcup search github                             # find entries by title, username or URL
bcup get personal/Email/GitHub                 # print the password
bcup get personal/Email/GitHub --field username
bcup copy personal/Email/GitHub                # copy it; the clipboard is cleared after 30 s
bcup otp personal/Email/GitHub                 # the current one-time code
bcup generate --length 24                      # a new random password
bcup run --env personal/Dev/MyApp -- npm start # a program with vault secrets as variables (PowerShell: see below)
bcup inject -i config.yml.tpl -o config.yml    # fill {{ bcup://... }} placeholders
bcup setup gh personal/Tokens/GitHub           # print a gh function that takes its token from the vault
bcup lock --all
bcup unlock personal
bcup status
bcup daemon stop
```

Run `bcup help` for every command and option. An entry is `Vault/Group/.../Title`; with one vault, the vault part can be left out (`bcup get Email/GitHub`). When two entries share a title, the cli lists their ids: name one with `--id`.

On Windows, `npm` is a batch file and PowerShell drops a bare `--`, so there the `run` line is `bcup run --env personal/Dev/MyApp --allow-batch '--' npm start`.

## User guide

[docs/guide.md](docs/guide.md) has the rest:

- **Vaults and entries:** fields, the clipboard and one-time codes, WebDAV vaults, editing, import and export, SSH keys.
- **Secrets for other programs:** `bcup run`, moving a `.env` file into the vault, presets and `bcup setup`, credential helpers for docker, git and AWS, `bcup inject`.
- **Scripting:** `--json` output per command, exit codes, input without a terminal.
- **Security:** the daemon (loopback only, a token only you can read, idle lock), what crosses its connection, the files on disk, why secrets never go in arguments, the clipboard's limits, and what the cli does not protect against.

## Development

```sh
git clone https://github.com/buttercup-fork/buttercup-cli.git
cd buttercup-cli
npm ci          # installs the locked dependencies and builds the cli
npm test        # builds, then runs the tests (they start real daemons in temporary homes)
```

## License

MIT, see [LICENSE](LICENSE).
