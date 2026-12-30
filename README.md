# agy-powertools-mods-focus-group

[中文说明](#中文说明) | [English](#english)

为 Antigravity 2.0 开发的独立社区伴生插件（Companion Mod），在侧边栏提供 **「事项跟进」** 列表（Follow-Up List），遵循 [Agy Powertools Companion Plugin Guide](https://github.com/WhiteBr1ck/agy-powertools/blob/main/docs/COMPANION_PLUGINS.md)。

---

## 中文说明

### 功能特性（v2.1.0）

- **关联所有会话的「事项跟进」列表**：
  - 所有会话均拥有 `done` 状态：**新会话默认 `done: false`（自动显示在列表中）**；首次初始化基线时，**既有旧会话默认 `done: true`（隐藏）**。
  - **会话有更新自动重开**：任意未归档会话一旦有新的更新时间（`updatedAt` 增大），会自动重置为 `done: false` 并重新出现在列表中。
  - 若从 v1 升级，原有「重点关注」列表中的会话会自动迁移为 `done: false, pinned: true` 并保留副标题备注。
- **重点关注置顶 & Pinned Icon**：
  - 支持对任意会话执行「重点关注置顶 / 取消重点关注置顶」，置顶项固定排在列表顶部并显示 pinned 图钉图标。
  - 列表默认按 **`pinned` 置顶优先 → `createdAt` 创建时间倒序** 排列（会话收到回复时不再跳动）。
- **等待他人处理状态**：
  - 新增 `waitingOther` 状态，在 pinned 图标后以琥珀色时钟图标展示；悬停条目在 `完成 (✓)` 按钮前提供一键切换按钮，右键菜单也可切换。
  - 标记为 `Done` 时会自动清除 `waitingOther`。
- **优先级颜色与分类图标**：
  - 右键「事项跟进」条目可设置 **优先级（无 / 高[亮红] / 中[亮黄]）**：有副标题备注时着色在备注上，无备注时着色在主标题上。
  - 支持标记 **个人会话（人物图标）/ 学习提升（书本图标）**，显示在 `pinned` 图标之前并与其保持一致对齐；副标题自动按前置图标数量对齐主标题文字左边缘。
- **副标题备注 & 自动高度**：
  - 列表按实际条数自动变高（无内部滚动条）。
  - 右键「事项跟进」条目 →「添加/编辑备注」（或双击已有副标题）即可编辑备注，支持 `Enter` 保存、`Shift+Enter` 换行。
  - 有副标题时，**副标题采用主标题字号/颜色、原主标题弱化缩小**，且副标题与主标题左边缘严格对齐（自动排除 `pinned` 和 `等待他人处理` 图标宽度）。
  - 备注长文本自动单行截断，鼠标悬停副标题 **1 秒** 自动弹出完整多行浮层。
- **实时同步与视觉对齐**：
  - 自动对齐侧边栏原生分组标题/会话行的字体、颜色、字号与缩进；事件驱动近实时同步标题、更新时间、`running`（16px 脉冲动画 + 子任务角标）、`waiting`（等待确认）、`stopping`（停止中）与 `unread` 未读圆点。
- **Sidecar 状态面板**：
  - 提供令牌鉴权的本地辅助面板，分区域展示「跟进中 / 已完成」，支持快捷置顶、等他人、完成与恢复跟进。

### 安装方式

要求：Node.js >= 20。

#### macOS / Linux

```bash
git clone https://github.com/Lockeysama/agy-powertools-mods-focus-group.git
cd agy-powertools-mods-focus-group
./install.sh
```

#### Windows (PowerShell)

```powershell
git clone https://github.com/Lockeysama/agy-powertools-mods-focus-group.git
cd agy-powertools-mods-focus-group
.\install.ps1
```

安装完成后，在 Antigravity 的 **Customizations / Plugins** 页面启用 `agy-powertools-mods-focus-group`（若未立即显示，刷新或重启 Antigravity 即可）。

### 卸载方式

#### macOS / Linux

```bash
# 卸载插件（保留数据记录）
./uninstall.sh

# 彻底卸载并清除持久化数据
./uninstall.sh --purge-data
```

#### Windows (PowerShell)

```powershell
# 卸载插件（保留数据记录）
.\uninstall.ps1

# 彻底卸载并清除持久化数据
.\uninstall.ps1 -PurgeData
```

### 运行时范围与安全披露

- **本地文件读取**：只读 `DevToolsActivePort`（定位本机 Electron CDP 调试端口）。
- **本地文件写入**：仅读写 `~/.gemini/antigravity/plugin_data/agy-powertools-mods-focus-group/focus-group.json`。
- **网络访问**：零外网请求，仅连接本机 `127.0.0.1` 回环地址（CDP WebSocket 与令牌鉴权的 Sidecar Web UI）。
- **注册组件**：注册 Sidecar `sidecars/focus-group/sidecar.json`；不注册 MCP 或 Hook。
- **边界承诺**：绝不修改 `app.asar`、`~/.gemini/config/plugins/agy-powertools/`、`~/.gemini/config/config.json` 或任何凭据/钥匙串。所有动态 DOM 均使用安全 DOM API 与 `textContent` 构建，不使用 `innerHTML` / `outerHTML` / `insertAdjacentHTML` / `eval` / `new Function`。

### 开发与测试

```bash
npm test
```

---

## English

An independently maintained Companion Mod for Antigravity 2.0 and [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools) that adds a standalone **Follow-Up List (`事项跟进`)** section in the sidebar linked to all conversations.

### Highlights (v2.1.0)

- **Done state for every conversation**: New conversations default to `done: false` (shown automatically); pre-existing conversations default to `done: true` (hidden) via one-time baseline initialization; any non-archived conversation with a newer `updatedAt` automatically reopens to `done: false`.
- **Focus pinning & sorting**: Pin any conversation to keep it at the top with a pin icon; both pinned and regular sections sort stably by `createdAt` descending (no jumping when conversations update).
- **Waiting-on-others status**: Toggle a `waitingOther` clock badge displayed right after the pin icon via the hover button (placed right before Done) or context menu.
- **Priority & category tags**: Set priority (`high` bright red / `medium` bright yellow / `none`) applied to the note (or main title when no note exists), and tag conversations as `personal` or `learning` with distinct icons aligned before the pin icon.
- **Subtitle notes & auto-height**: The list expands automatically without internal scrolling. Add/edit notes via context menu or double-click. When a note exists, note/title typography swaps for quick scanning, left-aligns with the main title (excluding pin/waiting icons), truncates to a single line, and shows a full multi-line popover after hovering for 1 second.
- **Live sync & native styling**: Samples native sidebar fonts, colors, sizes, and indentation, and syncs titles, `running`, `waiting`, `stopping`, and `unread` indicators in near real time.

### Install / Uninstall

Requires Node.js >= 20.

- **macOS / Linux**: `./install.sh` / `./uninstall.sh` (or `--purge-data`)
- **Windows (PowerShell)**: `.\install.ps1` / `.\uninstall.ps1` (or `-PurgeData`)

Then enable `agy-powertools-mods-focus-group` in Antigravity **Customizations / Plugins** (refresh or restart Antigravity if it doesn't appear immediately).

### Runtime & Security Scope

- **Local files read**: `DevToolsActivePort` (read-only).
- **Local files written**: `~/.gemini/antigravity/plugin_data/agy-powertools-mods-focus-group/focus-group.json` only.
- **Network**: Zero outbound requests; loopback `127.0.0.1` only (CDP WebSocket + token-authenticated Sidecar UI).
- **Registered components**: Sidecar `sidecars/focus-group/sidecar.json` only (no MCP/Hooks).
- **Safety guarantees**: Never modifies `app.asar`, `agy-powertools/`, `config.json`, or OS keyrings. Zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval`, or `new Function`.

### License

[MIT](./LICENSE)
