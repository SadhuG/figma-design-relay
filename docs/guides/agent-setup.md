# Setting up the relay for someone: a guide for AI agents

You are an AI agent, and a person has asked you to set up Figma Design Relay on their computer. Work
through this guide in order. It covers Windows and macOS, because the plugin can only be imported in
the Figma desktop app.

**You are done when** `list_files` returns the Figma file the person has open. Until then, say what is
left rather than that it works.

## Rules

- **The person may not be technical.** Use plain words, and ask for one thing at a time.
- **Ask before you install software, change an AI tool's settings, or replace or delete a folder.** Say
  what you are about to do and why. One yes can cover a list of steps you have shown them.
- **Change only the `figma-design-relay` entry** in a settings file. Keep every other server and
  setting, and make a copy of the file before you edit it by hand.
- **Don't import or run the plugin from the command line.** Those are clicks in Figma. Ask the person
  to do them, unless you can control their screen and they have agreed to that.
- **Never set `FIGMA_DESIGN_RELAY_PORT` in the settings.** The plugin you import here uses port 1994.
- **There is no npm package.** Don't use `npx`, and don't install something with a similar name.
- **Stop if a check fails.** Find the cause with [If something fails](#if-something-fails) before you go
  on.

## Step 1: Ask which option they want

Ask this, unless they have already told you:

> Do you want to:
>
> 1. **Design with it.** Use the relay and its plugin in Figma. Quickest, and nothing to build.
> 2. **Work on the relay too.** Get the source code, so you can use it and also change it.

If they aren't sure, recommend option 1. They can switch later.

## Step 2: Look at what is already there

| Check                  | How                                                                                     |
| ---------------------- | --------------------------------------------------------------------------------------- |
| Operating system       | Windows or macOS. On anything else, stop: there is no Figma desktop app to import into. |
| Node.js                | `node --version` must print 20 or higher                                                |
| Figma desktop app      | Look for it in the installed apps, or ask                                               |
| Git and Bun (option 2) | `git --version` and `bun --version`                                                     |

Offer to install whatever is missing:

- **Node.js**: the current LTS version from <https://nodejs.org>
- **Figma desktop app**: <https://www.figma.com/downloads/>
- **Git**: <https://git-scm.com>
- **Bun**: the command for their system at <https://bun.sh/docs/installation>

A newly installed program may not be found until you open a new terminal.

**Then look for a relay that is already there:**

- a `figma-design-relay` folder in the home folder, or where they keep their projects
- a `figma-design-relay` entry in the settings of any AI tool they use (step 5 lists the files)
- **Figma Design Relay** under **Plugins → Development** in Figma (ask the person)

If you find any of these, go to [If a relay is already there](#if-a-relay-is-already-there). If not, carry
on.

## Step 3, option 1: Download the relay

This puts a `figma-design-relay` folder inside the parent folder: the home folder, unless the
person wants it elsewhere. To change it, edit only the parent line: `$parent = $HOME` on Windows,
`parent="$HOME"` on macOS. It should stay put, because their AI tool and Figma both point
to it. Nothing is put in place until the download has passed its check, and an existing folder is
never overwritten.

**Windows (PowerShell)**

```powershell
$parent = $HOME
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$target = Join-Path $parent 'figma-design-relay'
if (Test-Path $target) { throw "$target already exists" }
$base = 'https://github.com/SadhuG/figma-design-relay/releases/latest/download'
$tmp = Join-Path $env:TEMP ('relay-' + [guid]::NewGuid())
New-Item -ItemType Directory $tmp | Out-Null
Invoke-WebRequest -UseBasicParsing "$base/figma-design-relay.zip" -OutFile "$tmp\figma-design-relay.zip"
Invoke-WebRequest -UseBasicParsing "$base/SHA256SUMS.txt" -OutFile "$tmp\SHA256SUMS.txt"
$expected = ((Get-Content "$tmp\SHA256SUMS.txt") -split '\s+')[0]
$actual = (Get-FileHash "$tmp\figma-design-relay.zip" -Algorithm SHA256).Hash
if ($actual -ne $expected) { throw 'The download does not match its checksum' }
New-Item -ItemType Directory -Force $parent | Out-Null
Expand-Archive "$tmp\figma-design-relay.zip" -DestinationPath $parent
Get-Content "$target\VERSION"
```

**macOS**

```bash
(
  parent="$HOME"
  set -e
  target="$parent/figma-design-relay"
  if [ -e "$target" ]; then
    echo "$target already exists"
    exit 1
  fi
  base=https://github.com/SadhuG/figma-design-relay/releases/latest/download
  tmp=$(mktemp -d)
  cd "$tmp"
  curl -fsSLO "$base/figma-design-relay.zip"
  curl -fsSLO "$base/SHA256SUMS.txt"
  shasum -a 256 -c SHA256SUMS.txt
  mkdir -p "$parent"
  unzip -q figma-design-relay.zip -d "$parent"
  cat "$target/VERSION"
)
```

**Check:** it prints a version number. The folder is ready to run; don't install or build anything
inside it. Go to step 4.

## Step 3, option 2: Get the code and build it

Ask where they keep their projects. If they plan to send changes back and can't write to
`SadhuG/figma-design-relay`, have them fork it on GitHub, and use the fork's address in the `git clone`
line below.

Run every command below one at a time. Start in their projects folder:

```bash
git clone https://github.com/SadhuG/figma-design-relay.git
cd figma-design-relay
```

**Only if it is a fork**, connect it to the original project and bring it up to date:

```bash
git remote add upstream https://github.com/SadhuG/figma-design-relay.git
git pull --ff-only upstream main
```

Then build it. Use Bun for all of it, never npm or yarn. `--frozen-lockfile` stops Bun from changing
the project's own files:

```bash
bun install --frozen-lockfile
cd server
bun install --frozen-lockfile
bun run build
cd ../plugin
bun install --frozen-lockfile
bun run build
cd ..
```

**Check:** `server/dist/index.js`, `plugin/dist/code.js` and `plugin/dist/index.html` exist, and
`git status` shows no changed files.

This clone is the person's **stable** copy. Leave it on `main`, and see
[Before they change code](#option-2-before-they-change-code) at the end.

## Step 4: Check that the server starts

Use the full path to `server/dist/index.js`, with forward slashes on Windows too. The rest of this
guide calls it `<SERVER>`, for example `C:/Users/ana/figma-design-relay/server/dist/index.js`.

Start it with empty input, so it stops again by itself:

**Windows (PowerShell)**

```powershell
'' | node "<SERVER>"
```

**macOS**

```bash
node "<SERVER>" < /dev/null
```

**Check:** the output includes `Starting MCP server (role: LEADER)`, then `Shutting down (stdin end)`.
`FOLLOWER` in place of `LEADER` is fine: another relay is already running. These lines go to the error
stream, which is normal.

## Step 5: Connect their AI tool

Set up the tool the person will design with. That is usually you, but ask: it may be another one, or
several. The rest of this guide calls it **their design tool**. Do steps 7 and 8 for each tool you set
up.

**Claude Code**

```bash
claude mcp add --scope user figma-design-relay -- node "<SERVER>"
```

Check with `claude mcp get figma-design-relay`.

**Codex**

```bash
codex mcp add figma-design-relay -- node "<SERVER>"
```

Then add `tool_timeout_sec = 200` under `[mcp_servers.figma-design-relay]` in `~/.codex/config.toml`.
Codex gives up on a tool after 60 seconds by default, but the relay allows 3 minutes. Check with
`codex mcp list`.

**Tools with a JSON settings file**

| AI tool        | Settings file                                                                                                                      |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Claude Desktop | Windows: `%APPDATA%\Claude\claude_desktop_config.json`<br>macOS: `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Cursor         | `~/.cursor/mcp.json`                                                                                                               |

Add this entry inside `mcpServers`, next to any that are there:

```json
{
  "mcpServers": {
    "figma-design-relay": {
      "command": "node",
      "args": ["<SERVER>"]
    }
  }
}
```

**Check:** read the file back and confirm it is valid JSON, with every earlier entry still there.

**Any other tool:** look up how it adds a local (stdio) MCP server in its current documentation. The
command is `node` and the only argument is `<SERVER>`. Don't guess the file or its format.

## Step 6: Ask the person to add the plugin

Find the full path to `manifest.json` in the `plugin` folder, and send the person this with the real
path filled in:

> 1. Open the **Figma desktop app**, and open any design file.
> 2. From the Figma menu, choose **Plugins → Development → Import new plugin from manifest…**
> 3. Select this file: `<full path to plugin/manifest.json>`
> 4. Then choose **Plugins → Development → Figma Design Relay**. A small window opens. Leave it open.
>
> It may say "Relay lost" for now. That's expected.

Wait for them to say it's done. For option 2, use `plugin/manifest.json` too, not a file inside
`plugin/dist`.

## Step 7: Restart their design tool

The relay's tools appear only after that tool restarts. If the tool is you, this conversation may end, so
send this **before** they restart, with the real names, path and version filled in:

> 1. Quit **<their design tool>** completely and open it again.
> 2. In Figma, run **Plugins → Development → Figma Design Relay** again.
> 3. Paste this into **<their design tool>**:
>
> "Finish setting up Figma Design Relay. Call its list_files tool and tell me the relay's version, each
> file's name and pluginVersion, and any warning. Both versions should be `<version>`, and the relay runs
> from `<SERVER>`. If you can open links, follow step 8 of
> https://github.com/SadhuG/figma-design-relay/blob/main/docs/guides/agent-setup.md"

`<version>` is in `VERSION` (option 1) or `server/package.json` (option 2).

## Step 8: Confirm it works

1. **Their design tool** must call the relay's `list_files` tool itself. It should return the person's open
   file, with the expected version for both the relay and the plugin, and no warning.
2. Ask whether the plugin window says **Live on port 1994**. **Leader · 1 follower** or similar is fine
   too: several AI tools are sharing the relay.

Then tell the person:

- which file is connected, and which version they have
- to run the plugin in each file they want the AI tool to reach, and to leave its window open
- that the AI tool can edit their files directly, and that Figma's undo works on its edits
- where the relay folder is, and that it needs to stay there
- something to try, such as "Look at the frame I selected and suggest a clearer layout"

If you will be the one designing, first read the [agent guide](agent-guide.md). It explains how to work
through the relay without the common mistakes.

## Option 2: before they change code

Don't change code in the stable clone. Each change gets its own folder, port and plugin:

```bash
git fetch origin
git worktree add --no-track -b feat/<name> ../figma-design-relay-<name> origin/main
cd ../figma-design-relay-<name>
bun scripts/dev-slot.mjs
```

In a fork, replace `origin` with `upstream` in both places, so the change starts from the latest code.

Then build it with the build commands in step 3 (option 2). The script prints build commands too, but
they don't work in Windows PowerShell. Use what it prints for the rest: the manifest to import (this
time it **is** the one in `plugin/dist`) and the entry to add to the AI tool. Keep the stable plugin and entry as they are.

Read [`.claude/CLAUDE.md`](../../.claude/CLAUDE.md) before your first edit. It maps the code and holds
the project's rules. `bun run check` in the top folder runs every test and build. Pull requests go to
the `dev` branch of `SadhuG/figma-design-relay`.

## If a relay is already there

**Stop and show the person what you found**: each folder, each AI tool's entry and the path it uses, and
the plugin in Figma. Ask what they want before you change anything. A folder with a `VERSION` file is
option 1. One with a `.git` folder is option 2, and may hold their own work.

Whatever they choose:

- **Never delete or overwrite a relay folder.** Keep the old one until the new one has passed step 8, then
  let the person decide. Never suggest deleting a source code folder.
- **Keep a copy of each settings file before you change it**, and tell the person where it is. Undoing
  means putting back that entry, the old folder and the old plugin.
- **End with one entry per AI tool, all pointing to the same folder, and one Figma Design Relay plugin**,
  imported from that folder.
- **Restart every AI tool that uses the relay, not just theirs.** They share one running relay, and it stays
  on the old version until they have all quit. In line 1 of the step 7 message, name each of those tools and
  ask the person to quit them all before opening any again.
- **If it isn't one of the simple cases below**, such as several copies, a broken entry or a clone with
  changes, explain what you see, suggest a plan, and wait for a yes.

**Finish a setup that was never completed:** run step 4 on the folder, then do whatever is missing from
step 5 on.

**Update, option 1:** if `VERSION` already matches the
[latest release](https://github.com/SadhuG/figma-design-relay/releases/latest), there is nothing to do.
Otherwise:

1. Download the new version with the step 3 script, with its parent line changed to a new, empty folder.
   Run step 4 on it.
2. Have the person quit the other AI tools that use the relay, and keep them closed until step 7's message.
   You stay open to do the swap.
3. Rename the old folder to a name that isn't taken, such as `figma-design-relay-old`. If it won't rename,
   a running relay is holding it: give the person steps 3 and 4 to do by hand with every AI tool closed.
4. Move the new folder to **exactly** the old path, with the old name. Every setting then still works.
5. Do steps 7 and 8, with every AI tool named in the step 7 message. Add where the old folder is now.

**Update, option 2:** if `git status` shows changes or a branch other than `main`, stop and ask. Otherwise
run `git pull --ff-only` (in a fork, `git pull --ff-only upstream main`), build again as in step 3, then do
steps 7 and 8, with every AI tool named in the step 7 message.

**Switch between the options:** do step 3 for the new option in a different parent folder, then step 4.
Change the existing entry to the new path in every AI tool that used the old one. In Claude Code, remove
the entry first with `claude mcp remove figma-design-relay --scope <scope>`, using the scope that
`claude mcp get figma-design-relay` shows, and add it back in that same scope. Have the person remove the
old plugin from **Plugins → Development**, then do steps 6 to 8, with every AI tool named in the step 7
message.

## If something fails

| What you see                                    | Cause and fix                                                                                                                                                                                                                          |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The AI tool can't start `node`                  | Desktop apps may not see the same programs as a terminal. Use the full path to Node as the command: `which node` (macOS) or `where.exe node` (Windows).                                                                                |
| `Cannot find module`                            | If it names `dist/index.js`, the path in the settings is wrong, or option 2 hasn't been built. If it names a package, the folder is incomplete: unzip again (option 1), or run `bun install --frozen-lockfile` in `server` (option 2). |
| `list_files` returns an empty list              | The relay works, but no plugin is connected. Ask the person to run the plugin and leave its window open.                                                                                                                               |
| The plugin says **Relay lost**                  | The plugin isn't connected. Open `http://127.0.0.1:1994/ping`. No answer means no relay is running: check its settings and its MCP log, and restart it. If there is an answer, ask the person to press **Retry now**.                  |
| Port 1994 answers, but not with `"status":"ok"` | Another program is using the port. Find out which and tell the person. Don't stop it yourself, and don't change the relay's port, because the plugin can't follow.                                                                     |
| `list_files` warns that versions differ         | An old relay is still running, or Figma has the old plugin. Quit every AI tool that uses the relay, open one again and re-run the plugin. If the plugin is still old, import it again from the new folder.                             |
| Two **Figma Design Relay** plugins in the menu  | Find out which folder each is from. Keep the one from the folder the AI tool uses, and have the person remove the other.                                                                                                               |
| No **Import new plugin from manifest…**         | They are in the browser. It needs the Figma desktop app.                                                                                                                                                                               |
