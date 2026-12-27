# @vibecontrols/vibe-plugin-session-wezterm

WezTerm + ttyd session provider plugin for [VibeControls Agent](https://www.npmjs.com/package/@vibecontrols/agent).

Cross-platform alternative to the tmux session plugin — works on Windows, macOS, and Linux.

## Installation

```bash
vibe plugin install @vibecontrols/vibe-plugin-session-wezterm
```

Or install globally alongside the agent:

```bash
npm install -g @vibecontrols/vibe-plugin-session-wezterm
```

## Features

- **WezTerm Sessions** -- Create, manage, and destroy WezTerm terminal sessions via workspaces
- **Cross-Platform** -- Works on Windows, macOS, and Linux (unlike tmux which is Unix-only)
- **Web terminal on the real session** -- ttyd serves the browser terminal and runs a small attach bridge that shows the session's WezTerm pane and types into it, so every tab, every reconnect and the CLI (`vibe session exec`, `capture`) work on the same shell
- **Terminal follows your window** -- The session's pane takes the size of the browser terminal that connected, was resized or typed last (like tmux's `window-size latest`), so long lines wrap at the edge of your window instead of being cut off
- **Copy and paste on Windows** -- In the built-in Windows terminal page, a mouse selection is copied as soon as you release the button (a short "Copied" note confirms it); Ctrl+Shift+C, or Ctrl+C while text is selected, copies too. Ctrl+V, Ctrl+Shift+V and Shift+Insert paste once
- **Ctrl+C on Windows** -- Ctrl+C in the web terminal, `vibe session keys --keys C-c` and `vibe session interrupt` stop the running program in cmd.exe and PowerShell, as on Linux and macOS. Each Windows session starts its shell through a small wrapper (`dist/console-wrap.js`, run by the agent's Bun; under the standalone `vibe-windows-x64.exe`, which has no Bun on PATH, the binary runs it with `BUN_BE_BUN=1` through `cmd.exe /d /c`) that turns Ctrl+C back on, because Windows passes "ignore Ctrl+C" from the WezTerm mux server to every shell it starts. Sessions created by an earlier plugin version keep ignoring Ctrl+C; `vibe session interrupt` says so and names the fix (start a new session). If the wrapper cannot be used (for example a path cmd.exe cannot pass), the session starts its shell directly and `vibe session interrupt` says why Ctrl+C cannot stop programs there
- **Right-click menu and links on Windows** -- Right-click in the Windows terminal page opens the same menu as on Linux and macOS (Open link, Copy link, Copy, Paste, Select all, Scroll to bottom). Web addresses open with Ctrl+click (Cmd+click on macOS), and hovering one shows that hint. The mouse wheel scrolls the page's own history, so WezTerm sessions have no mouse-mode switch, and mouse clicks are not passed to programs running in the pane
- **Headless Operation** -- Uses `wezterm-mux-server` for headless session management; shells keep running when the browser disconnects
- **Keys like tmux** -- `vibe session keys` accepts tmux key names (`Enter`, `C-c`, `Up`, `F5`, `M-x`); other text is typed as is
- **Sessions outlive the agent, nothing else does** -- Like tmux sessions, WezTerm sessions keep running when the agent stops or restarts (`vibe stop`, `vibe restart`, `vibe kill`, `vibe uninstall --keep-data`), and the restarted agent picks them up again; a restart never starts a second `wezterm-mux-server`. When the agent stops and no session is left, the `wezterm-mux-server` this plugin started is stopped together with the cmd.exe pane it opens by itself on Windows, its OpenConsole and shell. `vibe uninstall` and `vibe nuke` close the panes of every VibeControls session and then stop that server. Only the server this agent profile started is stopped, by its process ID: servers of other accounts, a server you started yourself, or one still holding your own panes keep running
- **Session Lifecycle** -- Full lifecycle management with health checks
- **Command Execution** -- Run commands in existing WezTerm sessions (on Windows they end with the carriage return cmd.exe and PowerShell need)
- **Terminal Capture** -- Capture terminal output from running sessions
- **Port Management** -- Each web terminal gets its own port from 7881 up. A port counts as free only when nothing on the machine listens on it, so several agent profiles (`vibe start --profile`) can open terminals side by side; if another profile takes the chosen port in the same moment, the next free one is used. A terminal that cannot start says why in plain words (for example "port 7881 is already in use")

## Provider Interface

This plugin registers a `session` provider with the following capabilities:

| Method                 | Description                                                           |
| ---------------------- | --------------------------------------------------------------------- |
| `create(config)`       | Create a new WezTerm session (pane sized from `size`, default 120x30) |
| `get(id)`              | Get session info by ID                                                |
| `list()`               | List all managed sessions                                             |
| `terminate(id)`        | Kill a WezTerm session and its ttyd process                           |
| `execute(id, command)` | Send a command to a WezTerm session                                   |
| `sendKeys(id, keys)`   | Send tmux-style key names or literal text                             |
| `capture(id)`          | Capture current terminal output                                       |
| `getScrollback(id, n)` | The last `n` lines, including the scrollback above the screen         |
| `startTerminal(id)`    | Start a ttyd web terminal attached to the session's pane              |
| `stopTerminal(id)`     | Stop the ttyd process for a session                                   |
| `healthCheck()`        | Check WezTerm and ttyd health                                         |
| `getSystemSessions()`  | List all system WezTerm workspaces                                    |
| `getSystemTerminals()` | List all running ttyd processes                                       |

## Environment variables

A vibe's environment variables (and a session's own) are set inside the new pane's shell; values never go on a command line, through `send-text` or into a log.

