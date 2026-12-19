# Work Space

An Orca Desktop sidebar hub that aggregates **files and URLs mentioned across your conversations** for every workspace type (**Groups**, **Agent Bots**, **Git repos/worktrees**, and **folders**) on both local machines and paired remote SSH hosts.

## Install

```sh
orca plugin install yiju-zhao/orca-work-space
```

Plugin page: <https://www.onorca.dev/plugins/yiju-zhao/orca-work-space>

## Key Features

- **Universal Conversation Files & URLs Hub**:
  - Automatically extracts files and `http://` / `https://` links mentioned across Antigravity, Claude Code, and Codex transcripts via `orca search --json`.
  - Works seamlessly across **Group**, **Bot**, **Repo**, and **Folder** workspaces on both local desktops and paired remote servers over SSH.
  - For **Group** workspaces, strictly matches shared-group transcripts and attributes mentions to the speaking Bot without mixing in private Bot Home chats.
- **Clean Organization & Filtering**:
  - **Grouping modes**: Switch between **`时间`** (chronological), **`主题`** (topic/project/host), and **`对话`** (per-session with matching color dots).
  - **Category tabs**: Filter by **`全部`**, **`文档`**, **`图片`**, **`HTML`**, **`代码`**, and **`URL`** with live counts synced to search and session filters.
  - **Inline color-coded session tags**: Every row displays an 8-tone theme-adaptive session tag aligned on the path line; click any tag to filter by that conversation, or click again / clear the active pill to show all.
  - **Smart defaults**: Automatically hides deleted or missing historical paths by default (prioritizing existing files when capping large lists), with a **`显示不存在的文件`** toggle in Quick Settings (`⚙`) when you want to inspect old paths.
- **Orca-Native Click Popover & Direct Shortcuts**:
  - Click any file row to open an Orca-native floating action popover showing the full path, Copy button, Quick Settings shortcut, **`Open file`** (`⌘ Click` — opens and focuses the tab in Orca's main editor for local and paired remote workspaces), **`Open with default app`** (`⇧ ⌘ Click`), and **`Reveal in Finder`**.
  - Click any URL row to open its popover with **`Open in browser`** (`⌘ Click`) and **`Copy URL`**, or **`⌘ Click`** directly to open in your default browser.
  - Click **`+`** in the header to create `NOTES.md` or a custom `.md` note inside the active workspace and immediately focus it in Orca's editor.
- **One-Click Paired SSH Binding**:
  - Reads aliases from `~/.ssh/config`, supports one-click auto-detection and binding for paired remote hosts (such as a remote Mac mini or Linux box), and manages mappings inside the **`⚙` Quick Settings** drawer.

## Privacy & Security

- **100% offline panel**: Zero outbound HTTP, DNS, or favicon requests; no external CDN assets or fonts; styled strictly with Orca `--orca-*` theme tokens.
- **Zero shell interpolation**: All CLI, SSH, clipboard (`pbcopy` / `wl-copy` / `xclip` / `xsel`), browser open, and external open operations use `execFile` with fixed argument arrays and stdin JSON.
- **Strict filesystem boundaries**: Realpath containment checks, symlink refusal, sensitive credential denylist (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.mcp-auth`, `.env*`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `.npmrc`, `.netrc`, `credentials.json`, `*secret*.json`), executable/script guard (reveals in Finder instead of executing), and `0o444` read-only temp copies when opening remote SSH files externally.
- **Strict URL validation**: Accepts only valid `http:` / `https:` URLs without embedded credentials, control characters, template placeholders, or boilerplate XML/SVG namespaces.

## Settings (`⚙` Quick Settings or `Settings → Plugins → Work Space`)

- **`remoteHostSshMap`**: Map remote environment names or host IDs (e.g. `mac-mini=mac-mini`) to local `~/.ssh/config` aliases.
- **`defaultGroupMode`**: Default grouping mode (`time`, `topic`, or `session`).
- **`showMissingFiles`**: Show historical mentioned paths that no longer exist on the current host (default `false`).
- **`maxSessionsToScan`**: Maximum recent sessions to scan per workspace (`1`–`50`, default `15`).

## Development & Verification

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
```

## License

[MIT](./LICENSE) © 2026 yiju-zhao
