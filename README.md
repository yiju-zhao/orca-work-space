# Work Space

Every file and URL mentioned across your Orca conversations, aggregated in one right-hand sidebar for both local workspaces and paired SSH hosts.

[中文说明](README.zh-CN.md) · [Releases](https://github.com/yiju-zhao/orca-work-space/releases) · [Orca Plugins](https://orca.dev/plugins/yiju-zhao/orca-work-space) · [MIT License](LICENSE)

![Work Space light and dark sidebar preview with topic grouping, inline session tags, and file/URL action popovers (fictional sample data).](assets/preview.png)

## What it does

Orca's built-in **Files** tab shows your entire directory tree. **Work Space** complements it by surfacing only the files and `http(s)` links that actually came up in your chats—across **Antigravity**, **Claude Code**, and **Codex** sessions—so you can jump straight back to reports, screenshots, code references, and PR links without digging through folders or scrolling old threads.

It adapts automatically to every Orca workspace type:

- **Groups**: Matches shared-group transcripts and attributes each mention to the speaking Bot without mixing in private Bot Home chats.
- **Agent Bots**: Aggregates files and URLs referenced across the Bot's recent conversations.
- **Git repos, worktrees & folders**: Tracks mentioned workspace files and links on your local machine or on a paired remote server over SSH.

## Install

Install from the **Orca Community Plugins** marketplace by searching for **`Work Space`**, or via the Orca CLI:

```sh
orca plugin install yiju-zhao.group-workspace
```

You can also install directly from the GitHub repository:

```sh
orca plugin install yiju-zhao/orca-work-space
```

After installation, open the right sidebar in Orca (**`⌘L`**) and switch to the **Work Space** tab.

## Key features

- **`Time | Topic | Session` grouping**: View mentions chronologically, grouped by topic/project/host, or organized per conversation with matching color dots.
- **`All | Docs | Images | HTML | Code | URL` tabs**: Live category counts synced with your search query and active session filter.
- **Inline color-coded session tags**: Every row shows an 8-tone theme-adaptive session pill aligned on the path line. Click any tag to filter the list to that conversation, and click it again (or clear the active filter chip) to restore all items.
- **Orca-native action popover & direct shortcuts**:
  - Click any **file** row to open a floating popover with its path, Copy button, Quick Settings shortcut, **`Open file`** (**`⌘+Click`** — opens and focuses the file inside Orca's main editor for both local and paired remote workspaces), **`Open with default app`** (**`⇧+⌘+Click`**), and **`Reveal in Finder`**.
  - Click any **URL** row to open its popover with **`Open in browser`** (**`⌘+Click`**) and **`Copy URL`**, or **`⌘+Click`** directly to open in your default browser.
- **Clean defaults & `⚙` Quick Settings**: Deleted or missing historical paths are hidden by default (existing files are prioritized when capping large lists). Toggle **Show missing / deleted files**, adjust default grouping or session scan depth (`1–50`, default `15`), and manage SSH mappings directly inside the **`⚙` Quick Settings** drawer.
- **`+` New Note**: Create `NOTES.md` or a custom `.md` note in the active workspace and open it immediately in Orca's editor.

## Paired remote hosts over SSH

When viewing a paired remote workspace (for example a remote Mac or Linux server):

- **One-click `~/.ssh/config` binding**: Work Space reads host aliases from your local `~/.ssh/config` and offers one-click auto-detection and binding right inside the sidebar or **`⚙` Quick Settings** (stored in `remoteHostSshMap`, supporting `name=alias`, prefix, `*` fallback, or JSON mappings).
- **Zero shell interpolation**: Every SSH, CLI, clipboard, and desktop open invocation uses `execFile` with fixed argument arrays and stdin JSON.
- **Safe read-only external previews**: Opening a remote file in a local default app (`⇧+⌘+Click`) or revealing it in Finder copies it to a `0o444` read-only temporary preview file rather than mutating the remote host; executable scripts are revealed instead of executed.
- **Direct browser open for remote URLs**: Links mentioned in paired remote chats open directly in your local desktop browser.

## Permissions & privacy

Work Space uses Orca's `trusted-worker` execution profile so its Node worker can invoke `orca search --json`, read local or paired-SSH files on demand, and open editors or local preview copies. Orca also enforces its host capability grants:

| Capability | Purpose |
| --- | --- |
| `workspace:read` | Inspect active workspace metadata, type, and host identity on `workspace.changed` events |
| `workspace:write` | Open mentioned files in Orca's main editor and create Markdown notes when you click **`+`** |
| `settings:own` | Read and persist Work Space settings (`remoteHostSshMap`, `defaultGroupMode`, `showMissingFiles`, `maxSessionsToScan`) |

Additional privacy & safety guarantees:

- **100% offline panel**: Zero outbound HTTP, DNS, or favicon requests; no external fonts or CDN assets; styled strictly with Orca `--orca-*` light and dark theme tokens.
- **Strict filesystem boundaries**: Realpath containment checks, symlink refusal, and a built-in denylist blocking sensitive paths and secrets (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.mcp-auth`, `.env*`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `.npmrc`, `.netrc`, `credentials.json`, `*secret*.json`).
- **Strict URL validation**: Accepts only well-formed `http:` / `https:` URLs without embedded credentials, control characters, template placeholders, or XML/SVG namespace boilerplate.

## Development

Requires Orca **`>=1.4.291`**. Run the full local verification suite from the repository root:

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
orca plugin release-entry . --json
```

## License

[MIT](LICENSE) © 2026 yiju-zhao
