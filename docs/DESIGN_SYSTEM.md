# HJM·CHAT 视觉与交互设计规范（DESIGN_SYSTEM.md）

本文档是 HJM·CHAT 视觉审美与前端交互的**单一事实源**。核心目标：**打造一线高水平、高审美、克制耐看的 macOS 现代软件**。

---

## 1. 审美定调：方案 C「融合平衡」

HJM·CHAT 默认**自动跟随 macOS 系统外观**（同时支持应用内手动切换 `System / Dark / Light`）：
- **深色模式（Linear / Raycast 克制基因）**：低饱和深邃石墨基底（拒绝纯黑 `#000000` 刺眼对比）、`1px` 极细描边与顶部微高光、轻度毛玻璃侧栏，适合长时间技术沟通与高密度 Agent 工具流。
- **浅色模式（Apple Native / Craft 温润基因）**：通透毛玻璃侧栏（Vibrancy）、极净微暖纸面基底、丝滑低对比柔影，白天沟通轻盈舒适、如 macOS 原生精品。
- **跨主题统一纪律**：`10–12px` 黄金圆角体系、精准中英混排字阶、克制的微染色消息区分（**绝不喧宾夺主，把视觉焦点让给消息内容与 Agent 结构化交互卡片**）。

---

## 2. 语义色彩 Token（强制写入全局 CSS 变量）

严禁在组件 JSX/TSX 中写死十六进制色值或 Tailwind 裸色（如 `bg-slate-900`、`text-purple-500`）。所有样式必须通过以下语义 Token 引用：

### 2.1 深色模式（`[data-theme="dark"]`）
```css
:root[data-theme="dark"] {
  /* 窗口与表面 */
  --bg-canvas: #101218;
  --bg-sidebar: rgba(20, 23, 31, 0.78);
  --bg-inspector: #13161F;
  --bg-surface-1: #171A24;
  --bg-surface-2: #1E222F;
  --bg-composer: #161923;
  --bg-code: #0B0D13;
  --bg-hover: rgba(255, 255, 255, 0.05);
  --bg-active: rgba(99, 123, 255, 0.15);

  /* 描边与高光 */
  --border-divider: rgba(255, 255, 255, 0.075);
  --border-card: rgba(255, 255, 255, 0.085);
  --highlight-inset: inset 0 1px 0 rgba(255, 255, 255, 0.07);
  --shadow-card: 0 4px 16px rgba(0, 0, 0, 0.28);
  --shadow-popover: 0 18px 44px rgba(0, 0, 0, 0.55);

  /* 文字层级 */
  --text-primary: #F0F2F7;
  --text-secondary: #9CA3B5;
  --text-muted: #687085;

  /* 品牌主色（冷静克制靛蓝） */
  --accent: #637BFF;
  --accent-hover: #768BFF;
  --accent-soft: rgba(99, 123, 255, 0.15);
  --accent-text: #A5B6FF;
  --accent-on: #FFFFFF;

  /* 实体语义色 */
  --agent-bg: rgba(99, 123, 255, 0.14);
  --agent-border: rgba(99, 123, 255, 0.28);
  --agent-text: #A5B6FF;

  --local-bg: rgba(45, 212, 191, 0.12);
  --local-border: rgba(45, 212, 191, 0.28);
  --local-text: #5EEAD4;

  /* 状态色 */
  --status-success: #34D399;
  --status-success-bg: rgba(52, 211, 153, 0.13);
  --status-warning: #FBBF24;
  --status-warning-bg: rgba(251, 191, 36, 0.13);
  --status-danger: #F87171;
  --status-danger-bg: rgba(248, 113, 113, 0.13);

  /* 消息气泡（克制微染色） */
  --msg-own-bg: rgba(99, 123, 255, 0.13);
  --msg-own-border: rgba(99, 123, 255, 0.24);
  --msg-other-bg: rgba(255, 255, 255, 0.025);
  --msg-other-border: rgba(255, 255, 255, 0.055);
}
```

