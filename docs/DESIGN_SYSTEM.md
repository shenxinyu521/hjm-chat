# HJM·CHAT 视觉与交互设计规范（DESIGN_SYSTEM.md）

本文档是 HJM·CHAT 视觉审美与前端交互的**单一事实源**。核心目标：**彻底去除“AI 模板 / 蓝紫 SaaS”廉价感，打造对标 Apple Native / Telegram macOS / Things 3 / Linear Monochrome 的一线精品 macOS 软件。**

---

## 1. 审美定调：Studio Obsidian & Warm Alabaster（建筑级中性单色 + 苹果温润质感）

HJM·CHAT 默认**自动跟随 macOS 系统外观**（同时支持应用内手动切换 `System / Dark / Light`）：
- **零蓝紫 AI 味**：全界面严禁使用带蓝紫偏色的深灰底（如 `#101218`）或廉价电光靛紫主色（如 `#637BFF`）。
- **深色模式（Studio Obsidian & Smoked Graphite）**：纯粹中性碳黑基底（`#121213`）、苹果烟熏石墨毛玻璃侧栏、克制 `1px` 极细描边与微高光、纯象牙白主按钮，长时间阅读深邃冷静、零视觉疲劳。
- **浅色模式（Gallery Paper & Warm Stone）**：画廊级纯白对话画布（`#FFFFFF`）配微暖石膏色 macOS 毛玻璃侧栏（`#F5F4F1`）、实体哑光曜石黑自有消息气泡（`#1C1C1E`）与温润暖石对方气泡（`#F2F1EE`），克制、温润、极具工业设计高级感。
- **克制用色原则**：彩色仅在表达真实语义时以极小面积出现（Apple 绿表示在线/批准、经典蓝仅用于链接与 `@提及`、警示琥珀与克制绯红仅用于风险提示与破坏性操作）。

---

## 2. 语义色彩 Token（强制写入全局 CSS 变量）

严禁在组件 JSX/TSX 中写死散落色值。所有样式必须通过以下语义 Token 引用：

### 2.1 深色模式（`[data-theme="dark"]`）
```css
:root[data-theme="dark"] {
  /* 窗口与表面（纯粹中性碳黑与石墨，零蓝紫偏色） */
  --bg-canvas: #121213;
  --bg-sidebar: rgba(24, 24, 26, 0.84);
  --bg-inspector: #161618;
  --bg-surface-1: #1B1B1E;
  --bg-surface-2: #242428;
  --bg-composer: #1B1B1E;
  --bg-code: #0D0D0E;
  --bg-hover: rgba(255, 255, 255, 0.055);
  --bg-active: rgba(255, 255, 255, 0.095);

  /* 描边与光影 */
  --border-divider: rgba(255, 255, 255, 0.07);
  --border-card: rgba(255, 255, 255, 0.095);
  --highlight-inset: inset 0 1px 0 rgba(255, 255, 255, 0.06);
  --shadow-card: 0 2px 10px rgba(0, 0, 0, 0.34);
  --shadow-popover: 0 24px 60px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255, 255, 255, 0.08);

  /* 文字层级 */
  --text-primary: #F2F2F4;
  --text-secondary: #98989F;
  --text-muted: #63636A;

  /* 品牌主色（建筑级象牙白单色主操作） */
  --accent: #F2F2F4;
  --accent-hover: #FFFFFF;
  --accent-soft: rgba(255, 255, 255, 0.085);
  --accent-text: #E4E4E8;
  --accent-on: #121213;
  --link-color: #63A8FF;

  /* 实体语义色（克制哑光中性，去机器人蓝紫标签） */
  --agent-bg: rgba(255, 255, 255, 0.065);
  --agent-border: rgba(255, 255, 255, 0.13);
  --agent-text: #D4D4DA;

  --local-bg: rgba(48, 209, 88, 0.1);
  --local-border: rgba(48, 209, 88, 0.24);
  --local-text: #6EE7A0;

  /* 状态色（克制原生语义） */
  --status-success: #30D158;
  --status-success-bg: rgba(48, 209, 88, 0.12);
  --status-warning: #F5A623;
  --status-warning-bg: rgba(245, 166, 35, 0.12);
  --status-danger: #FF5A5F;
  --status-danger-bg: rgba(255, 90, 95, 0.12);

  /* 消息气泡（无描边实感层阶） */
  --msg-own-bg: #2C2C31;
  --msg-own-border: transparent;
  --msg-own-text: #F5F5F7;
  --msg-other-bg: #1B1B1E;
  --msg-other-border: transparent;
}
```

