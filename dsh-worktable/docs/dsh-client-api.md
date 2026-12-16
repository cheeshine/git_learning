# 客户端侧实测（DSH 0.2.0-rc.2）

> 实测来源：`~/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-*/lib/types/**/*.d.ts` 与未压缩的 `lib/client.js`。
> 版本一变就要重测。这份表是给「动手前先查」用的，不是官方文档。

## 1. 座位能不能插：看 kind

| kind | 语义 | 第三方可插 |
|---|---|---|
| `single` | 唯一占位者 | **不行**。第二次注册抛 `single slot "<键>" already has a registration` |
| `list` | 有序条目 | 行。`id` 唯一即并列，天然加法 |
| `keyed` | 按键分派 | 行。换个 key 就并列 |
| `chain` | 条目自行提名，按 `priority` 升序取第一个非 null | 行，但必须提供 `select` |

报错点原文见 `dsh-client-ui-slots/lib/index.js`。另外「注册未声明的 slot」「重复声明同一子 slot」「chain 缺 select」都在**插件加载期**抛错，不静默降级。

## 2. 左列（ui-sidebar 声明的席位）

外壳 `sidebar`（single/root，ui-sidebar 占用）——注册它就等于整列替换，它声明的下面这些席位会一起消失。

渲染顺序（读 `dsh-client-ui-sidebar/lib/client.js` 的 `SidebarRoot` 得出，bundle **未压缩**）：

```text
[darwin 桌面才有的 topStrip: 折叠键]
logoRow        → sidebar.brand.mark + sidebar.brand.name（非 darwin 时右端还有折叠键）
New Session 按钮
<nav class=panelList>   → sidebar.panellist 的条目，panels.length > 0 才渲染
<div class=regionArea>  → sidebar.workspaces
<div class=footArea>
  ├── <div class=footerActions> → sidebar.footer.action
  └── <div class=settingsArea>  → sidebar.settings
```

| 座位 | kind | owner props | 现占用者 |
|---|---|---|---|
| `sidebar.brand.mark` | single | `{size:number}` | 官方兜底（鱼形标） |
| `sidebar.brand.name` | single | `{children?: never}` | 官方兜底 |
| `sidebar.panellist` | list | `{size:number, active:boolean}` | **空**（默认组合不注册任何全局面板） |
| `sidebar.workspaces` | single | `{wide:boolean, expandSidebar:()=>void}` | ui-workspace（会话/工作区浏览器） |
| `sidebar.settings` | single | `{wide:boolean}` | ui-settings |
| `sidebar.footer.action` | list | `{wide:boolean}` | 空 |
| `sidebar.toggle.badge` | single | `Record<never,never>` | 空 |

- `sidebar.panellist` 条目元数据 = `SidebarPanelMetadata { id: MainPanelId, order, label }`；同一个 id 寻址主列的 `main` keyed slot。label 同时是可见文字、无障碍名与折叠提示。选中不存在的 panel 会抛错并保留当前面板。
- 外壳自己画按钮，用 `renderSlot("sidebar.panellist", {size, active}, {only: id})` 只取该 id 的条目：条目只出 glyph，`size` 宽态 16px / 轨道态 18px；宽态时外壳在右侧补 label 文字，轨道态改出 Tooltip（`delayMs: 500`），当前项带 `aria-current="page"`。
- `wide === false` 表示侧栏当前是 56px 轨道，占用方要自己出 rail 形态。

**左列宽 264–420px（默认 280），收起保留 56px；<1024px 自动收起；打开右栏会收起手动展开的侧栏。** 塞不下完整页面。

## 3. 主列与浮层（ui-layout 声明）

| 座位 | kind | 说明 |
|---|---|---|
| `sidebar` | single/root | 整列 |
| `main` | keyed/root | 主面板按 key 分派；`conversation` 保留给会话界面，其余 key 不带 Session 绑定 |
| `rightbar` | single/root | ui-sidebar-right 占用 |
| `shell.overlay` | list/root | 全窗口浮层，位于所有列之上、滚动容器之外。图层本身 click-through，条目自己 opt-in `pointer-events`。官方注释：the additive seat for a frame-wide surface of your own |
| `shell.leading` | single/root | 窗口左上角 chrome 座，仅 macOS 桌面且侧栏整列隐藏时才挂载 |

服务面 `ctx.layout`：`selectPanel(id)`（缺 key 抛错并保留当前选中）、`openRightbar(track, fullscreen)`、`closeRightbar()`、`panelInfo`。

## 4. 右栏 / 停靠套件（ui-sidebar-right，**session 作用域**）

服务：`ctx.sidebarRight`（导航控制器）、`ctx.sidebarRightTabs`（tab 类型注册表）。

席位：`rightbar.session`(single) / `sidebar.right.pane.tab`(keyed) / `sidebar.right.pane.tab.title`(keyed) / `sidebar.right.tab.guide`(chain) / `sidebar.right.tab.guide.entry`(keyed) / `sidebar.right.tab.menu.item`(list)。

