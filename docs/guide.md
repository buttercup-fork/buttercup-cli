# Buttercup CLI user guide

How the cli behaves, for people and for scripts: what each feature does and where it stops, what `--json` prints, the exit codes, and what the cli does to keep your secrets safe. `bcup help` is the reference for every command and option; this guide does not repeat it.

- [Vaults and entries](#vaults-and-entries)
- [Secrets for other programs](#secrets-for-other-programs)
- [Scripting](#scripting)
- [Security](#security)

## Vaults and entries

An entry is `Vault/Group/.../Title`; with one vault, the vault part can be left out (`bcup get Email/GitHub`). When two entries share a title, the cli lists their ids: name one with `--id`.

- `get` and `copy` take `--field`: `password` (the default), `username`, `url`, `notes`, or the name of any other field.
- `copy` clears the clipboard after 30 seconds (`--clear-after`, 1 to 600), but only if it still holds the copied value. It needs `wl-clipboard` (Wayland), or `xclip` or `xsel` (X11) on Linux. On Windows the copy is marked so clipboard history (Win+V) and cloud clipboard skip it; a clipboard manager on Linux or macOS can keep its own copy.
- `otp` supports time-based codes (TOTP). An entry with several codes needs `--field`.
- `search` looks at titles, usernames and URLs only, in unlocked vaults, outside Trash. Every term must match.

### WebDAV

```sh
bcup vault add https://dav.example.com/files/me/Vaults/personal.bcup --username me
bcup vault add https://dav.example.com/files/me/Vaults/new.bcup --username me --create
printf '%s\n%s\n' "$MASTER" "$DAV" | bcup vault add https://dav.example.com/v.bcup --username me --password-stdin
```

- The URL names the vault file. The cli asks for the vault's master password (`Vault password:`), then the WebDAV password (`WebDAV password:`). With `--password-stdin` they are two lines, master first. Without `--username` the server is used without signing in.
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

## Secrets for other programs

### bcup run

`bcup run` starts a program with secrets from your vault as environment variables, so they don't have to sit in a plaintext `.env` file:

```sh
bcup run --env personal/Dev/MyApp -- npm start      # MyApp's custom fields become variables
bcup run --env-file .env -- ./deploy.sh             # .env: DB_PASSWORD=bcup://personal/Dev/Database/password
```

- `--env <entry>`: each custom field of the entry becomes a variable named like the field (`API_KEY`, `DATABASE_URL`). Title, username, password, URL, notes and the other built-in fields are left out; name them with a reference instead. A field whose name is not a variable name (letters, digits and `_`, not starting with a digit) is an error.
- `--env-file <file>`: `NAME=value` lines, with `#` comments, blank lines, an optional `export ` and single or double quotes. A value `bcup://Vault/Group/.../Entry/field` is looked up (`password`, `username`, `url`, `notes` or a field's name; the vault part can be left out when you have one vault; write a `/` inside a title as `%2F`). Nothing else is expanded: `$HOME` and `${VAR}` stay as they are. `bcup://` values in your own environment are looked up too.
- If two of them set the same variable, `--env` wins over `--env-file`, which wins over your environment. Two `--env` entries that set one variable is an error (exit 5).
- Every value is fetched in one request before the program starts. If anything is missing or a vault is locked, the program does not start (exit 3 or 4), and the message names what is missing (the entry or field) or the locked vault, never a value.
- The program starts without a shell, and its exit code is `bcup run`'s. A program ended by a signal gives 128 plus the signal's number. Ctrl+C, `SIGTERM` and `SIGHUP` reach the program.
- PowerShell drops a bare `--` when it calls a script, and npm installs `bcup` on Windows as one (`bcup.ps1`). In PowerShell, write it quoted: `bcup run --env x '--' npm start`.
- Everything after `--` is the program's, `--json` included. Your shell expands variables before bcup starts, so `bcup run --env x -- echo $API_KEY` prints your shell's `API_KEY`, not the vault's: run `bcup run --env x -- sh -c 'echo "$API_KEY"'` instead.
- The program is looked up in the folders on your `PATH`, never in the current folder; give a path (`./deploy.sh`) to run one from there.
- Windows: `.exe` and `.com` programs run directly. `npm`, `npx`, `pnpm` and `yarn` are `.cmd` files, which only run through `cmd.exe`: allow that with `--allow-batch`. bcup then escapes every argument for `cmd.exe`, and refuses an argument with `%`, `!` or a line break, which `cmd.exe` would expand.
- A vault you share with other people should not be able to run code on your computer, so an `--env` entry cannot set `PATH`, `PATHEXT`, `ComSpec`, `NODE_OPTIONS`, `LD_*` or `DYLD_*`. Allow one by name with `--allow-var NODE_OPTIONS`. Variables you name yourself in an `--env-file` are not limited.
- Environment variables are better than a `.env` file on disk, but they are not a wall: other programs running as you can read a process's environment. And while a vault is unlocked, any program running as you can ask the daemon for its secrets (see [Security](#security)), with or without `bcup run`.
- Node.js 24 checks every `--env-file` on its own command line, even after the script name, and stops with exit 9 when the file does not exist. It does not load the file. So a missing `--env-file` gives Node's own "not found" instead of bcup's exit 3.

### Moving a .env file into the vault

```sh
bcup env import personal/Dev/MyApp --input .env --create   # a new entry from the file
bcup env import personal/Dev/MyApp --input .env.new --replace
bcup env show personal/Dev/MyApp                           # the variable names
bcup env show personal/Dev/MyApp --reveal                  # NAME=value lines
```

- `env import` reads the file with `bcup run`'s `--env-file` rules and stores each variable as a custom field of the entry, ready for `bcup run --env`. Delete the `.env` file afterwards: bcup does not delete it for you, and reminds you.
- A new entry needs `--create`, so a typo in the path does not make one. A variable the entry already has with another value is refused unless `--replace`, and then nothing is imported. Variables the file does not name stay as they are.
- Refused before anything is saved: names of built-in fields (`title`, `username`, `password`, `URL`, `notes`), `bcup://` values (keep references in an env file for `bcup run --env-file`), and files over 1 MiB.
- `env show` prints names only. `--reveal` prints `NAME=value` lines that `--env-file` reads back to the same values. A value with a line break cannot be one line, so it is shown only with `--json`.

### Tokens for command-line tools

A preset says which environment variable a tool reads its token from, so the token stays in your vault instead of the tool's own config file. `bcup setup` prints a shell function for your shell's startup file; from then on the tool gets the token from the vault each time it runs:

```sh
bcup setup gh personal/Tokens/GitHub --shell bash   # prints the function for ~/.bashrc
gh pr list                                          # runs as bcup run --preset gh --entry personal/Tokens/GitHub -- gh pr list
bcup run --preset aws --entry personal/Tokens/AWS -- aws s3 ls   # or without a function
bcup preset list                                    # the presets
```

| Preset | Program | Variables (entry field) |
|---|---|---|
| `gh` | `gh` | `GH_TOKEN` (password) |
| `gh-enterprise` | `gh` | `GH_ENTERPRISE_TOKEN` (password) |
| `glab` | `glab` | `GITLAB_TOKEN` (password) |
| `aws` | `aws` | `AWS_ACCESS_KEY_ID` (username), `AWS_SECRET_ACCESS_KEY` (password), `AWS_SESSION_TOKEN` (field `AWS_SESSION_TOKEN`, if the entry has it) |
| `npm` | `npm` | `NPM_TOKEN` (password); only for `publish`, `unpublish`, `deprecate`, `dist-tag`, `access`, `owner`, `whoami` |
| `cargo` | `cargo` | `CARGO_REGISTRY_TOKEN` (password); only for `publish`, `yank`, `owner` |
| `twine` | `twine` | `TWINE_PASSWORD` (password), `TWINE_USERNAME` (username, if any); only for `upload` |
| `wrangler` | `wrangler` | `CLOUDFLARE_API_TOKEN` (password), `CLOUDFLARE_ACCOUNT_ID` (field `CLOUDFLARE_ACCOUNT_ID`, if any) |
| `doctl` | `doctl` | `DIGITALOCEAN_ACCESS_TOKEN` (password) |
| `flyctl` | `flyctl`, `fly` | `FLY_ACCESS_TOKEN` (password) |
| `netlify` | `netlify`, `ntl` | `NETLIFY_AUTH_TOKEN` (password) |
| `heroku` | `heroku` | `HEROKU_API_KEY` (password) |
| `sentry-cli` | `sentry-cli` | `SENTRY_AUTH_TOKEN` (password) |
| `terraform` | `terraform` | `TF_TOKEN_app_terraform_io` (password) |
| `openai`, `anthropic`, `huggingface` | any | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `HF_TOKEN` (password) |

- `setup` checks that the entry has the fields, without any value leaving the daemon, and prints one function. It writes no file: add the line to your startup file yourself (`~/.bashrc`, `~/.zshrc`, `~/.config/fish/config.fish` or `$PROFILE`). `--shell` picks bash, zsh, fish or powershell (default: PowerShell on Windows, else `$SHELL`). A preset for any program needs `--program python` (or whichever program).
- The function holds the entry's path, never a secret. The path goes in as you typed it only when it is plain letters, digits, spaces and `. , : + @ / _ -`; any other path, such as a title from a shared vault with quotes in it, is written as the entry's id, so nothing from a vault can run as code when your shell starts.
- `npm` on Windows is a `.cmd` file: run `bcup setup npm ... --allow-batch`, and the function carries `--allow-batch` where you can see it. npm reads the token through `.npmrc`: add `//registry.npmjs.org/:_authToken=${NPM_TOKEN}` there once.
- A preset runs only its own programs (`bcup run --preset gh -- node` is refused before the vault is asked), reads only its own fields of the one entry, and removes every name of the same credential from the program's environment first, so an old `GITHUB_TOKEN` or `AWS_SESSION_TOKEN` in your shell does not mix in.
- Presets with a command list (`npm`, `cargo`, `twine`) give the token only to those first arguments. `npm install` runs without it, so the install scripts of your dependencies never see your publish token.
- Preset values rank like `--env`: they beat `--env-file` and your environment, and a variable that `--env` also sets is an error (exit 5).
- Your own presets: `~/.buttercup/cli/presets/<name>.json`, for example `{ "programs": ["mytool"], "variables": { "MYTOOL_TOKEN": { "field": "password" } } }`. Other keys: `"optional": true` on a variable, `clear` (more variable names to remove), `commands` and `note`. A preset cannot set `PATH`, `NODE_OPTIONS`, `LD_*` and the other loader variables, nor a variable that chooses where the token is sent (names ending in `_HOST`, `_URL`, `_URI`, `_ENDPOINT` or `_SERVER`), and it cannot reuse a shipped preset's name.
- A token in the environment goes to everything the tool starts: `git` under `gh`, and `gh` extensions, which are other people's code. And it beats the tool's own login (`gh auth login` and the like). For `cargo`, `twine`, `wrangler`, `netlify` and `sentry-cli` the tools' documentation does not say whether it does, so a saved login may win there. `doctl` uses it only in its default context.
- These checks catch mistakes, not attackers: while a vault is unlocked, any program running as you can ask the daemon for any entry (see [Security](#security)). docker, git and AWS have their own way to ask for credentials: see the next section.

### Credential helpers: docker, git and AWS

These tools ask a helper program for credentials when they need them, so nothing sits in their config files or your environment. You name the entry for each registry, server or profile; bcup never picks one by an entry's URL. The entry's username and password are what the tool gets.

```shell
# docker: bcup keeps the registry -> entry map, you add the printed credHelpers line to ~/.docker/config.json
bcup helper docker registry.example.com Work/Tokens/Registry
# git: prints a [credential "https://..."] section for ~/.gitconfig
bcup helper git https://git.example.com Work/Tokens/Git
# AWS: prints a profile with credential_process for ~/.aws/config
#   (username = access key id, password = secret key, optional AWS_SESSION_TOKEN field)
bcup helper aws work Work/Tokens/AWS
```

- Each command checks the entry has a username and a password (no value leaves the daemon), and prints the tool's lines with the entry's id, never its title. It edits none of the tools' files. `bcup helper list` shows the docker registries; `bcup helper docker <registry> --remove` drops one.
- Helpers only read. git's "store" and "erase" are ignored; docker's are refused, so skip `docker login` and `docker logout` for a registry bcup serves.
- When the daemon is not running or the vault is locked, a helper says so and gives nothing: it never asks for your master password and never starts the daemon. git then falls back to its usual prompt; docker and AWS report an error. Run `bcup unlock` and try again.
- Helper requests do not count as use, so the daemon still stops after its idle time even while an editor fetches with git in the background.
- AWS is told the keys expire in 15 minutes, so it asks again then, and a locked vault takes effect within that time. `AWS_ACCESS_KEY_ID` and the other `AWS_*` variables, when set, win over `credential_process`.
- The git and AWS lines name your Node and bcup by full path, so a program called `bcup` in the folder where you run git or aws cannot answer instead (Windows looks in that folder first). Run the `bcup helper` command again after you upgrade Node or move bcup. docker finds `docker-credential-bcup` on your PATH; npm installs it next to `bcup`.
- git answers only `https://` and the exact host in the section (with its port); the empty `helper =` line drops helpers set before it for that server, such as Git Credential Manager, so git asks bcup alone. A username or password with a line break is refused.
- The same limit as presets: these steps guard against mistakes, and any program running as you can ask an unlocked daemon for any entry.

### Secrets in config files

`bcup inject` fills a template's `{{ bcup://... }}` placeholders with values from your vault, for config files a program reads itself:

```sh
bcup inject -i config.yml.tpl -o config.yml        # a new file only you can read
bcup inject -i deploy.yaml.tpl -o - | kubectl apply -f -   # or straight into a pipe, no file
```

```yaml
# config.yml.tpl
database:
  password: {{ bcup://personal/Dev/Database/password }}
  api_key: {{ bcup://personal/Dev/My App/API_KEY }}
name: {{ .Values.name }}            # not bcup://: left as it is
```

- Only placeholders whose content starts with `bcup://` are replaced. Other `{{ ... }}` (Helm, Jinja, GitHub Actions) and everything else in the file stay exactly as they are, line endings included. Paths work as in `bcup run`: spaces inside titles are fine, `%2F` is a `/` inside a title, and the vault part can be left out when you have one vault.
- Values go in exactly as stored. A value with quotes or line breaks (a private key, for example) can break a YAML or JSON file, so quote it in the template where the format needs that.
- Every value is fetched in one request first. If one is missing or a vault is locked, nothing is written (exit 3 or 4), and the message names what is missing (the entry or field) or the locked vault, never a value. A reference that is written wrong is named by its template line.
- `--output` is always needed. A file is written like an export: a new file that only you can read (on Windows, the folder's permissions apply), never through a link, and an existing one is replaced only with `--force`. Delete it when you are done. `-o -` prints the result instead, for a pipe; it cannot be combined with `--json`.
- The template cannot be its own output, and templates over 10 MiB are refused.

## Scripting

### Output

- Every command takes `--json` and prints one JSON object on stdout: `{ "version": 1, ... }`. `version` is the format's version, not the cli's; `bcup --version --json` gives the cli's own as `cli`. `help` stays text.
- An error is `{ "version": 1, "error": { "code": "...", "message": "..." } }` on stdout, with the exit code below. Without `--json`, the message goes to stderr as `bcup: <message>`.
- Text output shows control characters in vault text (titles, usernames, URLs, group names) as `\xNN`, so a shared vault cannot send your terminal commands through them. `--json` carries the text as it is (JSON escapes it), and `get` prints the value it was asked for unchanged.
- Messages name a vault, entry, field, variable or line, never a secret value. `--verbose` adds a stack trace for unexpected errors (not for usage or not-found errors).
- `--json` belongs to bcup only before `--` in `bcup run`: everything after `--` is the program's.

### Exit codes

| Exit | `error.code` | Meaning |
|---|---|---|
| 0 | | Done |
| 1 | `error`, `exists` | Failed; `exists`: the file, title, group or vault name is already taken (`--force` replaces an output file) |
| 2 | `usage` | Wrong arguments or options, or a prompt with no terminal to ask on |
| 3 | `not_found` | No such vault, group, entry or field |
| 4 | `locked` | The vault is locked: `bcup unlock` |
| 5 | `ambiguous` | Several entries match the path (use `--id`), or two `--env` entries set one variable |

`bcup run` exits with its program's code, and with 128 plus the signal's number when a signal ended the program. `bcup credential git|aws` and `docker-credential-bcup` follow their tool's protocol instead (see Credential helpers).

### Input and prompts

- Nothing waits for a terminal that is not there. Without one, a command that would ask exits 2 and names the flag to use instead: `--password-stdin`, `--stdin`, `--generate` or `--yes`.
- `--password-stdin` reads the master password from stdin, for example `bcup unlock personal --password-stdin < secret-file` (for a WebDAV vault with `--username`, the WebDAV password on the second line). `entry set --stdin` takes all of stdin less one final line break, so notes can span lines.
- In PowerShell, write `'--'` quoted before the program of `bcup run`: PowerShell drops a bare `--` when it calls a script, and npm installs `bcup` on Windows as `bcup.ps1`. Without it, `bcup run` stops with a usage error that says the `--` is missing.

### JSON output per command

Every object also has `"version": 1`. Shorthand: `vault` is `{ id, name }`, `vault+` is `{ id, name, status, type }` (`status` such as `locked` or `unlocked`; `type`: `file` or `webdav`), `entry` is `{ id, title }`, `group` is `{ id, title }`, `summary` is `{ id, title, type, username, url }` (no secrets). `path` is the item's `Vault/Group/.../Title`.

| Command | Prints |
|---|---|
| `status` | `daemon: { running }`, `vaults: [vault+]` |
| `list` | `vault`, `group` (`null` at the vault root), `groups: [{ id, title, groups, entries }]`, `entries: [summary]` |
| `get` | `vault`, `entry`, `field`, `value` |
| `copy` | `vault`, `entry`, `field`, `copied: true`, `clearAfter` (seconds); never the value |
| `otp` | `vault`, `entry`, `field`, `code`, `period`, `remaining` (seconds); never the OTP secret |
| `search` | `results: [{ vault, path, entry: summary }]`, `skipped: [vault]` (locked vaults, not searched) |
| `generate` | `password`, `length` |
| `unlock` | `vault: vault+` |
| `lock` | `locked: [vault]` |
| `vault add` | `vault: vault+` |
| `vault list` | `vaults: [vault+]` |
| `vault remove` | `removed: vault` |
| `entry add` | `vault`, `entry`, `path` |
| `entry edit` | `vault`, `entry`, `path` |
| `entry set` | `vault`, `entry`, `path`, `field`; never the value |
| `entry unset` | `vault`, `entry`, `path`, `field` |
| `entry move` | `vault`, `entry`, `path` (the new one) |
| `entry delete` | `vault`, `entry`, `path`, `deleted`: `trash` or `permanent` |
| `group add` | `vault`, `group`, `path` |
| `group rename` | `vault`, `group`, `path` |
| `group move` | `vault`, `group`, `path` |
| `group delete` | `vault`, `group`, `path`, `deleted`: `trash` or `permanent` |
| `export` | `vault`, `output` (the file); never the contents |
| `import` | `vault`, `group` (the new one), `path`, `imported: { groups, entries }` |
| `ssh add` | `vault`, `entry`, `lifetime`, `confirm`; never the key |
| `run` | Nothing of its own once the program starts: the program's output is the output. Errors before that are JSON as above |
| `inject` | `output`, `references` (how many were filled); with `-o -`, the filled template instead (no `--json`) |
| `env import` | `vault`, `entry`, `path`, `added`, `replaced`, `unchanged` (variable names) |
| `env show` | `vault`, `entry`, `names`; with `--reveal`, `variables: { NAME: value }` instead |
| `setup` | `preset`, `shell`, `program`, `line` (the function), `fields: { VARIABLE: present }`, `vault`, `entry` |
| `preset list` | `presets: [{ name, source, programs, variables, commands? }]` (`source`: `builtin` or `user`; `programs`: `null` for any program) |
| `helper docker` | `registry`, `entry: { id }`, `credHelpers`; with `--remove`, `registry`, `removed` |
| `helper git` | `host`, `entry: { id }`, `gitconfig` (the section) |
| `helper aws` | `profile`, `entry: { id }`, `config` (the profile) |
| `helper list` | `docker: [{ registry, entry: { id } }]` |
| `credential git` | git's credential protocol, not JSON |
| `credential aws` | AWS `credential_process` JSON, not this format |
| `daemon stop` | `stopped` |

## Security

What the cli does to keep your secrets safe, and where that stops. Vault encryption is Buttercup core's; the cli adds none of its own.

### The daemon

The first command starts a background daemon that keeps your vaults open; the other commands are clients of it.

- It listens on `127.0.0.1` only, on a port the system picks, and only on `/`.
- Every request needs a random 32-byte token, written to `~/.buttercup/cli/daemon.json` when the daemon starts and deleted when it stops. The file is readable only by you: mode 0600 in a 0700 folder on Linux and macOS; on Windows it sits in your user profile, whose permissions already keep other users out. Tokens are compared in constant time.
- Before sending a command, the cli asks the daemon to prove, on the same connection, that it holds the token (an HMAC of a fresh random challenge). A program that took the port after the daemon stopped gets nothing: not the command and not your master password.
- A request with a `Host` other than `127.0.0.1:<port>` or with any `Origin` header is refused, so a web page cannot reach the daemon, even through DNS rebinding. Bodies over 1 MiB are refused; slow requests time out.
- The daemon stops after 10 minutes without use and locks everything, since the open vaults live only in its memory. Change the time with `daemon.ttl` (for example `"30m"`) in `buttercup-cli.json` in `configstore` under your config folder (`$XDG_CONFIG_HOME`, else `~/.config`). Credential helper requests do not count as use. `bcup daemon stop` stops it at once.
- The daemon starts with only the environment it needs (`PATH`, your home and config folders, temp folders), not your whole shell environment.

### What crosses the connection

Only to the daemon on `127.0.0.1`, over plain HTTP: it never leaves the computer.

- **To the daemon:** master passwords (`unlock`, `vault add`), WebDAV passwords, values you set (`entry add`, `entry set`, `env import`), file paths for `import` (the daemon reads the file itself).
- **From the daemon:** only what a command asked for: one field (`get`, `copy`, `ssh add`), a one-time code (the OTP secret stays in the daemon), the values a `bcup run`, `bcup inject` or credential helper names, `env show --reveal`'s variables, an export's CSV.
- **Names only:** `list`, `search`, `status`, `env show` and the checks of `setup` and `bcup helper` get titles, usernames, URLs and field names, never a password or other secret field.

### Files on disk

| File | What | Who can read it |
|---|---|---|
| `~/.buttercup/cli/daemon.json` | The daemon's port, process id and token, while it runs | You only |
| `~/.buttercup/cli/sources.json` | Your vaults' connection details (file path, WebDAV URL and password), encrypted with each vault's master password | You only |
| `~/.buttercup/cli/cache.json` | Offline copies of the vaults, encrypted as the vault files are | You only |
| `~/.buttercup/cli/helpers.json` | Docker registry to entry id, no secrets | You only |
| `~/.buttercup/cli/presets/` | Your own presets | As you made them |
| `export` and `inject` output | Secrets in plain text | You only: a new file with mode 0600 (on Windows, the folder's permissions apply), never written through a link; an existing file is replaced only with `--force` |

"You only" is mode 0600 on Linux and macOS; on Windows these files are in your user profile.

### Secrets never in arguments

A command's arguments are visible to other programs: on Linux to every user (`ps`), on every system to programs running as you, and they end up in shell history. So the cli never takes a secret as an argument, and never hands one to another program as one:

- Master passwords: `--password-stdin` or a hidden prompt. Values of `entry add` and `entry set`: `--password-stdin`, `--stdin`, `--generate` or the prompt.
- A WebDAV URL with a username or password in it is refused.
- `copy` gives the value to the clipboard tool on stdin; `ssh add` gives the key to `ssh-add` on stdin; `bcup run` passes values as environment variables; presets, `setup` and the credential helpers carry an entry's path or id, never its value.

### Environment variables

`bcup run` and presets put secrets in a program's environment. That beats a `.env` file on disk, but it is not a wall: programs running as you (and administrators) can read a process's environment, and the program passes it to everything it starts. The sections on `bcup run` and presets above say what bcup does to narrow this.

### The clipboard

- `copy` clears the clipboard after 30 seconds (`--clear-after`, 1 to 600), but only if it still holds the copied value, so you do not lose something you copied since. The clearing is done by a small background copy of bcup that gets only a salted hash of the value, never the value.
- Until then, any program running as you can read the clipboard.
- On Windows the copy carries the formats that tell clipboard history (Win+V) and cloud clipboard to skip it, as Buttercup desktop does.
- Other clipboard history and sync keep their own copies, which bcup cannot clear: clipboard managers on Linux and macOS, and remote desktop sessions that share the clipboard. Use `get` in a pipe, or `bcup run`, where you can.

### What the cli does not protect against

- **Programs running as you while a vault is unlocked.** They can read `daemon.json` and ask the daemon for any entry, with or without `bcup run`. The checks of presets and credential helpers catch mistakes, not attackers. Lock (`bcup lock --all`) or stop the daemon when you step away; it stops by itself after its idle time.
- **Administrators and malware with your rights**, which can read the daemon's memory, your keystrokes or your screen. A lock alone may leave credentials in the daemon's memory; `bcup daemon stop` ends the process and its memory with it.
- **Shared vaults.** Someone who can edit a vault you open can write any title or value into it. The cli never runs a title as code and never prints one into a shell line, and an `--env` entry cannot set `PATH`, `NODE_OPTIONS` and the other loader variables; but a value you hand to a program is that program's to use. Open shared vaults only from people you trust to edit them.
