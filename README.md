<h1 align="center">
  <br/>
  <img src="images/cli.svg" alt="Buttercup CLI">
  <br/>
  <br/>
  <br/>
</h1>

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

A direct `npm install -g` from git or from a packed tarball does not work yet. Some dependencies are installed from git and built while installing, and a global install keeps npm from installing the tools they build with. This goes away once they are published to npm. Until then, use the steps above, or install into a folder of your own without `-g`:

```sh
npm install --prefix ~/.local/lib/bcup buttercup-cli-0.5.0.tgz   # bcup is in ~/.local/lib/bcup/node_modules/.bin
```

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
bcup run --env personal/Dev/MyApp -- npm start # a program with vault secrets as variables
bcup inject -i config.yml.tpl -o config.yml    # fill {{ bcup://... }} placeholders
bcup setup gh personal/Tokens/GitHub           # print a gh function that takes its token from the vault
bcup lock --all
bcup unlock personal
bcup status
bcup daemon stop
```

Run `bcup help` for every command and option. An entry is `Vault/Group/.../Title`; with one vault, the vault part can be left out (`bcup get Email/GitHub`). When two entries share a title, the cli lists their ids: name one with `--id`.

## User guide

[docs/guide.md](docs/guide.md) has the rest:

- **Vaults and entries:** fields, the clipboard and one-time codes, WebDAV vaults, editing, import and export, SSH keys.
- **Secrets for other programs:** `bcup run`, moving a `.env` file into the vault, presets and `bcup setup`, credential helpers for docker, git and AWS, `bcup inject`.
- **Scripting:** `--json` output per command, exit codes, input without a terminal.
- **Security:** the daemon (loopback only, a token only you can read, idle lock), what crosses its connection, the files on disk, why secrets never go in arguments, the clipboard's limits, and what the cli does not protect against.

## Development

```sh
npm install
npm test        # builds, then runs the tests (they start real daemons in temporary homes)
```

## License

MIT, see [LICENSE](LICENSE).
