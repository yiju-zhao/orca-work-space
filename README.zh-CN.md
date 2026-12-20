# Work Space

把 Orca 对话中提到的所有文件与 URL 汇聚到同一个右侧边栏，同时支持本机工作区与配对远程 SSH 主机。

[English README](README.md) · [Releases](https://github.com/yiju-zhao/orca-work-space/releases) · [Orca 插件页](https://orca.dev/plugins/yiju-zhao/orca-work-space) · [MIT License](LICENSE)

![Work Space 浅色与深色侧栏预览：支持按主题分组、行内彩色对话标签与原生文件/链接快捷弹窗（示例数据均为虚构）。](assets/preview.png)

## 它解决什么问题

Orca 原生的 **Files** 面板展示完整目录树；**Work Space** 与之互补，只聚合你在 **Antigravity**、**Claude Code** 和 **Codex** 对话中实际提及过的文件与 `http(s)` 链接，让你不必翻目录或回翻冗长聊天记录，就能立刻回到报告、截图、代码片段和 PR 页面。

自动适配所有 Orca 工作区类型：

- **Group 群聊**：严格匹配群聊共享记录，并将提及归属到发言的 Bot，绝不混入 Bot 私有 Home 对话。
- **Agent Bot**：汇聚该 Bot 近期对话中提到的全部文档、图片、代码与网址。
- **Git 仓库 / Worktree / 文件夹**：在本机与配对远程 SSH 主机上统一检索并打开对话中出现过的工作区资源。

## 安装

在 **Orca Community Plugins** 插件市场搜索 **`Work Space`** 一键安装，或使用 Orca CLI：

```sh
orca plugin install yiju-zhao.group-workspace
```

也可以直接通过 GitHub 仓库安装：

```sh
orca plugin install yiju-zhao/orca-work-space
```

安装完成后，在 Orca 中打开右侧边栏（**`⌘L`**），切换到 **Work Space** 标签页即可使用。

## 核心功能

- **`时间 | 主题 | 对话` 三种分组视图**：按最近提及时间、按主题/项目/主机，或按单个对话（带对应颜色圆点）自由切换浏览。
- **`全部 | 文档 | 图片 | HTML | 代码 | URL` 分类标签页**：实时统计数量，并与搜索关键词、对话标签筛选联动。
- **行内彩色对话标签**：每条记录的路径行右侧都会展示 8 色自适应主题的对话标签；点击任意标签即可筛选该对话的相关文件，再次点击或关闭顶部筛选胶囊即可恢复全部。
- **Orca 原生点击弹窗与直达快捷键**：
  - 点击任意**文件**行弹出原生操作浮层，包含完整路径、复制路径、快速设置入口、**`Open file`**（**`⌘+Click`** — 本机与远程配对工作区均直接在 Orca 主编辑器中打开并聚焦标签页）、**`Open with default app`**（**`⇧+⌘+Click`**）以及 **`Reveal in Finder`**。
  - 点击任意 **URL** 行弹出链接浮层，支持 **`Open in browser`**（**`⌘+Click`**）与 **`Copy URL`**，也可直接 **`⌘+Click`** 在默认浏览器中打开。
- **清爽默认体验与 `⚙` 快速设置**：默认自动隐藏已删除或不存在的历史路径（列表截断时优先保留真实存在的文件）；随时可在 **`⚙` 快速设置** 抽屉中切换「显示不存在的文件」、调整默认分组方式、配置扫描会话数（`1–50`，默认 `15`）或管理 SSH 主机映射。
- **`+` 快速新建笔记**：一键在当前工作区创建 `NOTES.md` 或自定义 `.md` 文档，并立即在 Orca 主编辑器中打开。

## 通过 SSH 访问配对远程主机

当你切换到配对的远程工作区（例如远程 Mac 或 Linux 服务器）时：

- **一键读取 `~/.ssh/config` 自动识别与绑定**：自动读取本机 `~/.ssh/config` 中的主机别名，在侧栏或 **`⚙` 快速设置** 中一键探测并绑定远程主机（保存于 `remoteHostSshMap`，支持 `名称=别名`、前缀、`*` 兜底或 JSON 格式）。
- **零 Shell 字符串拼接**：所有 CLI、SSH、剪贴板与外部应用打开操作均采用 `execFile` 固定参数数组与 stdin JSON 传参，杜绝命令注入风险。
- **安全的只读临时预览副本**：通过默认应用打开远程文件（`⇧+⌘+Click`）或在 Finder 中显示时，仅拉取为 `0o444` 只读临时预览文件，不修改远端内容；可执行脚本仅在 Finder 中定位而不直接运行。
- **远程链接本机直开**：远程对话中提到的 URL 会直接在本机默认浏览器中打开。

## 权限与隐私

Work Space 使用 Orca 的 `trusted-worker` 执行模式，用于在后台运行 `orca search --json`、按需读取本机或配对 SSH 文件并在编辑器/本地预览中打开。同时受 Orca 宿主权限声明严格约束：

| 权限声明 | 用途 |
| --- | --- |
| `workspace:read` | 在 `workspace.changed` 事件时读取当前工作区信息、类型与主机标识 |
| `workspace:write` | 在 Orca 主编辑器中打开被提及的文件，以及点击 **`+`** 时新建 Markdown 笔记 |
| `settings:own` | 读取并保存插件自身设置（`remoteHostSshMap`、`defaultGroupMode`、`showMissingFiles`、`maxSessionsToScan`） |

更多隐私与安全保障：

- **面板 100% 离线**：零外发 HTTP / DNS / favicon 请求，不加载外部字体或 CDN 资源，完全使用 Orca `--orca-*` 浅色/深色主题变量渲染。
- **严格的文件系统边界**：realpath 路径越界校验、拒绝软链接穿越，并内置敏感凭证黑名单（拦截 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.mcp-auth`、`.env*`、`*.pem`、`*.key`、`id_rsa*`、`id_ed25519*`、`.npmrc`、`.netrc`、`credentials.json`、`*secret*.json`）。
- **严格的 URL 校验**：仅接受合法的 `http:` / `https:` 链接，自动过滤含内嵌凭据、控制字符、模板占位符或 XML/SVG 命名空间样板的无效地址。

## 开发与验证

需要 Orca **`>=1.4.291`**。在仓库根目录运行完整验证套件：

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
orca plugin release-entry . --json
```

## 许可证

[MIT](LICENSE) © 2026 yiju-zhao
