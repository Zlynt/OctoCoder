<p align="center">
  <img src="build/octopus-animated.svg" alt="OctoCoder logo: a swimming octopus" width="160" height="160">
</p>

<h1 align="center">OctoCoder</h1>

<p align="center">
  <strong>A desktop app where AI agents work together, on your own local model.</strong><br>
  A team of agents (engineer, tech lead, product owner and more) that delegate to each other and
  work in your folders with tools, MCP servers and automations, all talking to an OpenAI-compatible
  server you run yourself, or to Claude Code or Codex.
</p>

<p align="center">
  <img alt="Electron" src="https://img.shields.io/badge/Electron-47848F?logo=electron&logoColor=white">
  <img alt="React" src="https://img.shields.io/badge/React-20232A?logo=react&logoColor=61DAFB">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white">
  <img alt="Tailwind CSS" src="https://img.shields.io/badge/Tailwind_CSS-0B1120?logo=tailwindcss&logoColor=38BDF8">
  <img alt="License: PNNCL" src="https://img.shields.io/badge/license-PNNCL_1.0-e2466f">
</p>

<p align="center">
  <a href="#run">Run</a> ·
  <a href="#features">Features</a> ·
  <a href="#agents">Agents</a> ·
  <a href="#automations">Automations</a> ·
  <a href="#tools">Tools</a> ·
  <a href="#mcp-servers">MCP servers</a> ·
  <a href="#license">License</a>
</p>

---

Built with Electron, React, TypeScript, Tailwind and shadcn/ui.

## Run

```bash
npm install
npm run dev        # development with hot reload
npm run build && npm start   # production build
npm run typecheck
```

The default server is `http://192.168.0.190:8000/v1`; change it (and the model) in **Settings**.

### Package for macOS

```bash
npm run dist:mac    # dist/OctoCoder-<version>-arm64.dmg, a .zip, and dist/mac-arm64/OctoCoder.app
npm run pack:mac    # only the .app (faster, for testing)
```

Open the `.dmg` and drag **OctoCoder** to Applications. The packaged app uses the same data as
`npm run dev`: settings in the app-data `octocoder` folder, and your chats, agents, tools and MCP
configs in `~/.octocoder` (or wherever Settings points).

Packaging is configured in `electron-builder.yml`:

- **Signing:** a local build is signed *ad hoc* (`identity: '-'`). It runs on the Mac that built it
  with no Apple account. CI then re-signs it with the self-signed **OctoCoder certificate** (see
  below), so every release has the same identity.
- **Opening a downloaded copy:** neither signature is a notarized Apple Developer ID, so macOS blocks
  a copy downloaded with a browser. Open it once with System Settings → Privacy & Security →
  **Open Anyway**, or run `xattr -dr com.apple.quarantine /Applications/OctoCoder.app`. Updates
  installed by the app itself are not blocked.
- **The OctoCoder certificate:** with one certificate for every build, macOS keeps the app's
  permissions (folder access) across updates, and the updater only installs an update signed with
  the same certificate as the running copy. To set it up, once:
  1. `sh scripts/make-signing-cert.sh` creates it in `~/OctoCoder-signing` (keep that folder safe
     and backed up; never commit it).
  2. Store it as the GitHub secrets `MAC_CERT_P12` and `MAC_CERT_PASSWORD` with the two commands
     the script prints.

  CI imports it into a temporary keychain and sets `MAC_SIGN_IDENTITY`; `scripts/sign-mac.cjs`
  (electron-builder's `afterSign` hook) re-signs the app with it before the `.dmg` and `.zip` are
  made. Without the secrets the app stays signed ad hoc. Losing the certificate means a new identity:
  installed copies then refuse updates and must be reinstalled by hand. To sign a local build, set
  `MAC_SIGN_IDENTITY` to the certificate's SHA-1 after importing the `.p12` into your keychain.
- **Distributing to others:** you need an Apple Developer ID. In `electron-builder.yml`, set
  `mac.identity` to your "Developer ID Application" certificate, set `hardenedRuntime: true` and
  `notarize: true`, then build with the `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`
  environment variables set.
- **Architecture:** builds target the building Mac's architecture (Apple Silicon here). For Intel or
  universal builds, also install esbuild's Intel binary (`npm i -D @esbuild/darwin-x64 --force`) and
  build with `--x64` or `--universal`.
- **esbuild:** its binary is unpacked from `app.asar`, because tool files are compiled with esbuild
  at runtime.

### Package for Windows

```bash
npm run dist:win    # dist/OctoCoder-<version>-x64-setup.exe (installer) and a portable -win.zip
npm run pack:win    # only dist/win-unpacked (faster, for testing)
```

- **Unsigned:** the first launch shows a SmartScreen warning; choose **More info → Run anyway**.
  To sign it, set `CSC_LINK` and `CSC_KEY_PASSWORD` to your code-signing certificate before building.
- **`edit_file`** needs a `patch` command on `PATH`. Git for Windows includes one in
  `C:\Program Files\Git\usr\bin`; add that folder to `PATH`. `git` must be on `PATH` for checkpoints.

### Package for Linux (Ubuntu, Debian and others)

```bash
npm run dist:linux        # dist/OctoCoder-<version>-amd64.deb and -x86_64.AppImage
npm run dist:linux:arm64  # the same for 64-bit ARM
npm run pack:linux        # only dist/linux-unpacked (faster, for testing)
```

- **Ubuntu and Debian:** install the `.deb` with `sudo apt install ./OctoCoder-<version>-amd64.deb`.
  apt installs its dependencies and also the recommended `git` and `patch`, which the tools use.
- **Other distributions:** make the `.AppImage` executable (`chmod +x`) and run it. On Ubuntu 24.04
  and later, AppArmor blocks Electron's sandbox inside an AppImage; use the `.deb` there (it installs
  an AppArmor profile), or start the AppImage with `--no-sandbox`.