### 2.2 浅色模式（`[data-theme="light"]`）
```css
:root[data-theme="light"] {
  /* 窗口与表面 */
  --bg-canvas: #FCFCFD;
  --bg-sidebar: rgba(245, 246, 249, 0.76);
  --bg-inspector: rgba(250, 250, 252, 0.88);
  --bg-surface-1: #FFFFFF;
  --bg-surface-2: #F3F4F7;
  --bg-composer: #FFFFFF;
  --bg-code: #F5F6FA;
  --bg-hover: rgba(15, 23, 42, 0.042);
  --bg-active: rgba(59, 91, 219, 0.1);

  /* 描边与高光 */
  --border-divider: rgba(15, 23, 42, 0.075);
  --border-card: rgba(15, 23, 42, 0.08);
  --highlight-inset: inset 0 1px 0 rgba(255, 255, 255, 0.85);
  --shadow-card: 0 3px 12px rgba(15, 23, 42, 0.045), 0 1px 2px rgba(15, 23, 42, 0.03);
  --shadow-popover: 0 18px 40px rgba(15, 23, 42, 0.14);

  /* 文字层级 */
  --text-primary: #14171F;
  --text-secondary: #525B6B;
  --text-muted: #7F8796;

  /* 品牌主色 */
  --accent: #3B5BDB;
  --accent-hover: #324FC7;
  --accent-soft: rgba(59, 91, 219, 0.1);
  --accent-text: #324FC7;
  --accent-on: #FFFFFF;

  /* 实体语义色 */
  --agent-bg: rgba(59, 91, 219, 0.08);
  --agent-border: rgba(59, 91, 219, 0.22);
  --agent-text: #324FC7;

  --local-bg: rgba(13, 148, 136, 0.09);
  --local-border: rgba(13, 148, 136, 0.22);
  --local-text: #0F766E;

  /* 状态色 */
  --status-success: #059669;
  --status-success-bg: rgba(5, 150, 105, 0.1);
  --status-warning: #D97706;
  --status-warning-bg: rgba(217, 119, 6, 0.1);
  --status-danger: #DC2626;
  --status-danger-bg: rgba(220, 38, 38, 0.1);

  /* 消息气泡 */
  --msg-own-bg: rgba(59, 91, 219, 0.085);
  --msg-own-border: rgba(59, 91, 219, 0.18);
  --msg-other-bg: #FFFFFF;
  --msg-other-border: rgba(15, 23, 42, 0.07);
}
```

---

## 3. 排版、间距与圆角几何

- **字体栈**：
  - 正文：`-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif`
  - 代码/时间戳/元数据：`"SF Mono", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace`
- **字阶与行高**：
  - 窗口标题 / 会话名：`14px` / `font-weight: 600` / `letter-spacing: -0.01em`
  - 消息正文：`14px` / `line-height: 1.6`（中英混排呼吸感最优）
  - 侧栏列表标题：`13px` / `font-weight: 500–600`
  - 元数据 / 徽标 / 时间戳：`12px`（**严禁小于 `12px` 的可读文字**），时间戳统一 `font-variant-numeric: tabular-nums`
- **圆角体系**：
  - 列表项 / 按钮 / 芯片：`8px` (`--radius-sm`)
  - 卡片 / 消息气泡 / 审批卡：`11px` (`--radius-md`)
  - 输入框容器 / 弹窗：`12px` (`--radius-lg`)
- **三栏布局规范（macOS 窗口最小尺寸 `960 × 640`）**：
  - **左侧栏（260px 固定可折叠）**：顶部 `48px` 预留 macOS 红绿灯安全区（`padding-left: 78px` 仅在 Tauri overlay 标题栏生效，顶部区域支持 `data-tauri-drag-region` 拖拽）；包含会话搜索/`⌘K`、会话列表（真人/群聊/Agent 视觉精致区分）、在线 Agent 状态摘要、底部当前用户与设置入口。
  - **中间主对话区（flex-1, min-w-0）**：顶部 `48px` 会话头（支持拖拽窗口）+ 虚拟化/平滑消息流 + 底部悬浮质感输入区（支持 `@` 联想弹出 Agent 列表、`/` 指令提示、`Enter` 发送、`Shift+Enter` 换行）。
  - **右侧详情面板（268px 可折叠）**：展示当前会话上下文授权策略（Zero-Trust 提示）、成员与 Agent 列表、快捷拉入成员/Agent、以及 Agent 能力指令说明。

---

## 4. 动效与微交互规范

- **统一缓动曲线**：`cubic-bezier(0.22, 1, 0.36, 1)`（干脆利落的 macOS 原生阻尼感，绝不拖泥带水）。
- **时长分级**：
  - Hover / 按钮反馈：`120ms`
  - 面板滑入 / 思考链折叠 / 审批状态切换：`200ms`
  - `⌘K` 命令面板 / Modal 淡入缩放（`scale 0.98 → 1`）：`160ms`
- **流式渲染铁律**：
  - 流式增量更新不得导致整个消息列表重排闪烁；
  - 仅在用户滚动条距底部 `< 80px` 时自动贴底，用户上翻历史消息时显示轻巧的「回到底部」悬浮胶囊按钮。

---

## 5. 反「AI 味」视觉红线（强制审查项）

以下反模式在 Code Review 与视觉走查中一票否决：
1. **禁止廉价霓虹渐变**：禁止在按钮、标题文字、边框或大面积背景上使用刺眼的紫粉/赛博蓝霓虹渐变。
2. **禁止多余 Emoji 替代图标**：界面导航、状态、按钮统一使用精细线性图标（`lucide-react`，`strokeWidth={1.75}`），禁止用 🤖/🚀/✨ 堆砌 UI。
3. **禁止重阴影与卡片套卡片**：避免三层以上嵌套边框卡片；能用 `1px` 分隔线和留白划分层次的地方，不加多余外框。
4. **禁止弹窗轰炸与臃肿表单**：常用操作（切换会话、找人、新建群、唤起设置）优先支持 `⌘K` 快捷键与轻量抽屉/Popover。
5. **纯真人单聊必须极度纯粹**：在无 Agent 参与的好友单聊中，不展示任何冗余的 AI 营销角标或工具栏干扰，还原纯粹的精品聊天体验。