持久化：`localStorage["dsh.sidebar-right.v1.<sessionId>"]`，**每会话一套布局**。
两种形态：`push`（默认，占右轨道，中列让宽）与 `fullscreen`（覆盖窗口）；窗口 <768px 打开自动全屏。
几何：首次打开用视口宽度的 45%，上限 70%；为给中栏保留 400px，会先缩到 300px 再报空间不足。

官方已注册的 tab 类型（全部走 `ctx.sidebarRightTabs.register`，档位 `builtin`）：

| kind | 包 | 备注 |
|---|---|---|
| `files` | dsh-client-ui-sidebar-files | 工作区目录树，命令 `workspace.files` |
| `terminal` | dsh-client-ui-sidebar-terminal | node-pty，刷新后恢复保留进程 |
| `browser` | dsh-client-ui-sidebar-browser | **Web profile 不挂载**，只有 desktop 有 |
| （文档预览） | dsh-client-ui-sidebar-documentpreview | 表格 / PDF / 图片 / Office 只读预览 |

### 注册一个 tab 类型（三件套）

照抄 `dsh-client-ui-sidebar-files/lib/client.js` 的结构：

```js
// 1. 静态面：这个类型是什么
ctx.effect(() => ctx.sidebarRightTabs.register({
  id: 'my-plugin',            // 实现身份，全局唯一；正文和标题都用它做 key
  kind: 'my-page',            // 类型判别符，openTab 用的名字
  multiple: false,            // 省略 = 每格同 kind 只留一个
  keepMounted: false,
  // patterns 省略 = 页面型，按 kind 打开，不认领资源地址
  title: (address) => '标题',
  guide: [{ id, order, title: () => '…', description: () => '…', icon }],  // 可省，省了不进 + 菜单
}), 'my-plugin: type')

// 2. 正文：同一个 id 作 key
ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
  name: 'sidebar.right.pane.tab', key: 'my-plugin', locale: NS, store, inject,
  children: { 'my-plugin.actions': { kind: 'list', scope: 'session' } },   // 可选
}, MyBody)), 'my-plugin: body')

// 3. 动态标题（可选）
ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
  name: 'sidebar.right.pane.tab.title', key: 'my-plugin',
}, MyTitle)), 'my-plugin: title')
```

打开：`ctx.sidebarRight.openTab(kind, { params })` / `openTabFromTarget` / `openResource(address, opts)`。

**`keepMounted` 到底管什么**（读 `ui-sidebar-right/lib/client.js` 得出）：右栏给每个会话保留一份视图，`TabSlot` 只在 `seat === 'sidebar.right.pane.tab' && definition.keepMounted === true` 时才调 `retainTab(tab.id)`；而 `SidebarSessionViews.prune()` 会把「不是当前会话、又没有保留 tab」的视图 `retire()`（React 卸载）。所以：

| 取值 | 行为 | 代价 |
|---|---|---|
| 省略 / `false` | 切走会话 → 正文卸载；切回来 → 全新挂载（iframe 里的页面整页重载，页面内存状态归零） | 无 |
| `true` | 正文留在后台继续活着（滚动位置、轮询、任务输出都还在） | 每个开过它的会话各留一份常驻（后台仍会跑） |


参数按 kind 声明（`SidebarRightTabParamsMap` 是可合并扩展的）：

```ts
declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap { 'my-page': { projectId?: string } }
}
```

**要点：一个 kind 可以同时有一个 `builtin` 和一个 `extension` 注册，`extension` 生效并可以接管 `builtin`；同 band 重复注册同一 kind，或 `id` 重复，都会抛错。**

## 5. 基座模块白名单（决定能 `require` 什么）

web 前端的模块加载器建表时**就这 8 项**：

```js
{
  "react": …, "react/jsx-runtime": …, "react-dom": …, "react-dom/client": …,
  "@deepseek-ai/cordis": …,
  "@deepseek-ai/dsh-client-store": …,
  "@deepseek-ai/dsh-client-ui-slots": …,
  "@deepseek-ai/dsh-client-ui-primitives": …,
  "@deepseek-ai/dsh-client-ui-dockkit": …   // ← 官方分裂树引擎，可直接 require
}
```

取证方式（文件名带哈希会变，按内容找）：

```bash
cd ~/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-web-frontend/dist/assets
grep -l "dsh-client-ui-dockkit" *.js
# 在命中的 index-*.js 里搜 "react-dom/client"，紧跟的静态表就是基座
```

**其它 `@deepseek-ai/*` 不在基座里。** 需要官方服务走 cordis 的 `ctx` 注入（`package.json` 的 `dsh.client.inject`），不是 `import`；要 import 别的插件的导出，得在 `dsh.client.external` 里声明它——那是「另一个插件 bundle 的导出」，不是 npm 包。

> 「react 与 `@deepseek-ai/*` 全部 external」这个流传的说法不准确。

## 6. 状态数据是白拿的（做多会话总览不用注入服务）

`dsh-client-ui-session` 给**每一个 root 作用域 slot 组件**挂了三把标准 hook：