### Building on any OS

All three platforms can be built from macOS, Windows or Linux. Each `dist:*` script first runs
`scripts/fetch-esbuild.cjs`, which downloads the esbuild binary for the target platform into
`node_modules/@esbuild` (`npm install` only fetches the one for your own computer). Each build ships
only its own platform's binary. Building a `.dmg` needs macOS.

### Continuous integration

On GitHub, `.github/workflows/build.yml` runs on every push and pull request. It type-checks the
code, then builds each platform on its own runner: macOS (Apple Silicon `.dmg` and `.zip`), Windows
(x64 installer and `.zip`) and Linux (x64 `.deb` and `.AppImage`). Download the packages from the
workflow run's **Artifacts**. You can also start a build by hand from the Actions tab.

**Releases:** a push to `main` also publishes a GitHub release, tagged and titled with the `version`
in `package.json` (for example `2026.12.15.3`), with all the packages attached. If that version is
already released, nothing is published, so bump `version` in `package.json` to make a new release.

**Automatic updates:** the app checks these GitHub releases (the repository in `homepage` in
`package.json`) 15 seconds after start and then every 6 hours. It downloads a newer version in the
background, checks its SHA-256 against the release, and installs it when the app quits or when
you click **Restart to update** in the sidebar. The current version, a
**Check for updates** button, the new version's release notes and the switch to turn automatic
updates off are in Settings → **Updates**; the menu also shows the version and has **Check for
Updates…** (the *OctoCoder* menu on macOS, *Help* on Windows and Linux). How it installs depends on how the app was installed:

| Installed from | Update |
| --- | --- |
| macOS `.dmg` / `.zip` (app in a folder you can write to) | the `.app` is swapped for the one in the new `-mac.zip` after the app quits |
| Windows installer (`-setup.exe`) | the new installer runs silently over the old copy |
| Linux `.AppImage` | the `.AppImage` file is replaced |
| Linux `.deb` | `pkexec dpkg -i` installs the new package (asks for your password) |
| Windows `.zip`, an app run from the disk image, a dev build | no install: the release page opens instead |

On macOS, because the app is signed ad hoc, the system may ask again for access to your folders
after an update. Release versions are compared number by number (`2026.12.16.1` > `2026.12.9.3`).

### App name and icon

- **Icon:** the source is `build/icon.svg`. After editing it, run `npm run icons` to regenerate
  `build/icon.png`, `build/icon.icns` and `resources/icon.png` (the copy the app loads at runtime
  for the Dock, window and notifications).
- **Packaged builds:** the name comes from `productName` (OctoCoder), and the icon from `build/icon.*`.
- **`npm run dev` on macOS:** the app runs inside `node_modules/electron/dist/Electron.app`, and the
  menu bar and Cmd-Tab take their name from that bundle. `scripts/brand-electron.cjs` renames that
  dev copy to OctoCoder and gives it the icon. It runs automatically after `npm install`; you can
  also run it with `node scripts/brand-electron.cjs`.
- **Data folder:** app data stays in the `octocoder` folder under the system app-data directory.

## Features

- Multiple chats; they can generate at the same time. Chat history is saved as one JSON file per chat in the
  **chat history folder** (Settings → General; default `~/.octocoder/chats`).
