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
- **Never set `FIGMA_DESIGN_RELAY_PORT` in the settings.** The plugin always uses port 1994.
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

**First look for `figma-design-relay-setup.md` in the home folder.** It is a note from an earlier setup,
update or switch that didn't finish, and it may be the only record of how to go back. Read it, tell the
person what it says, and carry on from there instead of starting again. Never overwrite it
with a new one: if the person says it is out of date, rename it and keep it.

If they want something else now, close the unfinished work first:

- **An update or switch:** finish it, or [go back](#going-back-to-the-old-version).
- **A new setup:** finish it, or, if the person agrees, undo only what the note says was done. Put each
  entry that was changed back exactly as the note has it, remove the entries that were new, and ask them
  to remove the plugin from **Plugins → Development** if they imported it. If the note says that
  an older one was removed, have them import that one again from its path in the note. If it has no path,
  remind them that this one can't be put back, as they accepted. Ask before deleting the new
  folder, and never delete a source code folder yourself. If anything couldn't be put
  back, tell the person what. Then rename the note, keep it, and start again.

Then check these before changing anything:

| Check                     | How                                                                                                                                                                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Operating system          | Windows or macOS. On anything else, stop: there is no Figma desktop app to import into.                                                                                                                                                          |
| Node.js                   | `node --version` must print 20 or higher                                                                                                                                                                                                         |
| Figma desktop app         | Look for it in the installed apps, or ask                                                                                                                                                                                                        |
| Git and Bun (option 2)    | `git --version` and `bun --version`                                                                                                                                                                                                              |
| An existing relay folder  | Look for `figma-design-relay` in the home folder                                                                                                                                                                                                 |
| An existing setup         | Look for a `figma-design-relay` entry in **every** AI tool on this computer, not only the one they asked about (step 5 lists the files; ask which others they use). Note the path each one uses. Claude Code can have one per folder: see step 5 |
| A relay running right now | Open `http://127.0.0.1:1994/ping`. A relay answers `{"status":"ok","version":"…"}`                                                                                                                                                               |

Offer to install whatever is missing **before you go on**, because the checks below need Node.js:

- **Node.js**: the current LTS version from <https://nodejs.org>
- **Figma desktop app**: <https://www.figma.com/downloads/>
- **Git**: <https://git-scm.com>
- **Bun**: the command for their system at <https://bun.sh/docs/installation>

A newly installed program may not be found until you open a new terminal.

Then compare what is there with the option they chose. **The copy in use is the one the AI tool's entry
points to**, wherever it is. If there is a working entry, ignore any other relay folder you find: it may
be an older copy the person kept.

The rest of this step only **chooses** what to do. Write the choice down, and don't start on it until you
have asked about the plugin and saved the setup note, at the end of this step.

If their design tool has no entry that points to a working copy, run step 4 on each folder that another AI
tool's entry points to, wherever it is, and on any relay folder you found:

- **Another AI tool uses the folder, and it passes:** it is the copy in use, so carry on with the table.
  Put their design tool in the setup note under "tools to add later". If other tools use different working
  copies, show the person and ask which one to keep using.
- **No AI tool uses it, but it passes, is the option they chose and is current:** use it. Save the setup
  note as a new setup. For option 2, run the build commands in step 3 and then step 4 again, because the
  built files can be older than the code. Go on from step 5.
- **Anything else:** leave the folder alone and treat this as a new setup, in a different parent folder.

"Current" means that `VERSION` matches the latest
[release](https://github.com/SadhuG/figma-design-relay/releases/latest) (option 1), or that the clone is
on `main` with no changed files and nothing new to pull (option 2).

A relay folder with a `VERSION` file is option 1; one with a `.git` folder is option 2. If it is
neither, show the person what you found and ask.

| What you found                         | What to do                                                                                                                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No working copy and no entry anywhere  | Carry on with this guide                                                                                                                                                      |
| The copy is the option they chose      | [Update it](#updating-an-existing-setup) if it isn't current. Otherwise (for option 2, build it again first) go to step 4 and finish whatever is left, including tools to add |
| The copy is the other option           | [Switch options](#switching-from-one-option-to-the-other)                                                                                                                     |
| An entry, but no working copy anywhere | Do step 3, then change that entry to the new path in step 5                                                                                                                   |

**Look at the plugin in Figma too.** Ask whether **Plugins → Development** lists any plugin named exactly
**Figma Design Relay**, and which folder each was imported from. If nobody knows, look in every relay
folder you found. Any that isn't from the folder you will use has to be replaced in step 6. **Ask the
person now whether each of those may be replaced**, while nothing has changed. If they say no to any, stop
here.

- **You know its folder:** its `manifest.json` path goes in the setup note, so it can be put back.
- **You can't find its folder:** tell them before they answer that it can't be put back if the setup
  fails. Write in the note that they accepted this.

Keep one `figma-design-relay` entry in each AI tool. Change the one that is there rather than adding a
second.

Now save the [setup note](#the-setup-note), **before your first change**. It lets a new conversation carry
on, and it is the only way to undo a change later. Then start on what you chose.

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

That is for a new entry. `claude mcp get figma-design-relay` shows the entry in use and its **scope**: user
(everywhere), local (one project folder, only for this person) or project (a `.mcp.json` file shared
with a team). A local or project entry wins over a user one, so run it in each folder the person designs
from, not only in the home folder. It ignores a project entry until the person has approved it in Claude Code.

To change an entry that is already there, run these in the folder where you found it, with **its own
scope** in both:

```bash
claude mcp remove figma-design-relay --scope <scope>
claude mcp add --scope <scope> figma-design-relay -- node "<SERVER>"
```

Removing an entry drops its environment variables and other settings too. If it had any, add them again
from the note: `claude mcp add --help` lists the options.

If the scope is project, ask first: the file may be shared with other people, and this path exists only
on this computer. Run `claude mcp get figma-design-relay` again to confirm that it shows `<SERVER>`.

**Codex**

```bash
codex mcp add figma-design-relay -- node "<SERVER>"
```

Then add `tool_timeout_sec = 180` under `[mcp_servers.figma-design-relay]` in `~/.codex/config.toml`.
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

Step 2 found out which **Figma Design Relay** plugins are in the menu already. If the note doesn't say,
find that out now, in the same way.

- **One is from the folder you set up:** keep it, and skip to line 4 of the message below.
- **Any other with that exact name:** once its path, or that it is unknown, is in the note and the person
  has agreed, have them remove it, so there is only one. Removing it from the menu deletes no files. If
  they don't agree after all, undo what you have done so far: [go back](#going-back-to-the-old-version),
  or for a new setup follow step 2.

Write down each removal and import as it happens.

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

The relay's tools appear only after the tool you set up in step 5 restarts. That may end this
conversation, so first bring the [setup note](#the-setup-note) up to date. List **everything** that is
left, in order: any step before the checks, such as step 4 after a manual swap, then step 8 for each tool,
then what comes after, such as tools to add later or old folders to ask about.

Then send the person this, with the real names and path filled in:

> 1. Quit **<their design tool>** completely and open it again.
> 2. In Figma, close the Figma Design Relay window, then choose **Plugins → Development → Figma Design
>    Relay** to run it again.
> 3. Then paste this into **<their design tool>**:
>
> "Read `<path to the note>` and the guide it links to, then finish setting up Figma Design Relay. Carry
> on from the first thing in the note that isn't done, and do everything left in it, including every check
> in step 8. If something fails, use the note and the guide to fix it or go back."

If that tool is you, this conversation may end, so send it **before** they restart. If it is another
tool, restarting you does nothing for it. Ask them to tell you what the other tool answered.

Some tools, such as Claude Desktop, may not be able to open files or run commands. For those, have the
person paste this instead:

> "Call the relay's list_files tool, and tell me the relay's version, each file's name and pluginVersion,
> and the full text of any warning."

Ask them for the answer, and judge check 1 of step 8 from it. Then do checks 2 and 3 yourself, with the
person, while that tool is open.

## Step 8: Confirm it works

1. **Their design tool** must call the relay's `list_files` tool itself. It should return the person's
   open file with no warning about a mismatch. The relay's version and the file's `pluginVersion` must
   both be the **expected version**: the one in `VERSION` (option 1) or `server/package.json`
   (option 2) in the folder you set up. If both show an older one, an old relay is still running: quit
   every AI tool that uses the relay, and repeat step 7.
2. Check that the copy you set up is the one running, because another copy can have the same version and
   answer instead. Open `http://127.0.0.1:1994/api/status` and take its `pid`:

   - Windows: `(Get-CimInstance Win32_Process -Filter "ProcessId=<pid>").CommandLine`
   - macOS: `ps -o command= -p <pid>`

   It must show `<SERVER>`. If the note has a time, `startedAt` must also be later than it. If not, ask
   the person to quit **every** AI tool with a relay, then open their design tool first.

3. Check the plugin too. Ask the person to confirm that **Plugins → Development** lists only one plugin
   named exactly **Figma Design Relay**, imported from the folder you set up, and that this is the one
   they ran. Then ask whether the plugin window says **Live on port 1994**. **Leader · 1 follower** or similar is fine
   too: several AI tools are sharing the relay.

While any AI tool is running the relay, `http://127.0.0.1:1994/api/status` lists the connected files
under `files`. That proves the plugin is connected, but not that their design tool has the relay's
tools, so it can't replace check 1.

When every tool has passed and nothing in the note is left to do, delete the note. Tell the person:

- which file is connected, and which version they have
- to run the plugin in each file they want the AI tool to reach, and to leave its window open
- that the AI tool can edit their files directly, and that Figma's undo works on its edits
- where the relay folder is, and that it needs to stay there
- something to try, such as "Look at the frame I selected and suggest a clearer layout"

If you will be the one designing, first read the [agent guide](agent-guide.md). It explains how to work through
the relay without the common mistakes.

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

## The setup note

Every setup, update and switch restarts an AI tool, which may end this conversation. If there is already a
note, follow [step 2](#step-2-look-at-what-is-already-there) and don't replace it. Otherwise, before you
change anything, save a note as `figma-design-relay-setup.md` in the person's home folder.

**Always write down:**

- whether this is a new setup, an update or a switch, and which option
- each change **as you make it**: folders made or renamed, entries added or changed, plugins imported or
  removed, with the path of each `manifest.json`. Then list what is left
- every entry you will change, **complete and as it is now**: its file, command, arguments, environment
  and other settings, and for Claude Code its scope and folder. Say which entries are new. If one holds
  a password or key, don't copy that: keep a backup of the settings file and note its path. To undo, copy
  back only this entry, not the whole file
- `<SERVER>`, the full path of `plugin/manifest.json`, and the expected version (see step 8)
- each tool you set up, and which of them have passed step 8
- a link to this guide: <https://github.com/SadhuG/figma-design-relay/blob/main/docs/guides/agent-setup.md>

**For an update or a switch, also:**

- **the affected tools**: every AI tool on this computer whose `figma-design-relay` entry points to the
  old folder. Check the settings of each tool in step 5, and ask the person which others they use
- **tools to add later**: any the person wants to design with that have no entry yet, or one that
  points to a copy that is missing or doesn't work. Leave them until the update or switch has passed
- **other tools with a relay**: any whose entry points to a different, working copy. Never change these; they
  only need to be closed while you test
- the old and new folder paths
- for an option 1 update, `<BACKUP>`: where the old folder will go. Choose a path next to it that
  doesn't exist yet, such as `figma-design-relay-old`
- for an option 1 update, `<UPDATE>`: a new folder in the same parent folder, for the download. Use a
  name that doesn't exist yet, and a different one for each try, such as
  `figma-design-relay-update-1`
- the path of the old `plugin/manifest.json`
- the old version and the expected new one, and the old `pluginVersion` if `list_files` shows it
- for an option 2 update, the commit it was on: `git rev-parse HEAD`

Keep it current as you go. Tell the person where it is **before the first time you ask them to quit
anything**, and that a new conversation can carry on from it: "Read `<path to the note>` and carry on
from there." Delete it only when every tool has passed step 8 and nothing in it is left to do.

### Restart and check every tool

Updating, switching and going back all end with this:

1. Write the current time in the note, in milliseconds. Windows:
   `[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()`. macOS: `echo $(($(date +%s) * 1000))`.
2. Read the settings of each affected tool and confirm that its entry points to `<SERVER>` in the copy
   you expect. The relay can't show this later: `list_files` and `/api/status` describe the one relay
   that holds port 1994, even when another tool asks.
3. Do step 6, which checks where the plugin in Figma was imported from. If that is already `<SERVER>`'s
   folder, there is nothing to import.
4. Give the person step 7's message for each affected tool, yours included.
5. Only then ask them to quit **all** tools with a relay, so that no old one keeps running.
6. Have them open the affected tools again one by one, and do step 8 in each. Mark each one in the note
   as it passes.

It has worked only when every affected tool has passed. After that, other tools can be opened again.

**After a successful update or switch**, set up each tool in the note's "add later" list with steps 5, 7
and 8. You aren't finished until those have passed too. If only an added tool fails, undo just that tool's
entry and tell the person: the update or switch itself still stands. **After going back**, don't add them. Tell the
person they are still to do.

### Going back to the old version

1. Write in the note that you are going back, and change its expected version and paths to the old copy's.
   Step 8 then checks for the old copy.
2. Put the old copy back. The note and the folders themselves show which changes were really made. Undo
   only those:
   - **Option 1 update:** if there is a folder at `<BACKUP>`, have the person quit every AI tool with a
     relay. Move the new folder out of the way if it is at `<OLD>`, then rename `<BACKUP>` back to
     `<OLD>`. If there is no folder at `<BACKUP>`, the one at `<OLD>` is still the old version.
   - **Option 2 update:** run `git switch --detach <commit>` with the commit in the note, and build it
     again. Tell the person that `git switch main` returns to the newer version later.
   - **Any of them:** put every entry you changed back as the note has it, and remove every entry that was
     new, tools added later included.
3. Put the plugins back too. If the new one was imported, ask the person to remove it. Then, for each old
   one that was removed, ask them to import the exact `manifest.json` the note has for it. One with no path
   can't be put back: tell the person. If that leaves no plugin at all, offer to import the old copy's.
4. Run step 4 on the old copy.
5. [Restart and check every tool](#restart-and-check-every-tool) again, with a new time, but skip its
   number 3, because the plugins are back as they were.

Going back has worked when things are **as they were before**, so judge step 8 by the note:

- `list_files` works in each affected tool, and the relay has the old version.
- The relay running is the old copy (check 2, unchanged).
- The menu lists the plugins you could put back, and the one the person ran says it is live. There may be
  several, from other folders or with another version than the relay. If so, a mismatch warning is expected.
  Tell the person, and offer to tidy it up as a separate job.

If the person quits the tool you run in, have them do step 2 by hand, as in the manual swap below, or
carry on from the note in a new conversation.

## Updating an existing setup

Save the [setup note](#the-setup-note) first.

**Option 1**

1. Compare `VERSION` with the latest
   [release](https://github.com/SadhuG/figma-design-relay/releases/latest). If they match, there is
   nothing to update.
2. Find the folder their AI tool really uses, from the path in its settings. Below, `<OLD>` is the full
   path of that folder, whatever it is called, and `<PARENT>` is the folder it is in. Write both down.
3. Download the new version beside it, leaving the old one in place: run the step 3 (option 1) script
   with its parent line changed to `$parent = '<UPDATE>'` on Windows, or
   `parent="<UPDATE>"` on macOS. Then run step 4 on the copy in
   there. If either fails, stop. Nothing has changed, and the old version still works. If the last part of
   `<OLD>` isn't `figma-design-relay`, rename the new folder to match it now, inside `<UPDATE>`.
4. Ask the person to quit every other AI tool that uses the relay.
5. Rename `<OLD>` to `<BACKUP>`. If that fails, the old version is still in place and still works. Wait
   ten seconds and try once more, since Windows can hold the folder briefly while a relay starts. If it
   fails again, use the manual swap below. Once it is renamed, move the new folder out of
   `<UPDATE>` to the exact path `<OLD>`, so every setting still points to it.
6. Run step 4 again at that path.
7. [Restart and check every tool](#restart-and-check-every-tool).
8. Once every affected tool has passed, ask whether to delete `<BACKUP>` and the empty `<UPDATE>` folder.

**Manual swap, if the folder can't be renamed:** every tool with a relay may have to be closed, yours
included. Then the person does the swap by hand. Write these steps in the note with the real paths,
followed by steps 6 to 8 above and any tools to add later. Do
the first four steps of [restart and check every tool](#restart-and-check-every-tool), and give the
person this before they quit anything:

> 1. Quit all of these tools: `<every tool with a relay>`.
> 2. In File Explorer or Finder, rename `<OLD>` to `<BACKUP>`.
> 3. Move the folder inside `<UPDATE>` to `<PARENT>`.
> 4. Open `<their design tool>`, run the plugin again in Figma, and paste the message I gave you.
>
> If step 2 or 3 doesn't work, undo what you did, open the tool again and tell me.

**If something fails after the rename and you can't fix it**, [go back](#going-back-to-the-old-version).

**Option 2**

1. Run `git status`. If it isn't on `main` or any file has changed, stop and ask before going further.
   If the only changes are in `bun.lock` files, show the person both `git diff --cached` and `git diff`:
   an earlier install may have made them, or they may be real work. Only if the person agrees, undo
   them with `git restore --staged --worktree` and the names of those files. Go on once `git status`
   shows no changes.
2. Run `git pull --ff-only`. In a fork, use `git pull --ff-only upstream main`.
3. Build it again with the build commands in step 3 (option 2).
4. [Restart and check every tool](#restart-and-check-every-tool).

**If the new version doesn't work and you can't fix it**, [go back](#going-back-to-the-old-version).

## Switching from one option to the other

Save the [setup note](#the-setup-note) first. Don't change any entry or the Figma import until the new
copy has passed **step 4**, and don't retire the old folder until every affected tool has passed
**step 8**.

1. Check that the note lists every affected tool.
2. Do step 3 for the option they want now, in a different parent folder, so the two don't collide.
3. Run step 4 on the new copy. If it fails, stop: the old one still works.
4. In step 5, change the existing entry to the new path in **every affected tool**, and in no other.
5. [Restart and check every tool](#restart-and-check-every-tool). It includes replacing the plugin in
   Figma (step 6).

**If the new setup doesn't work and you can't fix it**, [go back](#going-back-to-the-old-version).

Keep the old folder until every affected tool has passed step 8 and no settings file mentions its
path. Then:

- **If it was the download (option 1)**, ask whether to delete it.
- **If it was the source code (option 2)**, recommend keeping it, and don't delete it yourself. It can
  hold work that exists nowhere else, and any folders made for single changes stop working without it.

## If something fails

| What you see                                    | Cause and fix                                                                                                                                                                                                                          |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The AI tool can't start `node`                  | Desktop apps may not see the same programs as a terminal. Use the full path to Node as the command: `which node` (macOS) or `where.exe node` (Windows).                                                                                |
| `Cannot find module`                            | If it names `dist/index.js`, the path in the settings is wrong, or option 2 hasn't been built. If it names a package, the folder is incomplete: unzip again (option 1), or run `bun install --frozen-lockfile` in `server` (option 2). |
| `list_files` returns an empty list              | The relay works, but no plugin is connected. Ask the person to run the plugin and leave its window open.                                                                                                                               |
| The plugin says **Relay lost**                  | No relay is running. Open `http://127.0.0.1:1994/ping`. No answer means the AI tool hasn't started it: check its settings and its MCP log, and restart it. If there is an answer, ask the person to press **Retry now**.               |
| Port 1994 answers, but not with `"status":"ok"` | Another program is using the port. Find out which and tell the person. Don't stop it yourself, and don't change the relay's port, because the plugin can't follow.                                                                     |
| `list_files` warns that versions differ         | An old relay is still running, or Figma has the old plugin. Quit every AI tool that uses the relay, open one again and re-run the plugin. If the plugin is still old, import it again from the new folder.                             |
| Two **Figma Design Relay** plugins in the menu  | Find out which folder each is from, then follow step 6: keep the right one and remove the other.                                                                                                                                       |
| No **Import new plugin from manifest…**         | They are in the browser. It needs the Figma desktop app.                                                                                                                                                                               |
