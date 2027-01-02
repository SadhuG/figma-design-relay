# Figma Design Relay

Figma Design Relay lets an AI tool, such as Claude Code, Codex or Cursor, read and edit the Figma
files you have open. Ask it to build a screen, tidy a layout, check a frame for problems or turn a
design into code, and it works directly in your file.

It has two parts, both running on your computer:

- a **Figma plugin** that you run inside each file you want to share
- a **relay server** that your AI tool starts, and that passes its requests to the plugin

It doesn't use Figma's REST API, so there is no Figma access token to create and no REST API rate
limit to hit.

```mermaid
flowchart LR
    A["Your AI tool"] <--> B["Relay server<br/>(on your computer)"]
    B <--> C["Relay plugin<br/>(in Figma desktop)"]
    C <--> D["Your open<br/>Figma file"]
```

## Quick start

There are two ways to set it up:

|              | [Option 1: Design with it](#option-1-design-with-it) | [Option 2: Work on the relay](#option-2-work-on-the-relay) |
| ------------ | ---------------------------------------------------- | ---------------------------------------------------------- |
| **For**      | Using the relay and its plugin in Figma              | Using it, and changing its code too                        |
| **You get**  | The ready-made download                              | The source code, which you build yourself                  |
| **You need** | Node.js 20 or newer                                  | Node.js 20 or newer, Git and Bun                           |

Both also need the **Figma desktop app** for macOS or Windows, and an AI tool that can run local MCP
servers (MCP is the standard way to give AI tools extra abilities).

### Let your AI agent set it up

If your AI tool can run commands on your computer, paste this into it:

```text
Set up Figma Design Relay on this computer. Read and follow this guide:
https://raw.githubusercontent.com/SadhuG/figma-design-relay/main/docs/guides/agent-setup.md
```

The [agent setup guide](https://github.com/SadhuG/figma-design-relay/blob/main/docs/guides/agent-setup.md)
has your agent ask which option you want, do the installing, and tell you the few clicks only you can
do in Figma. To do it yourself, follow the steps below.

### Option 1: Design with it

**1. Install Node.js.** Run `node --version` in a terminal. If it is missing or below 20, install the
current LTS version from [nodejs.org](https://nodejs.org).

**2. Download the relay.** If your home folder already has a `figma-design-relay` folder, don't unzip over
it. See [Updating](#updating), which also says how to tell what kind of folder it is. Otherwise, get
[figma-design-relay.zip](https://github.com/SadhuG/figma-design-relay/releases/latest/download/figma-design-relay.zip)
and unzip it into your home folder. You should end up with one `figma-design-relay` folder holding
`server`, `plugin` and a `VERSION` file.

On Windows, **Extract All** suggests a new folder named after the zip. Change it to
`C:\Users\<you>`, or you get one `figma-design-relay` folder inside another.

**3. [Connect your AI tool](#connect-your-ai-tool)**, then **4. [add the plugin to Figma](#add-the-plugin-to-figma)**.

### Option 2: Work on the relay

**Already using Option 1?** Don't follow the steps below, or you get two copies. Give your AI agent the
prompt in [Let your AI agent set it up](#let-your-ai-agent-set-it-up) and say you want to switch to
Option 2.

**1. Install the tools.** You need [Node.js](https://nodejs.org) 20 or newer,
[Git](https://git-scm.com) and [Bun](https://bun.sh/docs/installation). This project uses Bun for
every install, build and test, never npm or yarn.

**2. Get the code and build it.** If you don't have write access to this repository, fork it on
GitHub and use your fork's address in the first line.

```bash
git clone https://github.com/SadhuG/figma-design-relay.git
cd figma-design-relay
bun install --frozen-lockfile

cd server
bun install --frozen-lockfile
bun run build

cd ../plugin
bun install --frozen-lockfile
bun run build
```

If you cloned a fork, also run this in the `figma-design-relay` folder, so you can get updates later:

```bash
git remote add upstream https://github.com/SadhuG/figma-design-relay.git
```

**3. [Connect your AI tool](#connect-your-ai-tool)**, then **4. [add the plugin to Figma](#add-the-plugin-to-figma)**,
using the folder you cloned. Then read [Working on the relay](#working-on-the-relay).

### Connect your AI tool

Your AI tool starts the relay server itself. It needs the full path to `server/dist/index.js` inside
your `figma-design-relay` folder. Use forward slashes on Windows too, such as
`C:/Users/you/figma-design-relay/server/dist/index.js`.

**Claude Code**

```bash
claude mcp add --scope user figma-design-relay -- node "/full/path/to/figma-design-relay/server/dist/index.js"
```

**Codex**

```bash
codex mcp add figma-design-relay -- node "/full/path/to/figma-design-relay/server/dist/index.js"
```

Codex stops waiting for a tool after 60 seconds by default, while the relay can take up to 3 minutes to
answer. Add `tool_timeout_sec = 200` under `[mcp_servers.figma-design-relay]` in `~/.codex/config.toml`.

If your AI tool has a shorter limit you can't raise, set the environment variable
`FIGMA_DESIGN_RELAY_WAIT_MS` for the relay to less than that limit, in milliseconds (10000 to 170000).
Set it in every AI tool that uses the relay: they share the first one's relay, and its limit applies. A
long job then answers `running` sooner, and your AI tool checks on it until it is done.

**Claude Desktop, Cursor and others** use a settings file. Add the `figma-design-relay` entry, and
keep any servers already listed:

```json
{
  "mcpServers": {
    "figma-design-relay": {
      "command": "node",
      "args": ["/full/path/to/figma-design-relay/server/dist/index.js"]
    }
  }
}
```

| AI tool        | Where the file is                                |
| -------------- | ------------------------------------------------ |
| Claude Desktop | **Settings → Developer → Edit Config**           |
| Cursor         | `~/.cursor/mcp.json`                             |
| Any other      | See "local" or "stdio" MCP servers in its manual |

Then quit your AI tool completely and open it again.

### Add the plugin to Figma

1. Open any file in the Figma desktop app.
2. From the Figma menu, choose **Plugins → Development → Import new plugin from manifest…**
3. Select `manifest.json` in the `plugin` folder inside `figma-design-relay`.
4. Run it: **Plugins → Development → Figma Design Relay**.

You import it once. After that, run it in each file you want your AI tool to reach, and leave its
small window open while you work.

### Check that it works

With your AI tool open, the plugin window should say **Live on port 1994**. Then ask your AI tool:

> List my connected Figma files.

It should name the file you have open. If not, see [Troubleshooting](#troubleshooting).

## Using it

Tell your AI tool what you want in plain words, for example:

- "Look at the frame I selected and suggest a clearer layout."
- "Make three variations of this card, side by side."
- "Check this screen for overlapping layers and cut-off text."
- "Turn the selected frame into a React component."
- "Draw this sign-up flow as a diagram on my FigJam board."

**It can change your files, including deleting layers.** The relay doesn't ask you first; whether you
see a prompt depends on your AI tool's own settings. Figma's undo works on its edits: one undo
usually takes back everything one request to Figma changed. Look at the file before you undo if the
request was cancelled, if other edits were made at the same time, or if a script saved undo steps of
its own.

**Copies of a file can be mixed up.** If you have duplicated a file, make sure only the one you mean
is running the plugin before you ask for edits.

### What works in each kind of file

| File         | Your AI tool can                                                                                    |
| ------------ | --------------------------------------------------------------------------------------------------- |
| Design files | Read, create and edit: pages, frames, text, shapes, images, auto layout, effects and library assets |
| FigJam       | Read, add sticky notes, connectors, shapes with text, sections and diagrams, and edit what's there  |
| Slides       | Read, and change what's on a slide: edit, add text, duplicate. No dedicated tool creates slides.    |

The plugin does not run in Dev Mode. Editing needs edit access to the file.

### What you can see

- **The plugin window** shows the file, your selection and the connection. While an AI tool works, it
  says so by name, such as **Claude Code is working**. Several AI tools can share one relay; the
  window then says **Leader · 1 follower** or similar, which also means connected.
- **The dashboard** at <http://127.0.0.1:1994/> lists the connected files and recent requests, with
  how long each took and any error, and sums up how reliable each tool has been this session and
  over the last 7 days. It works while an AI tool is running the relay, and it can't change
  anything.

### Privacy and safety

- The relay accepts connections only from your own computer. It has no password, so any program
  running on your computer could use it while it is on.
- What your AI tool reads from your files goes to that tool, under its own privacy terms.
- The `run_script` tool lets your AI tool run its own code inside the open file, for jobs no other
  tool covers.
- The dashboard's 7-day numbers come from a small file in your home folder,
  `~/.figma-design-relay/history.jsonl`: tool names, times, durations and kinds of error, never what
  you asked for or what came back. It stays on your computer, never grows past 5 MB, and you can
  delete it at any time.
- When your AI tool reads or saves files on disk through the relay, it can only use the folder it
  started the relay in.

## Available tools

Your AI tool picks these itself; you don't need to know their names. There are 104.

| For                  | Tools                                                                                                                                                                                                                                                                             |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Finding your files   | `list_files`, `get_metadata`, `whoami`                                                                                                                                                                                                                                            |
| Reading designs      | `get_document`, `get_selection`, `get_node`, `find_layers`, `get_layout_tree`, `get_styles`, `get_variable_defs`, `list_fonts`                                                                                                                                                    |
| Design to code       | `get_design_context`                                                                                                                                                                                                                                                              |
| Screenshots          | `get_screenshot`, `save_screenshots`                                                                                                                                                                                                                                              |
| Checking layouts     | `check_layout`, `find_free_space`                                                                                                                                                                                                                                                 |
| Creating             | `create_page`, `create_frame`, `create_section`, `create_text`, `create_shape`, `create_image`, `create_svg`, `import_html_layers`                                                                                                                                                |
| Styling              | `set_text_content`, `set_text_properties`, `set_node_properties`, `set_solid_fill`, `set_gradient_fill`, `set_pattern_fill`, `set_effects`, `set_stroke_properties`, `set_auto_layout`, `set_node_visibility`, `set_image_fill`, `clear_paints`                                   |
| Arranging            | `duplicate_nodes`, `duplicate_with_offset`, `distribute_horizontally`, `distribute_vertically`, `align_to_grid`, `place_below`, `place_right_of`, `fit_to_content`, `reparent_nodes`, `group_nodes`, `ungroup_node`, `set_node_constraints`, `set_layout_sizing`, `place_in_grid` |
| Deleting             | `delete_nodes`                                                                                                                                                                                                                                                                    |
| Moving around        | `set_selection`, `scroll_and_zoom_into_view`                                                                                                                                                                                                                                      |
| FigJam               | `create_sticky`, `create_shape_with_text`, `create_connector`, `generate_diagram`                                                                                                                                                                                                 |
| Prototypes           | `get_prototype_connections`, `trace_prototype_flow`, `set_reactions`, `set_flow_starting_points`                                                                                                                                                                                  |
| Motion (Figma beta)  | `get_motion_styles`, `get_node_motion`, `apply_animation_style`, `remove_animation_style`, `apply_manual_keyframe_track`, `remove_manual_keyframe_track`, `set_timeline_duration`                                                                                                 |
| Components           | `create_component_from_node`, `combine_as_variants`, `create_variant_matrix`, `add_component_property`, `edit_component_property`, `delete_component_property`, `create_instance`, `set_instance_properties`                                                                      |
| Variables            | `create_variable_collection`, `update_variable_collection`, `create_variables`, `update_variables`, `delete_variables`, `bind_variables`, `set_variable_mode`                                                                                                                     |
| Styles               | `create_paint_style`, `create_text_style`, `create_effect_style`, `update_style`, `delete_styles`, `apply_paint_style`, `apply_text_style`, `apply_effect_style`                                                                                                                  |
| Libraries            | `get_libraries`, `import_library_asset`, `search_design_system`                                                                                                                                                                                                                   |
| Local Code Connect   | `get_code_connect_map`, `get_code_connect_suggestions`, `get_context_for_code_connect`, `add_code_connect_map`                                                                                                                                                                    |
| Images outside Figma | `process_image`                                                                                                                                                                                                                                                                   |
| Long jobs            | `get_job` (check on one, or list them), `cancel_job` (stop a script)                                                                                                                                                                                                              |
| Notes in the file    | `file_notes` (short notes AI tools leave for each other)                                                                                                                                                                                                                          |
| Anything else        | `run_script` (can show the layers it changed), `script_helpers` (scripts saved in the file to reuse)                                                                                                                                                                              |

## Updating

The version you have is in the `VERSION` file (Option 1), and your AI tool sees it when it lists your
files. New versions are on the
[releases page](https://github.com/SadhuG/figma-design-relay/releases).

First check which kind of folder you have, and that it is the one your AI tool's settings point to:

- **It has a `VERSION` file:** follow Option 1.
- **It has a `package.json` and a `scripts` folder:** it is the source code and may hold your own work.
  Follow Option 2, and never replace or delete it with the Option 1 steps.
- **Neither, or your AI tool doesn't use it:** leave it alone, and put the relay in another folder.

**Option 1**

1. Download the new version and unzip it somewhere else for now, such as your Downloads folder.
2. Quit every AI tool that uses the relay.
3. Rename the old `figma-design-relay` folder to a name that isn't taken, such as
   `figma-design-relay-old`. Once that has worked, move the new folder to where the old one was, with exactly
   the same name. If it won't rename, stop: the old version is still in place.
4. Open your AI tool, then close the plugin in Figma and run it again.
5. When it works, you can remove the folder you renamed. Look inside first, because it may hold files of
   yours, such as saved screenshots. If it doesn't work, quit your AI tools, remove the new folder
   and give the one you renamed its old name back.

Because the folder keeps its name and place, your AI tool and Figma need no new setup.

**Option 2**

1. In the cloned folder, run `git pull --ff-only`. In a fork, run `git pull --ff-only upstream main`.
2. Run `bun install --frozen-lockfile` and `bun run build` in `server`, then in `plugin`.
3. Quit every AI tool that uses the relay and open it again, then run the plugin again in Figma.

## Troubleshooting

| What you see                                       | What to do                                                                                                                                                                                                                                  |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The plugin says **Relay lost**                     | The plugin isn't connected. Usually no relay is running: open your AI tool, or restart it if it was open when you connected it, and press **Retry now**. If that doesn't help, check that the path in its settings is complete and correct. |
| Your AI tool says it can't find `node`             | Install Node.js and restart the AI tool. If it's already installed, put its full path in place of `node` (`which node` on macOS, `where.exe node` on Windows).                                                                              |
| Your AI tool has no relay tools                    | Restart it after changing its settings, and check that the entry is named `figma-design-relay`.                                                                                                                                             |
| It finds no connected files                        | Run the plugin in the file, and leave its window open.                                                                                                                                                                                      |
| Figma has no **Import new plugin from manifest…**  | Use the Figma desktop app, not the browser.                                                                                                                                                                                                 |
| It warns that the relay and plugin versions differ | Quit every AI tool that uses the relay, so no old copy keeps running. Open one again and re-run the plugin. If it still warns, import the plugin again from this folder.                                                                    |
| `Cannot find module` when the relay starts         | Option 1: the folder is incomplete, so unzip the download again. Option 2: run `bun install --frozen-lockfile` and `bun run build` in `server`.                                                                                             |

Still stuck? [Open an issue](https://github.com/SadhuG/figma-design-relay/issues) with your version
and what you saw.

## Working on the relay

The folder you cloned is your **stable** copy: the one you design with. Don't build unfinished work
there. Give each change its own folder, with its own plugin in Figma, so a half-finished change can't
break the relay you rely on:

```bash
git fetch origin
git worktree add --no-track -b feat/my-change ../figma-design-relay-my-change origin/main
cd ../figma-design-relay-my-change
bun scripts/dev-slot.mjs
```

In a fork, use `upstream` in place of `origin` in the first two commands.

The last command gives the new folder a port of its own (1995–2019; the stable copy uses 1994) and
prints which file to import into Figma and what to add to your AI tool. Build the new folder with the same
commands as in [Option 2](#option-2-work-on-the-relay), from `bun install` on; the build line the script
prints doesn't work in Windows PowerShell. Its plugin appears as
**Figma Design Relay (Dev: my-change, port 1995)**, so you can tell the two apart.

Before you open a pull request:

1. Run `bun run check` from the top folder. It runs every test, builds both parts and checks
   formatting.
2. Try the change in a real Figma file. The tests can't do that.
3. Open the pull request against the `dev` branch of `SadhuG/figma-design-relay`.

| Folder     | What's in it                                                                   |
| ---------- | ------------------------------------------------------------------------------ |
| `server/`  | The relay server (TypeScript, runs on Node.js) and its dashboard               |
| `plugin/`  | The Figma plugin: `src/main` works in the file, `src/ui` is the window (React) |
| `scripts/` | Version check, dev folders, release packaging                                  |
| `docs/`    | Guides, reference and design history                                           |
| `.claude/` | Project rules and step-by-step skills for AI agents; useful for people as well |

How it connects: the first relay server to start takes port 1994 and talks to the plugins. Any others
pass their requests through it, and one takes over if it stops. The full map of the code, and the
rules for changing it, is in
[.claude/CLAUDE.md](https://github.com/SadhuG/figma-design-relay/blob/main/.claude/CLAUDE.md).

## Credits and license

Figma Design Relay began as a fork of
[gethopp/figma-mcp-bridge](https://github.com/gethopp/figma-mcp-bridge) and is now developed
separately. It uses the
[MIT License](https://github.com/SadhuG/figma-design-relay/blob/main/LICENSE.md). It is not made or
endorsed by Figma.