- Streaming replies, with the model's reasoning shown in a collapsible "Thought process".
- Chats are titled automatically after the first reply; rename or delete from the sidebar (double-click to rename).
- **Thinking effort:** the Effort dropdown to the right of the send button (low, medium, high, xhigh, max; default uses the agent's `effort`, or the model's own default if the agent has none) is saved per chat. Claude Code agents get it as `--effort`; OpenAI-compatible servers get `reasoning_effort` (xhigh and max are sent as `high`), which only some servers honor.
- Stop, regenerate, copy, and ⌘N / Ctrl+N for a new chat.
- **Menu** (the menu bar on macOS, the window's menu on Windows and Linux), in the interface's language:
  - **File:** new chat (⌘N), new chat with a chosen agent, import agents, and open any of the app's folders
    (workspace, chat history, agents, agent memory, automations, tools, MCP servers).
  - **Chat:** stop the reply (⌘.), regenerate the last reply, compact the conversation, archive or unarchive.
  - **View:** chats, agents and automations (⌘1, ⌘2, ⌘3), *Show reasoning*, zoom, full screen.
  - **Tools:** tool and MCP server settings, reload tools, restore the default tools.
  - **Help:** the project on GitHub, release notes and issues. Updates and Settings (⌘,) are in the *OctoCoder*
    menu on macOS; on Windows and Linux, Settings (Ctrl+,) is under File and updates and About under Help.
- **Token meter** above the message box: what the next request will send (the server's own count when it
  reports usage, else an estimate marked `~`). Set the model's **context window** in Settings to see how full it is.
- **Prompt reading progress (llama.cpp):** before a reply starts, the server has to read the whole conversation, which
  can take a while for long chats on local hardware. With llama.cpp, the octopus shows how much it has read (45%…), how
  many tokens, how many came from its cache, and about how long is left. Other servers are not sent the option.
- **Compacting:** the model replaces the conversation so far with a summary (what you asked for, what is done, the files
  involved, what comes next), so a long chat fits in the context again. The earlier messages stay in the chat for you, and the
  summary shows where it happened (click to read it). Use the **Compact** button in the token meter, or type `/compact`,
  optionally followed by what the summary should focus on (`/compact keep the API design decisions`). With a context window
  set, it also happens automatically when the context reaches a share of it (Settings → *Compact automatically at*, 80% by
  default, 0 turns it off), and once per reply when the server rejects a request as too big for its context. Claude Code
  agents write the summary through Claude Code and start a new session from it.
- **Diff previews:** `write_file` and `edit_file` show what they will change, as a coloured diff, *before* you approve
  them. A call that cannot work (file not read, patch does not apply) is rejected without asking you.
- **Undo:** hover a message of yours to undo that turn's file changes, or rewind the whole conversation (see [Checkpoints](#checkpoints-and-undo)).
- **Limits per reply** instead of a round counter, with loop and stall detection (see [Budgets](#budgets-and-runaway-protection)).
- **Agent memory** that persists between chats (see [Memory](#memory)).
- **Images:** attach pictures to a message, and the agent can see images from files and tools (see [Images](#images)).
- **Languages:** the interface is in English, Portuguese (Portugal), Ukrainian, Spanish, French and German
  (Settings → *Language*; by default it follows the system language). The translations may not be fully
  accurate; if you find a mistake, please open an issue or send a fix.

## Images

The agent can look at pictures from three places:

- **Your messages:** click the image button left of the message box, drag image files anywhere onto the window, or
  paste a picture (⌘V / Ctrl+V, e.g. a screenshot). Up to 8 images per message, PNG, JPEG, GIF or WebP, up to 25 MB each.
  You can send images without any text. Click a thumbnail in the chat to enlarge it. Rewinding to a message puts its
  images back in the box.
- **Files on your computer:** `read_file` returns an image file as a picture instead of failing on binary content.
  Ask the agent to look at `./screenshots/bug.png`. (Claude Code agents use Claude Code's own Read tool, which does the same.)
- **Tools and MCP servers:** an image in an MCP tool result (for example a screenshot from a browser or design server)
  is shown on the tool's card and sent to the model. Your own tools can return `{ text, images: [{ data: <base64> }] }`
  (see `resources/default-tools/README.md`).

How it is sent: OpenAI-compatible servers get `image_url` parts (base64 data URLs). The chat format only allows images
in user messages, so a tool's pictures arrive in a user message right after that step's tool results. Claude Code
agents get image blocks through `--input-format stream-json`.

- **The model must support images** (a vision model). If a server rejects a request that contains images, the error
  says so; remove the images or pick another model.
- **llama.cpp:** `llama-server` takes images only when it has a multimodal projector: start it with `--mmproj <file>`,
  or load a model that ships one with `-hf`. OctoCoder asks the server (`/props`, `modalities.vision`) before sending.
  If it says no, images are left out (the model sees a note that they exist) and the chat shows a warning, instead of
  every request failing. Servers that do not report it (older llama.cpp, other servers) simply get the images.
- **Large images are shrunk** before they are stored and sent (longest side 2048 px, about 3.5 MB), so a retina
  screenshot works. An animated GIF or WebP that needs shrinking keeps only its first frame.
- **Storage:** the images are files in an `images` folder inside the chat history folder; the chat `.json` only
  references them. They are deleted with their chat, and when a message is rewound or regenerated.
- **Context:** the token meter counts about 1,500 tokens per image until the server reports the real number.
- **Not covered:** a Claude Code session that is replayed from text (after switching agents) gets a note that earlier
  images are no longer available, not the images themselves.

## Folders

Everything you configure lives in plain files, in folders you choose in Settings → General:

| Folder | Default | Contents |
| --- | --- | --- |
| Chat history | `~/.octocoder/chats` | one `.json` per chat, and an `images` folder with their pictures |
| Agents | `~/.octocoder/agents` | one `.md` per agent |
| Automations | `~/.octocoder/automations` | one `.json` per automation |
| Tools | `~/.octocoder/tools` | one `.ts` per tool |
| MCP config | `~/.octocoder/mcp` | one `.json` per MCP server |
| Agent memory | `~/.octocoder/memory` | one `.md` of notes per agent |

New or empty agents and tools folders get the defaults copied in. The app watches the folders,
so you can edit the files by hand. Settings and automation run history stay in the app's data folder.

## Agents

An agent is a system prompt plus the model, workspace and tools it may use. Pick the agent for a
chat from the header. Manage agents on the **Agents** page, or edit the files directly:

```markdown
---
name: QA
description: Tests code changes and reports what passed and failed.
temperature: 0.2
tools: [list_directory, read_file, run_command, "mcp__github__*"]   # omit for every enabled tool
agents: [project-manager]                                       # agents it can delegate to
# effort: high   (default thinking effort; chats can override)
# model: other-model        workspace: /path/to/repo        readAgentsMd: false
# server: gpu-box   (model server id from Settings → Servers; default: the default server)
# budget: { steps: 30, toolCalls: 100, outputTokens: 50000, minutes: 20 }   # limits per reply, see Budgets
# memory: false   (turn off the agent's long-term memory)
---
You are a meticulous QA engineer...
```

**Model servers:** add as many OpenAI-compatible servers as you like in Settings → **Servers**,
local (llama.cpp, Ollama, LM Studio, vLLM) or remote, each with its own address, API key and default
model. One is the default. An agent runs on the default server unless its `server:` names another
(pick it under "Runs on" on the Agents page), and the header of each chat can switch it to another
server, or to Claude Code, for that chat only. An agent whose server was removed runs on the
default one. Delegated agents use their own server, so a big model on one machine can hand tasks
to a small one on another. Claude Code is listed there too, with a green dot and its version when
the CLI works; making it the default runs every agent that names no server through Claude Code.

**Delegation:** every agent in `agents` becomes a tool, `agent__<id>`, that takes a `task` and
optional `context`.
- The delegated agent works in its own chat, nested under the caller in the sidebar. The tool card
  has an **Open chat** link, so you can watch it and approve its tool calls.
- Stopping the caller stops it too.
- Chains are limited to 3 agents, and an agent can't delegate to another agent already in its chain. An agent *can*
  delegate to a fresh copy of itself (tick its own name under "Can delegate to"); the 3-agent limit stops it there.

The default agents are **OctoCoder** (all tools; delegates to QA and Project Manager), **QA**
(runs tests, builds and linters, and reports PASS or FAIL) and **Project Manager** (checks work
against the README, AGENTS.md, specs and tickets).

**Claude Code harness:** set `harness: claude-code` on an agent (or pick it on the Agents page) to
run its turns through the [Claude Code](https://claude.com/claude-code) CLI instead of the
OpenAI-compatible server. Claude Code must be installed and signed in; set its path in Settings →
Servers → Claude Code if `claude` isn't on your PATH.
- Claude Code runs its own agent loop and built-in tools in the agent's workspace folder. Its text,
  thinking and tool calls appear in the chat (tool cards are display-only). The Claude Code session is
  resumed on each message.
- **Delegation works like for any other agent:** the agents in `agents:` are served to Claude Code as tools
  (`mcp__octo__agent__<id>`). The delegated agent runs in its own chat, nested under this one, with an Open chat link
  on the card, and it can use any harness. The same limits apply (3 agents deep, no loops, an agent may call a fresh
  copy of itself), and delegating runs without asking unless the agent's `toolApproval` says `ask`. When an agent has
  delegates, Claude Code's own built-in sub-agent tool (`Task`/`Agent`) is switched off, so sub-agents are always
  these chats. Not offered while `permissionMode` is `plan`. Without `agents:`, Claude Code's own sub-agents stay
  available (shown as plain tool cards).
- **OctoCoder's tools and MCP servers** are served to Claude Code too (`mcp__octo__<name>`), next to its own,
  so it can use the browser, for example. The agent's `tools` list, the tool settings and `toolApproval` apply as
  for any other agent. In `plan` mode only read-only tools are offered; `bypassPermissions` never asks.
- For Claude Code's own tools, set `permissionMode` (`default`, `acceptEdits` (default), `plan` or
  `bypassPermissions`) to control what it may do unattended.
- **Usage limit:** with *Continue after the Claude Code or Codex usage limit resets* (Settings → Servers), a run that hits
  the limit waits for the reset and then carries on in the same session. Stop gives up. The app must stay open.
- `model` is passed to Claude Code (empty = its default); `temperature` and the budget are ignored.
  The agent's prompt is appended to Claude Code's system prompt. Chat titles use the first message.

**Codex harness:** set `harness: codex` on an agent (or pick **Codex** on the Agents page, or next to the model in a
chat) to run its turns through the [Codex CLI](https://developers.openai.com/codex/cli). Install it and sign in once
with `codex login`; set its path in Settings → Servers → Codex if `codex` isn't on your PATH. It works like the Claude
Code harness: the same OctoCoder tools, MCP servers, memory and delegation, approvals in the chat, images, thinking
effort, compaction, undo, and continuing after the usage limit. The differences:
- OctoCoder talks to `codex app-server` (tested with Codex 0.180.0). The session is resumed on the next message.
- The models offered are the ones Codex lists for your account.
- `permissionMode` sets Codex's sandbox and approval policy, which apply to its own commands and edits:

  | `permissionMode` | Sandbox | Asks you |
  | --- | --- | --- |
  | `default` | read-only | before edits, and when a command needs more than the sandbox allows |
  | `acceptEdits` | workspace-write | when a command needs more (outside the workspace, network) |
  | `plan` | read-only | never; nothing can be changed |
  | `bypassPermissions` | none | never |

- Your `~/.codex/config.toml` still applies, including its own MCP servers. OctoCoder turns off Codex's memories and
  its `AGENTS.md` loading (OctoCoder handles both), and its sub-agents when the agent has agents to delegate to.

**AGENTS.md:** every turn, the agent reads `AGENTS.md` from its workspace folder and from each
parent folder up to the repository root (the folder that contains `.git`). Outside a repository,
only the workspace folder is checked. The files are added to the system prompt, outermost first,
so nested files take precedence. Turn this off per agent with `readAgentsMd: false`.

### Budgets and runaway protection

Every reply has limits, set in Settings and overridable per agent (`budget:` in the agent file; `0` = unlimited):

| Limit | Default | Counts |
| --- | --- | --- |
| `steps` | 50 | model requests |
| `toolCalls` | 150 | tool calls in total |
| `outputTokens` | unlimited | tokens the model generates |
| `minutes` | 30 | wall-clock time, **not** counting time spent waiting for your approval or an answer |

When a limit is reached the model is *not* cut off: a notice appears in the chat, tools are switched off, and it
is asked to say what it finished and what is left. The same happens when:

- **a loop:** the same tool call returned the same result again (a warning is added to the result on the 3rd
  time, tools are switched off on the 5th; any file edit resets the count, since results may then differ);
- **a stall:** four steps in a row in which every tool call failed;
- **malformed calls:** three steps in a row of nothing but invalid tool calls.

The summary is optional: set `summarize: false` in the agent file (or turn off "Summarize when a limit is reached" in the agent's settings) and the run just stops, with a short "Stopped because …" notice and no extra model request.

### Questions the user does not answer

By default an agent that asks you something (`ask_user`, or Claude Code's question tool) waits as long as it takes, and the wait does not count against the `minutes` limit. In the agent's settings you can turn on **Answer for me when I do not reply to a question**, choose how many seconds to wait and edit the automatic answer. It is given to the agent as your reply (as "Other" for choice questions), and the question card shows when it will be sent. In the agent file:

```yaml
questionTimeout:
  enabled: true
  seconds: 120
  response: "The user did not answer in time. Use your best judgment and say what you assumed."
```

Older agent files with `maxToolRounds: n` still work (it becomes `budget.steps`).

### Robustness with small models

- **Parallel tool calls:** calls that only read (`read_file`, `read_pdf`, `grep`, `glob`, `list_directory`, `fetch_url`, or any tool
  with `readOnly: true`, or an MCP tool the server marks read-only) run at the same time. Anything that may change files
  runs alone, in the order the model gave.
- **Malformed tool calls:** broken JSON is repaired when that is safe (trailing commas, code fences, text around the
  object, missing brackets). A reply cut off by the output limit is *never* repaired, since that would run a call with half
  its arguments. Wrong or missing arguments, and unknown tool names, come back to the model with the expected shape
  (`Read_File` and `functions.read_file` still find `read_file`). The model's history always contains valid JSON.
- **Stopping mid-task:** an empty reply, a reply cut off by the length limit, or one that ends on "let me …:" after
  tool results gets a notice asking it to continue (up to 3 times in a row).
- **Server hiccups:** HTTP 5xx / 429 and dropped connections are retried twice with a pause; a refused connection or a
  400 is not.

### Checkpoints and undo

Before the first change a turn makes, OctoCoder saves the workspace so the turn can be undone. Hover one of your
messages in the chat:

- **Undo file changes**: restores the files, keeps the conversation (the model is told, so it re-reads before editing).
- **Rewind**: restores the files, removes that message and everything after it (also the chats of agents it delegated
  to), and puts your text back in the message box.

How it works:

- **Inside a git repository:** the whole working tree, untracked files included, is written to a commit object with a
  temporary index. Your branch, index and stash are never touched. It is kept alive by `refs/octocoder/<chat>/<id>` and
  also covers `run_command` and any other tool. Before restoring, the current state is saved as
  `refs/octocoder/<chat>/undo-<time>`, so an undo can itself be undone with `git checkout <ref> -- .`. Git-ignored files
  are not in the snapshot (the file tools back those up separately). A repository at your home folder is skipped as too big.
- **Anywhere else:** the file tools (`write_file`, `edit_file`) copy each file before they first change it, into
  `~/.octocoder/checkpoints`. Shell commands cannot be undone there, and the turn is marked so.
- Restoring reverts *everything* in the workspace to before that turn, including edits you made yourself in the meantime.
- Claude Code harness chats get a git snapshot at the start of each turn (not in plan mode).

### Memory

Each agent has a notes file (`~/.octocoder/memory/<agent id>.md`, change the folder in Settings). Its contents are added
to the agent's system prompt in every chat. The agent edits it with two tools, `remember` and `forget`, and you can edit
it on the **Agents** page. Notes are short (500 characters), the file is capped at 8,000 characters, and secrets and
one-off task details are discouraged in the prompt. Turn it off per agent with `memory: false`. Claude Code agents use
the same `remember` and `forget` tools (bridged in), so one memory follows an agent whichever harness it runs on; they
are told to keep notes here rather than in Claude Code's own per-folder memory.

## Web access

Turn on **Web access** in Settings → General to use OctoCoder from a web browser while the desktop app
is running. It is the same app and the same chats: open the address shown there.

- It is off by default and listens on this computer only. **Allow other devices on the network** opens it
  to your network; the connection is plain HTTP, so use it only on a network you trust, or put it behind a
  VPN or an HTTPS proxy.
- The address carries a secret token. Whoever has it can do everything you can, including run commands.
  **New token** signs every browser out.
- Only in the desktop app: the agent's browser window, opening HTML pages, opening folders, MCP sign-in,
  installing updates and the web access settings.
- It serves the built UI: with `npm run dev`, run `npm run build` first.

## Automations

On the **Automations** page, an automation sends a prompt to an agent when its trigger fires:

- **Every N minutes**, or **daily** at a time (optionally on certain weekdays). A daily run missed while the app was closed happens once on the next start.
- **External event (webhook)**: `POST http://127.0.0.1:<port>/hooks/<id>?token=<secret>`, or send the
  secret in an `X-Octo-Token` header. The request body is passed to the agent. The server only
  listens on this computer (default port 4777, set in Settings). To receive GitHub or Linear
  webhooks, forward a public URL to it with a tunnel. Alternatively, poll with an interval automation
  that uses the GitHub or Linear MCP server.

The prompt can use these placeholders:
- `{{lastRun}}`: the previous run's time, e.g. "find issues opened since {{lastRun}}".
- `{{payload}}`: the webhook body.
- `{{date}}`: the current date.

Each run starts a new chat, or continues one chat. A run is skipped while the previous one is
still going. You get a system notification when a run finishes, or when any chat needs approval
while the window isn't focused. Tools that need approval wait in the run's chat, so set
`autoApprove` on the MCP servers and tools an automation should use unattended. Automations run
while the app is open; on macOS that includes when no window is open.

## Tools

Tools are TypeScript files in the **tools folder** (Settings → General; default `~/.octocoder/tools`).
Each top-level `.ts` file is a tool. The folder is watched, so adding, editing or deleting a file
reloads the tools right away. A new or empty folder gets the default tools copied in:

| Tool | What it does | Default |
| --- | --- | --- |
| `get_current_time` | Local date, time and timezone | runs without asking |
| `sleep` | Wait a number of seconds (up to 10 minutes per call), e.g. for a build or deploy to finish; Stop ends the wait | runs without asking |
| `calculate` | Exact math via a safe parser (no `eval`) | runs without asking |
| `fetch_url` | HTTP GET, HTML converted to text | runs without asking |
| `list_directory` | Browse a folder | runs without asking |
| `read_file` | Read a file with line numbers; `offset` and `limit` for long files | runs without asking |
| `read_pdf` | Extract the text of a PDF, page by page; `pages` (e.g. `2-5`) for long documents; no OCR | runs without asking |
| `grep` | Regex search in file contents (respects `.gitignore` in a repo; content / files / count modes, context lines) | runs without asking |
| `glob` | Find files by pattern (`**/*.ts`, `src/**/index.{ts,js}`), newest first | runs without asking |
| `edit_file` | Change part of a file with a unified diff, applied by the system `patch` command | asks first (shows a diff) |
| `write_file` | Create or overwrite files | asks first (shows a diff) |
| `run_command` | Run a shell command (60 s timeout) | asks first |
| `browser_open` | Start browsing in a real browser window (Chromium, runs JavaScript, keeps logins) with a web search (`query`) or an address; returns the page as text with every link, button and field numbered | runs without asking |
| `browser_read` | Read the open page again; `find` shows only the lines mentioning some text, `offset` pages through long pages | runs without asking |
| `browser_act` | Click, type (optionally pressing Enter), press keys, pick from dropdowns, scroll, back / forward / reload, close | asks first |
| `browser_screenshot` | Picture of what the browser window shows (needs a model that can see images) | runs without asking |
| `browser_images` | Lists the pictures on the page (photos, also inside links and cards, charts, canvases, videos, CSS backgrounds), or shows chosen ones to the model: the original file when it can be read (shrunk if large), else how it looks on screen | runs without asking |
| `browser_url` | The address and title of the page open in the browser, without reading the page | runs without asking |
| `browser_network` | The browser's network log, like Chrome DevTools' Network panel: list the page's requests (filter by address, type, method or errors), or one request's headers, sent data and response body (secret header values hidden) | runs without asking |
| `browser_cookie` | Get one cookie by name (its whole value and settings) for a site (default: the open page) | asks first |
| `browser_cookies` | List, add, edit and remove the browser's cookies for a site (default: the open page), or clear them all for it | asks first |
| `browser_eval` | Run JavaScript in the open page and return the result | asks first |
| `ask_user` | Ask you a question: free text, pick one option, or pick several (each choice has an "Other" field) | runs without asking |

**Browsing like a person:** agents are told to start from a search, a site's home page or an address you gave, and
then click through, use the site's search box and menus, instead of making up deep addresses from memory (those are
often wrong or out of date). `browser_open` enforces it: it only opens home pages, web searches, addresses the agent
has seen as a link or visited, local servers, and addresses marked `given_by_user`. Anything else is refused with
directions on how to get there by browsing. To allow any address, set `ALLOW_GUESSED_URLS = true` in `browser.ts` in
your tools folder.

**Bot checks (Cloudflare and others):** when a site shows a security check ("Just a moment…", "verify you are human",
a CAPTCHA), the browser holds the page back from the agent and waits. Automatic checks usually pass by themselves
within seconds. While a check is on screen the browser keeps its hands off the page: it reloads the check once without
any of its own additions (the agent's pointer, its dialog handling) and only watches it from a separate script context
the page cannot see, so nothing of OctoCoder's can stop the check from working. When a person is needed, the toolbar turns amber ("Needs you"), the window flashes and you get a
notification: complete the check in the window and the agent carries on (it waits up to 3 minutes, then tells the agent
to ask you). Agents are told never to solve or get around these checks themselves, and a site that blocks the browser
outright is reported as such, so the agent does not keep retrying.

**The web browser:** the `browser_*` tools share one browser window. It opens beside OctoCoder without taking focus,
so you can watch what the agent does and **sign in to sites yourself**. Its toolbar shows the page's address and what the agent is
doing ("Clicking “Sign in”", "Typing…"); back, forward, reload and the address bar work for you too (type an
address or a search). While the agent acts, a glow runs around the page, and the agent's pointer is drawn on the page: it
glides to each element it uses, outlines it, labels the action and ripples on every click (it is left out of the
agent's own screenshots). Cookies and logins are kept between runs, in a
profile of their own (not your everyday browser's). Pop-ups open in the same window, page dialogs (`alert`, `confirm`)
are answered automatically and reported to the agent, downloads are cancelled, and pages get no camera, microphone,
location or notification access. Closing the window is fine: the next call opens a new one.

**Read before edit:** `edit_file` and `write_file` (when overwriting) refuse to touch a file the model has not read in
this chat, or that changed since it read it (by a command, by you, by another program). The error tells the model to
`read_file` again. New files are always fine.

**How `edit_file` applies patches:** models write diffs that are nearly right, so before calling `patch` OctoCoder
fixes hunk line counts, blank context lines that lost their leading space, stray `---`/`+++` headers and code fences;
finds each hunk in the file even when its line number is off or its indentation differs (tabs vs spaces); and fills in
context from the file where the model wrote too little (`patch` otherwise assumes a hunk with little trailing context
belongs at the end of the file). The patch runs on a temporary copy, so a patch that half-applies changes nothing. CRLF
files keep their line endings. It needs the `patch` command (macOS and Linux have it).

A tool file default-exports a definition (or an array of them):

```ts
import type { ToolDefinition } from './octocoder'

export default {
  name: 'roll_dice',
  description: 'Roll an N-sided die.',
  parameters: { type: 'object', properties: { sides: { type: 'integer' } }, required: ['sides'] },
  defaults: { enabled: true, autoApprove: true },
  run({ sides }) {
    return 1 + Math.floor(Math.random() * Number(sides))
  }
} satisfies ToolDefinition
```

- **Helpers:** files starting with `_` (like `_util.ts`) and `.d.ts` files are not loaded as tools. Tools can import them, and npm packages installed in the folder.
- **Loading:** each tool is bundled with esbuild and runs in the app's main process with full access to your computer. Only add tools you trust.
- **Errors:** files that fail to compile or validate are listed in Settings → Tools.
- **Workspace:** `ctx.resolvePath()` resolves paths against the **workspace folder** set in Settings.
- **Optional fields:** `readOnly: true` (may run in parallel), `preview(args, ctx)` (returns a diff to show before approval; throw to reject early), `backsUp: true` with `ctx.files.backup(file)` (undo support); see `resources/default-tools/README.md`.
- **Permissions:** turn tools on or off, or let them run without asking, in Settings → Tools. A tool's `defaults` only set the initial values.
- **Restore:** Settings → Tools has a button that copies back any missing default tools.
- **Updates:** when a new version improves a default tool, your copy is replaced only if you never edited it. Edited
  copies are kept (the button above does not overwrite them either).

The default tool sources live in [resources/default-tools/](resources/default-tools/).

### Language servers (LSP)

The built-in `lsp` tool gives agents code intelligence: go to definition, find references, show a type,
list or search symbols, and list a file's errors. After `edit_file` or `write_file`, the file's errors are
added to the result. It works for OpenAI-compatible and Claude Code agents. Turn it off in Settings → Tools,
and add `lsp` to the `tools` list of an agent that has one.

**Settings → LSP** lists the supported servers, with a switch for each and whether it is installed. A server is
used when its command is on your `PATH`.

| Supported | Command | Install |
|---|---|---|
| TypeScript, JavaScript | `tsc` (TypeScript 7 or later) | `npm install -g typescript` |
| Python | `pyright-langserver` | `npm install -g pyright` |
| C# (needs the .NET SDK) | `csharp-ls` | `dotnet tool install --global csharp-ls --version 0.28.0` |

Next.js projects use the TypeScript server. For C#, `~/.dotnet/tools` must be on your `PATH`.

Add other servers by hand to `~/.octocoder/lsp.json` (**Settings → LSP → Open**):

```json
{
  "go": { "command": "gopls", "extensions": { ".go": "go" }, "roots": ["go.work", "go.mod"] },
  "lua": { "command": "lua-language-server", "extensions": { ".lua": "lua" }, "roots": [".luarc.json"] }
}
```

A language server may run code from the project it analyzes (build scripts, plugins, the project's own
TypeScript), even though the tool runs without asking. Turn it off before working in folders you do not trust.

## MCP servers

MCP server configs are `.json` files in the **MCP config folder** (Settings → General; default
`~/.octocoder/mcp`). The folder is watched, so hand edits apply right away. A file is either one
server named after the file, or the common `mcpServers` format, so configs from other MCP clients
can be dropped in as-is:

```jsonc
// github.json: one server, named "github"
{ "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_TOKEN": "..." } }

// team.json: several servers
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/Projects"] },
    "linear": { "url": "https://mcp.linear.app/mcp" },
    "remote": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer <token>" } }
  }
}
```

You can also manage servers under **Settings → MCP servers** (or click the MCP indicator in the
header). You can add servers by pasting JSON, and edit, rename, enable/disable or remove them;
each change is written to the folder immediately. New servers are saved as `<name>.json`. If two
files define the same server name, a file named after the server wins over a multi-server file.

- **Transports:** stdio (`command`, `args`, `env`, `cwd`), Streamable HTTP (`url`, `headers`), and legacy SSE (add `"type": "sse"`).
- **Authentication:** see [Signing in to remote servers](#signing-in-to-remote-servers).
- **Tool names:** tools appear to the model as `mcp__<server>__<tool>`. The tool list refreshes when a server reports a change.
- **Approval:** MCP tools **ask before every call** by default. Add `"autoApprove": true`, or a list of tool names, to a server to skip the prompt. You can also turn this off per tool in Settings → Tools, or with "Always allow" in the chat.
- **Disabling:** `"disabled": true` keeps a server in the config without connecting.
- **PATH:** the app adopts your login shell's `PATH`, so `npx`, `uvx` and `docker` work even when it is opened from the Dock.
- **Status:** the panel shows each server's status, version, tools and errors (including the end of its stderr output). It has reconnect and enable/disable controls.
- **Shutdown:** stdio servers are shut down when the app quits.

Only MCP *tools* are supported for now. Resources and prompts are not used.

### Signing in to remote servers

Remote servers that use OAuth, such as Linear (`https://mcp.linear.app/mcp`), need only a `url`.

1. Add the server. When it answers that you must sign in, its status shows **Sign-in needed**, and
   the header indicator turns amber.
2. Click **Sign in** in Settings → MCP servers.
3. Your browser opens the server's sign-in page. After you approve, it redirects back to
   `http://127.0.0.1:<port>/callback`, and the server connects.

How it works:

- **Protocol:** OctoCoder registers itself with the server (dynamic client registration) and uses
  PKCE, following the MCP authorization spec.
- **Token refresh:** access tokens are refreshed automatically. If a refresh fails, the server goes
  back to **Sign-in needed** and its tools stop until you sign in again.
- **Storage:** tokens are stored in `mcp-auth.json` in the app's data folder, not in the MCP config
  folder. They are encrypted with the OS keychain when it is available. The **Sign out** button
  (next to a signed-in server) deletes the token. Removing a server deletes its credentials.
- **API keys instead:** to use an API key or personal token, set an `Authorization` header, for
  example `"headers": { "Authorization": "Bearer lin_api_..." }`. OAuth is then not used. To turn
  OAuth off without a header, set `"oauth": false`.
- **Pre-registered clients:** for servers that do not support dynamic registration, give your own
  client and a fixed callback port. Register `http://127.0.0.1:<callbackPort>/callback` as the
  redirect URI with the provider. `scope` defaults to what the server asks for.

  ```json
  { "url": "https://example.com/mcp", "oauth": { "clientId": "...", "clientSecret": "...", "callbackPort": 8976, "scope": "read write" } }
  ```

Automations cannot sign in for you. Sign in once from Settings before an automation relies on the
server.

## Layout

```
src/main/       Electron main process: chat engine (agent loop, delegation), LLM client, agents, automations,
                tool loader, MCP client and config, AGENTS.md reader, storage, updater
resources/default-tools/    tool files copied into a new tools folder
resources/default-agents/   agent files copied into a new agents folder
src/preload/    contextBridge API exposed as window.octo
src/shared/     types shared by the main process and the UI
src/renderer/   React UI (shadcn components in src/renderer/src/components/ui)
```

## License

OctoCoder is © 2026 Ivan Teixeira and released under the Project Noncommercial Network Copyleft
License (PNNCL) 1.0. See [LICENSE.md](LICENSE.md) for the terms.
