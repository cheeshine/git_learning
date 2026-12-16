# dsh-worktable — DSH 项目工作台

在 DSH Web 的右列，给每个项目一个常驻的「工作台页面」。页面显示什么、怎么显示，由**项目目录里的数据**定义；工作台只提供入口和承载。

当前阶段：**M0 骨架已跑通**（前缀路由 + 静态托管 + 右列 iframe）；agent 侧多了「打开指令」（右列可被 agent 自动切到指定项目）。

## 现状

| 阶段 | 内容 | 状态 |
|---|---|---|
| M0 | 宿主半一条前缀路由 + 静态托管；客户端半右列「工作台」tab + iframe | 已通 |
| 打开指令 | agent 调 `worktable_open`，打开的页面自动切到该项目的工作台 | 已通 |
| 打开指令 · 按会话定向 | 只切**发起那个会话**的页面（多页面/多设备互不打扰），拿不到会话才退回广播 | 已实现，端到端未验 |
| M1 | 读 `worktable.json`，导航 + 页面切换，空态 | 待做 |
| M2 | `endpoints` + `command` kind + 任务模型 + 按钮 | 🟡 宿主半已通（跑命令 / 任务状态 / 输出缓冲 / 停止）；按钮由项目页自己画，任务输出走轮询 |
| M2+ | `file` kind：GET 读 / POST 写**清单里声明的那个文件**（页面上的输入落盘靠它） | 已通（刷题项目 的「在工作台里写代码」在用） |
| 页面 → 会话 | 页面经客户端半的 `sessions.binding(id).session.prompt(...)` 往**本页绑定的会话**发消息（项目页的「核对答案」用；文本由页面定，宿主只搬运）。页面点按钮前先 ping 一次自检（版本戳 / 服务探测），不回话就说「客户端半是旧版，硬刷新」 | 已通（真 GUI 端到端） |
| 会话拉状态 | 工具 `worktable_state`：报出「哪个会话开着哪个项目 + 最近任务输出（含跑样例结果）」 | 已通 |
| M3 | SSE 变更推送 + 「有更新」提示条 | 待做 |
| M4 | `proxy` / `stream` | 待做 |

自演示项目就是本仓库自己：`dsh-worktable/.worktable/index.html`。它页面里会调一次宿主半，顺带验证同源鉴权链是通的。

## 一句话架构

DSH Web 里挂**一条**前缀路由 `/worktable`；每个项目在工作区里有一个 `.worktable/` 目录，装着页面和一份清单；右列一个 iframe 指向 `/worktable/<项目>/`。

```text
~/workspace/<项目>/.worktable/
├── worktable.json     ← 导航 + 接口声明（纯数据）
├── index.html         ← 起始页：让用户选页面
├── pages/*.html       ← 各页面，想怎么写怎么写
└── scripts/*.sh       ← 被按钮调用的脚本
```

```text
DSH Web :3080
├── /                   官方前端（fallback 被 dsh-web-app 占着）
├── /api/*              官方 API
├── /plugins/*          插件 bundle
└── /worktable/*        我们挂的唯一一条前缀路由
        ├── /                    项目列表（JSON）
        ├── /events              指令流（SSE）：agent 的「打开工作台」从这里推给页面
        ├── /<项目>/<文件>        → 该项目的 .worktable/<文件>
        ├── /<项目>/api[ /<名字>]  → 清单里的接口：GET 列清单，POST 跑命令（M2）
        ├── /<项目>/tasks[...]    → 任务状态 / 输出缓冲 / 停止（M2）
        └── /<项目>/events        → SSE：变更推送 + 任务输出（M3）
```

> 事件流是 **SSE 不是 WebSocket**：`registerUpgrade` 只支持精确路径、没有前缀版，按项目注册升级路由会让「加项目」变成「改代码 + 重启」。理由见 [docs/dsh-host-api.md](docs/dsh-host-api.md)。

## agent 让页面打开工作台

用户说「进入用量看板 Plus 项目」「打开项目工作台」，agent 调工具 `worktable_open(project)`：

```text
agent → worktable_open(project)
      → 宿主半按目录名 / 清单标题解析项目，往 /worktable/events 广播 {type:'open', project}
      → 每个打开着的页面收到 → 右列切到「工作台」tab，并选中该项目
```

- 页面没开着（SSE 没连上）就没人接：工具返回的 `delivered` 是 0，agent 会让你先打开或硬刷新 <http://127.0.0.1:3080>。
- 指令是广播：同时开着多个页面时每个都会切过去（按会话定向是待办）。
- 动作在页面里发生，所以跟用哪个浏览器无关，也不依赖 CDP。

## 七条定下来的决策

1. **挂进 DSH Web**，不起独立服务（零端口、零生命周期、同源红利）。
2. **一条前缀路由**，不是每个项目一条（新增项目零注册、零重启）。
3. **项目的接口是数据不是路由**——增删改接口 = 改 `worktable.json` 一行 = 即时生效、零重启、不影响其他项目。
4. **承载面在右列**：左列只有 264–420px，塞不下页面；右列默认 45% 视口、可多 tab、可全屏。
5. **执行任务归宿主管**，页面只是视图（刷新/切走不丢输出）。
6. **页面改动不自动重载**，给「有更新，点击刷新」提示条。
7. **「打开工作台」= 工具 + 广播，不是宿主操纵 UI**：agent 只能把指令推进页面，右列怎么切由页面自己做（所以跟浏览器、跟 CDP 都无关）。

## 怎么往下走

见 [docs/design.md](docs/design.md) 的「开发顺序」。第一步是 M0 骨架：一条前缀路由 + 静态托管 + 右列 iframe + 一个硬编码的 `.worktable/index.html`。

## 文档

- [docs/design.md](docs/design.md) — 架构、数据模型、执行任务模型、已否决的方案、开发顺序、待定项
- [docs/dsh-client-api.md](docs/dsh-client-api.md) — 客户端侧实测：座位表、基座模块白名单、右栏 tab 注册
- [docs/dsh-host-api.md](docs/dsh-host-api.md) — 宿主侧实测：`webServer` 路由、资源协议、文件读写、终端、HMR
- [docs/prior-art.md](docs/prior-art.md) — 同类项目参考（better-sidebar 等）