- **Linux and macOS**: the shell sources a private (`0600`) temporary file and deletes it before it starts.
- **Windows, cmd.exe**: the pane starts `cmd.exe /v:off /k` on a private temporary batch file of `set` lines that deletes itself. cmd.exe cannot hold values with line breaks, non-ASCII characters or more than 8000 characters; those are left out and reported.
- **Windows, PowerShell** (`powershell.exe`, `pwsh.exe`): a short `-EncodedCommand` reads a private temporary JSON file, sets every variable and deletes the file. Any value works.
- Other Windows shells, and sessions that attach to a WezTerm workspace that is already running, cannot receive the variables.

When a variable could not be set, the agent answers `environmentApplied: false` with a message that says what to change (for example, pick PowerShell as the session's shell), and the VibeControls app shows it on the session. The session's metadata also carries a stable `environmentNotAppliedCode` (`UNSUPPORTED_SHELL`, `UNSUPPORTED_VALUES` or `ATTACHED_SESSION`), the shell's name and the names of the variables (never their values), so the app can show the message in the user's language. Without a configured shell, Windows sessions with variables start the shell named by `ComSpec` (normally cmd.exe).

## The WezTerm server and agent stops

Sessions run in one `wezterm-mux-server` per OS account, shared by every agent profile of that account. The plugin starts that server only when none answers, and stopping, restarting or updating the agent never ends a session.

When an agent stops (`vibe stop`, `vibe kill`, `vibe uninstall`), the plugin also stops the server, on Linux, macOS and Windows, but only when all of these hold:

- the plugin started it (a server you started yourself always keeps running);
- no other agent profile of the same account is running, whichever profile started the server;
- no session pane and no pane of your own is left in it, and no WezTerm window is attached to it;
- the window the server opens by itself when it starts (cmd.exe on Windows, your login shell elsewhere) runs nothing besides its shell. On Linux and macOS a program you started there, such as an editor or a build, keeps the server running.

When any of this cannot be told, the server keeps running. The profiles of one account share the record of the server the plugin started, and one marker per running agent profile, in a folder only that account can use: `vibe-wezterm-mux` in the user's temporary folder on Windows, and `~/.local/state/vibe-wezterm-mux` (or `$XDG_STATE_HOME/vibe-wezterm-mux`) elsewhere.

## Requirements

- VibeControls Agent >= 2.0.0
- Bun runtime >= 1.3.0
- WezTerm and ttyd. The plugin installs both for the current user when they are missing:
  - **Windows**: WezTerm's portable release (no administrator rights needed) and ttyd 1.7.3 go into `%USERPROFILE%\.boff\vibecontrols\tools`. ttyd is pinned to 1.7.3 on Windows because the 1.7.4 to 1.7.7 Windows builds crash as soon as a browser connects. If the download is blocked, install WezTerm from <https://wezterm.org/install/windows.html> and run `vibe restart`.
  - **macOS**: `brew install --cask wezterm`; ttyd with `brew install ttyd`.
  - **Linux**: WezTerm from your distribution or <https://wezterm.org/install/linux.html>; ttyd is downloaded automatically.

## Configuration

| Variable                    | Effect                                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `VIBE_WEZTERM_WEB_TERMINAL` | `pane` (default) shows the session's pane; `shell` opens a separate shell per browser connection (the earlier behaviour) |
| `VIBE_TTYD_CREDENTIAL`      | `user:password` basic auth for ttyd (it always binds to 127.0.0.1)                                                       |

<!-- VIBECONTROLS_OSS_FOOTER_START -->

---

## About VibeControls

**VibeControls** is the agentic engineering mission control for AI-native teams. Vibe-plugins extend the VibeControls agent with new providers, tools, sessions, tunnels, storage backends, and security stages.

- Website: <https://vibecontrols.com>
- Documentation: <https://docs.vibecontrols.com>
- Plugin SDK: <https://github.com/BurdenOff/vibecontrols-plugin-sdk>
- All plugins: <https://github.com/BurdenOff?q=vibe-plugin-&type=all>

## Credits

This plugin builds on the following upstream open-source projects. All trademarks and copyrights remain with their respective owners.

- **WezTerm** — <https://github.com/wezterm/wezterm>

## License

Released under the [MIT License](./LICENSE).

Copyright (c) 2026 Burdenoff Consultancy Services Private Limited, Algoshred Technologies Private Limited, and all its sister companies.

Maintainer: **Vignesh T.V** — <https://github.com/tvvignesh>

**Note**: this plugin is open source under MIT. The `@vibecontrols/agent` runtime that loads and orchestrates plugins is **closed source** and proprietary to Burdenoff Consultancy Services Pvt. Ltd. If you want a fully self-hostable agent, please open an issue or contact the maintainer.

<!-- VIBECONTROLS_OSS_FOOTER_END -->
