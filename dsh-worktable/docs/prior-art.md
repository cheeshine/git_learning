# 同类项目参考

> 数据为 2026-10-14 GitHub API 实测。star 数会变，结构性的结论不会。

工作台的架构已经定了（[design.md](design.md)），这份文档只回答一件事：**别人做过什么、有什么可抄。**

## 结论先行

1. **DSH 生态里已经有一个 4.1k★ 的「侧边栏底座 + 工作台」**：`omdsh-dev/DSH-better-sidebar`。它的 API 设计（`TabDescriptor`）、版本耦合写法、宿主内部契约记录，都是现成教材。
2. **它明确拒绝采用官方全局面板模型**（`main` + `panellist`），改走「原生右侧栏 tab + 自绘底部工作台」。这印证了我们的判断：全局面板占主列会顶掉会话视图，不适合当工具承载面。
3. **分栏引擎不用选型**：官方 `dockkit` 在宿主基座模块表里（见 [dsh-client-api.md](dsh-client-api.md#5-基座模块白名单决定能-require-什么)），直接 `require`。参考实现自研分栏付了 `split.tsx` 3224 行 + `index.tsx` 3276 行。

## 一、最相关：dsh-better-sidebar

| | |
|---|---|
| 地址 | https://github.com/omdsh-dev/DSH-better-sidebar |
| 分量 | ★4,162 / fork 403 / MIT |
| 节奏 | 2026-08-07 创建，2026-10-13 最后 push，当前 v0.26.0 |
| 兼容 | peer 下限 `^0.2.0-rc.2`，仅支持 DSH 0.2.0-rc.2+ |

### 架构（v0.19.0 起）

- **右列完全交给 DSH**：每个 tab 类型注册成**原生 tab 类型**（`ctx.sidebarRight` / `ctx.sidebarRightTabs`），不再自绘右侧面板。
- **插件自留一个底部工作台**：拖拽分栏 + 按会话持久化，可与原生右栏同时展开。v0.19.0 还删掉了自绘右侧面板和「自由窗口」。
- **对外开放 `ctx.betterSidebar`**：`registerTab(descriptor)` / `registerFileViewer(descriptor)`，返回 disposer，必须包在 `ctx.effect(...)` 里（否则 HMR/禁用后残留，下次激活抛 `already registered`）。
- **吃自己的狗粮**：内置 6 个 tab（editor / 文件变动 Git / subagent 任务管理 / sidechat 侧边对话 / terminal-bottom / diff）与 3 个 viewer 全部走同一套 API。README 称已有 **28+ 生态插件**接入。
- `ctx.betterSidebar` **只在 client half**；host half 要读它的状态得走它自己的 HTTP/WS 路由（`/sidebar/api/*`）。

### 可抄什么

- **`TabDescriptor` 的设计**：`docs/external-plugin-guide.md` 共 1275 行，是现成的「怎么设计一个可扩展侧边栏注册表」教材（id / title / icon / description / 排序 / `hidden` / `bottomOnly` / `onOpen`·`onClose`·`onActivate` 生命周期 / `dedupeKey`）。
- **「把宿主已有的能力让回去」的纪律**：宿主 0.1.6/0.1.7 自带 terminal / browser / 文档预览后，它删掉了自己的同名实现，只保留宿主没有的。
- **版本耦合的写实应对**：README 明写「caret 跨 minor 不成立，`^0.1.7-rc.1` 在 0.2.0 宿主上会被启动预检**静默禁用**」，并给出「按 DSH 版本选插件版本」对照表。
- **宿主内部契约的取证**：它记录了「宿主 `.paneBody`（`dsh-client-ui-dockkit`）是有确定高度的块级滚动容器，**不是 flex 容器**」——所以 tab 根必须自己 `height:100%`。这种细节官方文档不会给。
- **原生日志/终端 tab 的恢复语义**：刷新后重新上屏时用同一份 `(sessionId, key, contentId)` 让宿主认回同一个 PTY；不把 terminalId 写进 tab meta（写进去会关掉宿主的「缺了就建」分支，过期 id 会把页签永久卡死）。

## 二、DSH 生态里的其他同类

| 项目 | ★ | 最后 push | 是什么 | 可抄什么 |
|---|---|---|---|---|
| [zhu1090093659/dsh-web](https://github.com/zhu1090093659/dsh-web) | 8,730 | 2026-10-14 | Web 插件聚合生态 / 创意工坊，Apache-2.0 | 分发层；做插件生态时看它怎么组织 |
| [omdsh-dev/dsh-genui](https://github.com/omdsh-dev/dsh-genui) | 581 | 2026-10-14 | 在助手回复里内联渲染交互式 UI 组件 | 产物呈现的另一条路：不进面板，直接进对话流 |
| [liangmianya/dsh-synapse](https://github.com/liangmianya/dsh-synapse) | 524 | 2026-10-05 | 画布式非线性会话工作区 / 分支探索 | 「会话不必是线性列表」这个视角 |
| [zenstory-ai/oh-story-dsh](https://github.com/zenstory-ai/oh-story-dsh) | 512 | 2026-10-10 | 内置 4 个领域工作台（小说 / 短剧 / 游戏 / 视频解说） | 「工作台」在生态里的另一种含义；领域页面怎么组织 |
| [vibeinging/dsh-desktop](https://github.com/vibeinging/dsh-desktop) | 483 | 2026-10-13 | 本地桌面工作区（Sessions / projects / files / 调研 / 插件 / Office 产物） | 「项目」这个一级概念怎么落地 |

### 找同类的方法

生态很大，`topic:dsh-plugin` 的搜索结果是噪音，用关键词搜更准：

```bash
curl -s "https://api.github.com/search/repositories?q=deepseek+harness+plugin&sort=stars&order=desc&per_page=30"
```

## 三、非 DSH 的先例（未做）

VS Code 的 Activity Bar / Side Bar / `contributes.views` 模型、Eclipse Theia 的 phosphor 布局、JetBrains tool windows，以及 React 分栏引擎选型。

**这一节没做，优先级也低**：分栏用官方 dockkit，「侧栏入口 + 内容面」的承载面已被 better-sidebar 验证过一轮。等真要设计「对外注册表 API」时再看，那时重点是 VS Code 的 `contributes.viewsContainers` 与语义命名。