| hook | 类型 |
|---|---|
| `useSessions` | `SnapshotSelectorHook<SessionListState>` —— 会话列表与当前选中 |
| `useSessionStatus` | `SnapshotSelectorHook<ReadonlyMap<SessionId, SessionStatus>>` |
| `useSessionRetainInfo` | 每会话引用计数 |

```ts
interface SessionStatus {
  running: boolean | undefined;                               // 工作中
  pendingInteraction: SessionPendingInteraction | undefined;   // 待你决定
  completionUnread: boolean;                                   // 已完成未确认
}
```

session 作用域组件另有 `useSession` / `sessionId` / `useProjection`。

直接读服务也可以（插件的 `ctx.get(name)`，2026-10-15 实测）：

| 服务 | 读什么 | 形状 |
|---|---|---|
| `sessions` | `sessions.list.getSnapshot()` | `{ ids, byId, phase, projectionsBySession }`；`phase === 'ready'` 才算读完 |
| `sessions` | `sessions.binding(id).session.prompt([{type:'text',text}], 'queue')` | **以用户身份往某个会话排一条消息**（官方聊天框 `conversation.send()` 落的就是这一句）。2026-10-15 实测 |
| `workspaces` | `workspaces.list.getSnapshot()` | `{ items, archivedSessionIds, pinnedSessionIds, state, phase, error }`（本机会话量数百、约半数已归档） |
| `uiSession` | `uiSession.current.getSnapshot().key` | 前台会话 id |

**发消息这条的坑（踩过）**：客户端服务名是 `sessions`，**没有 `sessionController`** —— 那个名字是照着宿主半的 `ctx.sessionController` 想出来的，客户端探测四个名字全是 `undefined`，表现为「点了按钮没反应/超时」。`prompt` 的签名是**位置参数** `prompt(content, mode, signal, requestId)`，content 是块数组，不是 `{sessionId, content, mode}` 那个对象。`binding(id)` 只对**已 materialize 过的作用域**有效（页面在某个会话里开着就有），拿不到就 `retainAgentScope(id)` 借一份、`prompt` 完 `release()`。要能让 `ctx.get('sessions')` 拿到，`package.json` 的 `dsh.client.inject` 里得有 `@deepseek-ai/dsh-api-session-controller`。

两个 store 都有 `subscribe(fn)`（失效回调），所以「跟着会话集合/归档集合变化做点事」不用轮询。**注意模块作用域里没有 `ctx`**：要用的服务得在 `apply(ctx)` 里捕获（本项目踩过：清理逻辑写在模块作用域，`ctx` 未定义被 try/catch 吞掉，表现为「清理永远返回 0」）。

## 7. 插件包的硬约束

- 产物必须有 `window.__ModuleLoader__.load` 握手，由宿主 `__ModuleLoader__.create({ staticModules })` 建表。
- 只有第 5 节那 8 个基座模块可以裸 `require`。
- 构建**必须在包目录内**执行；在仓库根构建会把产物写错位置，宿主仍加载旧 bundle，表现为「改完不生效」。
- 声明即认领：条目 disposer 会递归移除它声明的子 slot，账本行、贡献与 store 挂载同一生命周期结束。
- **原生表单控件必须自己声明 `color-scheme`**。DSH 的深色只挂在 `body[data-ds-dark-theme]` 上；主题插件里的 `colorScheme` 字段**只用来挑 token 值**（`tokens[name] = modes[active.colorScheme]`），**从没写进 DOM 的 `color-scheme`**。所以 `<select>` 的下拉弹层、滚动条、日期选择器这些走 **UA 样式**的东西会按浅色渲染 —— 如果你又给了 `background: transparent` / `color: inherit`，就是浅底浅字，看不清。
  - 修法：给控件自己写 `color-scheme: dark`，用 `body[data-ds-dark-theme]` 选择器切换（声明式，主题变了不用重渲染）。样式建议注入 `<style>` 而不是内联 —— 内联的 `color` 会盖过 CSS，且改不到 UA 弹层。
  - **iframe 同理，而且更隐蔽**：`prefers-color-scheme` 在被嵌文档里跟随的是**嵌入元素的 `color-scheme`**（没有再往上看操作系统），而 DSH 没设过，所以项目页面判不出外壳是深色。把 `color-scheme` 写在 `<iframe>` 元素上，它才会作为被嵌文档的首选配色传下去。

## 8. 调试入口

官方客户端 `lib/client.js` **没有压缩**。想确认某个座位怎么被渲染，直接读源码比翻文档快：

```bash
cd ~/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-sidebar
node -e "const s=require('fs').readFileSync('lib/client.js','utf8');const i=s.indexOf('function SidebarRoot(');console.log(s.slice(i,i+9000))"
```

## 9. 待验证

- [ ] `main` 面板能从 `useSessions` 拿「当前选中会话」，但拿不到 session 作用域的 `sessionId`/`useSession`——要操作单个会话时怎么接。
- [ ] `panellist` 条目数变化是否即时反映（外壳按 `panels.length` 判空）。
- [ ] dockkit 的公开导出面（宿主不提供 `.d.ts`，要读它的 npm 包）。
- [ ] 在右列承载 iframe 的具体做法：自注册一个 tab 类型，还是别的座位。
