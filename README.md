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

### Secrets for programs

`bcup run` starts a program with secrets from your vault as environment variables, so they don't have to sit in a plaintext `.env` file:

```sh
bcup run --env personal/Dev/MyApp -- npm start      # MyApp's custom fields become variables
bcup run --env-file .env -- ./deploy.sh             # .env: DB_PASSWORD=bcup://personal/Dev/Database/password
```

- `--env <entry>`: each custom field of the entry becomes a variable named like the field (`API_KEY`, `DATABASE_URL`). Title, username, password, URL, notes and the other built-in fields are left out; name them with a reference instead. A field whose name is not a variable name (letters, digits and `_`, not starting with a digit) is an error.
- `--env-file <file>`: `NAME=value` lines, with `#` comments, blank lines, an optional `export ` and single or double quotes. A value `bcup://Vault/Group/.../Entry/field` is looked up (`password`, `username`, `url`, `notes` or a field's name; the vault part can be left out when you have one vault; write a `/` inside a title as `%2F`). Nothing else is expanded: `$HOME` and `${VAR}` stay as they are. `bcup://` values in your own environment are looked up too.
- If two of them set the same variable, `--env` wins over `--env-file`, which wins over your environment. Two `--env` entries that set one variable is an error (exit 5).
- Every value is fetched in one request before the program starts. If anything is missing or a vault is locked, the program does not start (exit 3 or 4), and the message names the variable, never its value.
- The program starts without a shell, and its exit code is `bcup run`'s. A program ended by a signal gives 128 plus the signal's number. Ctrl+C, `SIGTERM` and `SIGHUP` reach the program.
- PowerShell drops a bare `--` when it calls a script, and npm installs `bcup` on Windows as one (`bcup.ps1`). In PowerShell, write it quoted: `bcup run --env x '--' npm start`.
- Everything after `--` is the program's, `--json` included. Your shell expands variables before bcup starts, so `bcup run --env x -- echo $API_KEY` prints your shell's `API_KEY`, not the vault's: run `bcup run --env x -- sh -c 'echo "$API_KEY"'` instead.
- The program is looked up in the folders on your `PATH`, never in the current folder; give a path (`./deploy.sh`) to run one from there.
- Windows: `.exe` and `.com` programs run directly. `npm`, `npx`, `pnpm` and `yarn` are `.cmd` files, which only run through `cmd.exe`: allow that with `--allow-batch`. bcup then escapes every argument for `cmd.exe`, and refuses an argument with `%`, `!` or a line break, which `cmd.exe` would expand.
- A vault you share with other people should not be able to run code on your computer, so an `--env` entry cannot set `PATH`, `PATHEXT`, `ComSpec`, `NODE_OPTIONS`, `LD_*` or `DYLD_*`. Allow one by name with `--allow-var NODE_OPTIONS`. Variables you name yourself in an `--env-file` are not limited.
- Environment variables are better than a `.env` file on disk, but they are not a wall: other programs running as you can read a process's environment. And while a vault is unlocked, any program running as you can ask the daemon for its secrets (see How it works), with or without `bcup run`.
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
- These checks catch mistakes, not attackers: while a vault is unlocked, any program running as you can ask the daemon for any entry (see How it works). docker, git and AWS have their own way to ask for credentials: see the next section.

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
- Every value is fetched in one request first. If one is missing or a vault is locked, nothing is written (exit 3 or 4), and the message names the template line, never a value.
- `--output` is always needed. A file is written like an export: a new file that only you can read (on Windows, the folder's permissions apply), never through a link, and an existing one is replaced only with `--force`. Delete it when you are done. `-o -` prints the result instead, for a pipe; it cannot be combined with `--json`.
- The template cannot be its own output, and templates over 10 MiB are refused.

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