### 2.2 浅色模式（`[data-theme="light"]`）
```css
:root[data-theme="light"] {
  /* 窗口与表面（画廊纯白 + 微暖石膏 macOS 侧栏） */
  --bg-canvas: #FFFFFF;
  --bg-sidebar: rgba(245, 244, 241, 0.86);
  --bg-inspector: #FAF9F7;
  --bg-surface-1: #FFFFFF;
  --bg-surface-2: #F2F1EE;
  --bg-composer: #FFFFFF;
  --bg-code: #F6F5F2;
  --bg-hover: rgba(20, 20, 22, 0.045);
  --bg-active: rgba(20, 20, 22, 0.08);

  /* 描边与光影 */
  --border-divider: rgba(20, 20, 22, 0.075);
  --border-card: rgba(20, 20, 22, 0.1);
  --highlight-inset: inset 0 1px 0 rgba(255, 255, 255, 0.92);
  --shadow-card: 0 2px 10px rgba(20, 20, 22, 0.05), 0 1px 2px rgba(20, 20, 22, 0.04);
  --shadow-popover: 0 20px 50px rgba(20, 20, 22, 0.14), 0 1px 3px rgba(20, 20, 22, 0.06);

  /* 文字层级 */
  --text-primary: #18181A;
  --text-secondary: #68686F;
  --text-muted: #98989F;

  /* 品牌主色（哑光曜石黑主操作） */
  --accent: #18181A;
  --accent-hover: #2E2E32;
  --accent-soft: rgba(24, 24, 26, 0.07);
  --accent-text: #18181A;
  --accent-on: #FFFFFF;
  --link-color: #0066CC;

  /* 实体语义色 */
  --agent-bg: #F2F1EE;
  --agent-border: rgba(20, 20, 22, 0.12);
  --agent-text: #3F3F46;

  --local-bg: rgba(15, 118, 110, 0.08);
  --local-border: rgba(15, 118, 110, 0.2);
  --local-text: #0F766E;

  /* 状态色 */
  --status-success: #1E9E4A;
  --status-success-bg: rgba(30, 158, 74, 0.09);
  --status-warning: #C67D08;
  --status-warning-bg: rgba(198, 125, 8, 0.09);
  --status-danger: #D9383A;
  --status-danger-bg: rgba(217, 56, 58, 0.09);

  /* 消息气泡（实体哑光墨黑自有气泡 + 暖石对方气泡） */
  --msg-own-bg: #1C1C1E;
  --msg-own-border: transparent;
  --msg-own-text: #FFFFFF;
  --msg-other-bg: #F2F1EE;
  --msg-other-border: transparent;
}
```

---

## 3. 排版、间距与圆角几何

- **字体栈**：
  - 正文：`-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif`
  - 代码/时间戳/元数据：`"SF Mono", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace`
- **字阶与行高**：
  - 窗口标题 / 会话名：`14px` / `font-weight: 600` / `letter-spacing: -0.015em`
  - 消息正文：`14px` / `line-height: 1.58`（中英混排节奏紧致清晰）
  - 侧栏列表标题：`13px` / `font-weight: 550`
  - 元数据 / 时间戳：`12px`（严禁小于 `12px` 的可读文字），时间戳统一 `tabular-nums`
- **圆角体系**：
  - 控件 / 菜单项：`8px` (`--radius-sm`)
  - 卡片 / 审批面板：`11px` (`--radius-md`)
  - 弹窗 / 输入胶囊：`12px` (`--radius-lg`)，消息气泡采用有机聊天气泡圆角 `16px`（收尾角 `4px`）
- **实体视觉区分（去机器人贴图）**：
  - **真人头像**：圆形（`999px`），按身份确定性分配 6 组低饱和建筑有机色（暖陶、灰鼠尾草、淡石板、砂褐、雪松、静银）。
  - **Agent 头像**：圆角方盾（`9px`），哑光单色材质配等宽双字母 Monogram（如 `OP` / `NT`），禁止在聊天流中刷屏卡通机器人图标与重复 `[Agent]` 方框徽标。

---

## 4. 动效与微交互规范

- **统一缓动曲线**：`cubic-bezier(0.22, 1, 0.36, 1)`（干脆利落的 macOS 原生阻尼感）。
- **时长分级**：
  - Hover / 按钮反馈：`120ms`
  - 面板滑入 / 思考链折叠 / 审批状态切换：`200ms`
  - `⌘K` 命令面板 / Modal 淡入：`160ms`
- **流式渲染铁律**：
  - 同发送者 3 分钟内连续消息自动分组，收紧间距并省略重复头像与标题头；
  - 仅在用户距底部 `< 80px` 时自动贴底，上翻阅读时浮现轻巧「回到底部」胶囊。

---

## 5. 反「AI 味」视觉红线（强制审查项）

1. **禁止蓝紫 SaaS 配色与霓虹渐变**：严禁 `#637BFF` 类电光紫蓝大面积铺色，严禁按钮、标题或背景出现廉价渐变。
2. **禁止机器人图标与徽标刷屏**：聊天主界面用头像几何形状（圆 vs 方盾）与 `@handle` 自然区分人与 Agent，拒绝满屏机器人脸与 `[Agent]` 药丸标签。
3. **禁止工具栏套框与表单教程文案**：macOS 工具栏图标默认无边框悬浮，悬浮才显轻灰底；输入区简洁紧凑，不堆砌“Enter 发送…”冗余提示语。
4. **禁止登录页塞入运维调试条**：服务连接检测在登录页收至底部极轻状态行（或移入设置），保持打开第一眼如原生精品软件般克制优雅。
5. **纯真人单聊必须极度纯粹**：无任何 AI 概念、按钮或角标打扰。
