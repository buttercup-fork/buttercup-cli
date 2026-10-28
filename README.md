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
bcup lock --all
bcup unlock personal
bcup status
bcup daemon stop
```

Run `bcup help` for every command and option. An entry is `Vault/Group/.../Title`; with one vault, the vault part can be left out (`bcup get Email/GitHub`). When two entries share a title, the cli lists their ids: name one with `--id`.

- `get` and `copy` take `--field`: `password` (the default), `username`, `url`, `notes`, or the name of any other field.
- `copy` clears the clipboard after 30 seconds (`--clear-after`, 1 to 600), but only if it still holds the copied value. It needs `wl-clipboard` (Wayland), or `xclip` or `xsel` (X11) on Linux. Clipboard history (Windows' Win+V, or a Linux clipboard manager) can keep its own copy.
- `otp` supports time-based codes (TOTP). An entry with several codes needs `--field`.
- `search` looks at titles, usernames and URLs only, in unlocked vaults, outside Trash. Every term must match.

### WebDAV

```sh
bcup vault add https://dav.example.com/files/me/Vaults/personal.bcup --username me
bcup vault add https://dav.example.com/files/me/Vaults/new.bcup --username me --create
printf '%s\n%s\n' "$MASTER" "$DAV" | bcup vault add https://dav.example.com/v.bcup --username me --password-stdin
```

- The URL names the vault file. The cli asks for the master password, then the WebDAV password. With `--password-stdin` they are two lines, master first. Without `--username` the server is used without signing in.
- Never put the username or password in the URL: other users of the computer can see a command's arguments, so the cli refuses it.
- The WebDAV password is stored only inside the vault's connection details, encrypted with the master password.
- `https://` is expected. Plain `http://` is refused unless the server is this computer (`localhost`); `--allow-http` accepts it for another computer, which sends the WebDAV password and the vault unencrypted. Certificates are always checked.
- `--create` never replaces a file that is already on the server.

### Editing

```sh
bcup group add personal/Banking
bcup entry add personal/Banking/MyBank --username me --url https://bank.example --generate
bcup entry edit personal/Banking/MyBank --title "My Bank"
bcup entry set "personal/Banking/My Bank" notes      # asks for the value (hidden)
bcup entry move "personal/Banking/My Bank" personal/General
bcup entry delete "personal/General/My Bank"         # to Trash
bcup group rename personal/Banking Money
bcup group move personal/Money personal/General      # or to the vault root: personal
```

- Secret values never come from arguments: the password of `entry add` comes from `--password-stdin`, `--generate` or a hidden prompt; `entry set <entry> <field>` takes `--stdin` (all of it, so notes can span lines), `--generate` or the prompt.
- `delete` moves to Trash. `--permanent` deletes for good and asks first (`--yes` in scripts); something already in Trash can only be deleted with `--permanent`. Deleting a group takes its contents with it.
- A title that already exists in the target group is refused, so paths stay unambiguous. Moves stay inside one vault. Trash cannot be renamed, moved or deleted.
- `entry add` makes logins; other entry types, tags and attachments are not supported yet.

### Import and export

```sh
bcup import personal --input ~/bitwarden.json --format bitwarden    # into a new group "Import (bitwarden, <date>)"
bcup import personal --input old.csv --format csv --group "Old passwords"
bcup export personal --output ~/personal.csv                         # Buttercup CSV
```

- Formats: `bitwarden`, `buttercup-csv`, `csv` (columns `name`, `url`, `username`, `password`), `keepass-xml`, `keepassxc-csv`, `keeper`, `lastpass`, `1password-1pif`, `1password-1pux`.
- An import goes into a new group of its own, so it never mixes with your groups and one `bcup group delete` undoes it. Files over 50 MiB are refused. Links between entries are kept only when both are in the imported file.
- An export holds every password in plain text. It is written to a new file that only you can read (on Windows, the folder's permissions apply), never printed; an existing file is replaced only with `--force`. Delete it when you are done.

### SSH keys

```sh
bcup ssh add personal/Keys/Server                 # into ssh-agent for an hour
bcup ssh add personal/Keys/Server --lifetime 600 --confirm
```

- The entry's private key goes to `ssh-add` on stdin, never as an argument or into a file. A key with a passphrase: `ssh-add` asks for it.
- The agent keeps the key for `--lifetime` seconds (default 3600, at most 86400), so it does not stay loaded after you lock the vault. `--confirm` makes the agent ask before each use.
- Needs a running agent: `SSH_AUTH_SOCK` set on Linux and macOS, the "OpenSSH Authentication Agent" service on Windows.

### Scripts

- Every command takes `--json` and prints `{ "version": 1, ... }`; an error is `{ "version": 1, "error": { "code", "message" } }`. `version` is the format's version: `bcup --version --json` gives the cli's own as `cli`. `help` stays text.
- Exit codes: 0 ok, 1 error, 2 usage, 3 not found, 4 locked, 5 ambiguous.
- Nothing waits for a terminal that is not there. Without one, a command that would ask exits 2 and names the flag to use instead: `--password-stdin`, `--stdin`, `--generate` or `--yes`.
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
