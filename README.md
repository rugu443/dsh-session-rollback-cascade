# dsh-session-rollback-cascade

> TRAE-style session rollback + cascading session deletion for DeepSeek Harness.
> Two session plugins merged into one — deleting a session also purges its rollback state.

**两个会话级插件合成一个：TRAE 式「回退」 + 侧栏「删除会话（级联）」。**

DeepSeek Harness 只提供归档、不提供删除；回退插件又要按会话落一大堆持久化状态。分开装时，
删掉的会话会把这些状态永久留在磁盘上——包括**永不过期**的 recovery gap，它会让此后所有跨过
该轮次的回退被永久拒绝，而没有任何界面能清除它。合并后，删除动作在同一次调用里把这些状态一起清掉。

## 目录

- [功能](#功能) — [回退](#回退原-domitor-syhdsh-rollback) · [删除会话](#删除会话原-dsh-session-delete-cascade) · [合并带来的新增能力](#合并带来的新增能力)
- [安装](#安装) — [桌面端](#桌面端) · [从旧插件迁移](#从旧的两个插件迁移)
- [使用](#使用) — [回退命令](#回退) · [删除会话](#删除会话-1)
- [实现说明](#实现说明) · [开发](#开发) · [已知边界](#已知边界) · [许可](#许可)

---

## 功能

### 回退（原 `@domitor-syh/dsh-rollback`）

- **按轮次回退**：最近 10 轮检查点，通过按钮或 `/rollback` 发起
- **文件与对话同步恢复**：恢复旧内容、找回删除的文件、撤销新建
- **确认后执行**：弹窗展示受影响文件与外部修改警告
- **草稿回填**：回退后把原消息与可恢复附件放回输入框
- **恢复进度保留**：失败后可 `retry` 或 `abort`

### 删除会话（原 `dsh-session-delete-cascade`）

- **侧栏菜单项**：会话行 `⋯` → 「删除会话」（危险色）
- **确认弹窗**：列出将被连带删除的子会话
- **递归删除**：连同全部子代理子孙；fork 会话不受影响
- **彻底清理**：日志、投影缓存、搜索索引、工作区记账，**以及该会话的 rollback 状态**
- **安全护栏**：有任务在跑、或有未完成的回退事务时拒绝删除

### 合并带来的新增能力

删除一个会话时，以下 rollback 存储会一并清除（原来完全不管）：

| 存储 | 键 | 说明 |
|---|---|---|
| `checkpoints-v2/sessions/s-<hex>.jsonl` | UTF-16LE hex | 逐轮检查点 |
| `checkpoints-v2/<sanitized>.jsonl` | 净化后的 id | 旧版布局，仍会被读取 |
| `baselines-v1/s-<hex>.json` | UTF-16LE hex | 回退基线 |
| `recovery-gaps-v1/s-<hex>.json` | UTF-16LE hex | **永不过期**，会永久阻塞回退 |
| `transactions-v1/<sha256>.json` | SHA-256 | 未完成事务 |
| `rescues-v1/<sha256>/` | SHA-256 目录 | 文件救援点 |

---

## 安装

### 桌面端

**设置 → 插件 → 添加插件**，填入包名：

```
dsh-session-rollback-cascade
```

装完**完全退出并重开 App**。

> ⚠️ 桌面端 profile 不能用 CLI 安装（`profile "desktop" is managed exclusively by the Electron application`）。

### 从旧的两个插件迁移

先卸载旧的，再装新的，避免功能重复注册：

```sh
dsh plugin --profile <profile> remove @domitor-syh/dsh-rollback
dsh plugin --profile <profile> remove dsh-session-delete-cascade
dsh plugin --profile <profile> add dsh-session-rollback-cascade
```

持久化数据**无需迁移**：新插件读写的是同一批路径（`~/.dsh/storages/dsh-rollback/*`），
旧的检查点、救援点、gap 记录全部照常生效。

---

## 使用

### 回退

检查点覆盖**最近 10 轮**，按轮次回退。

| 命令 | 用途 |
| --- | --- |
| `/rollback` | 选择轮次并打开确认弹窗 |
| `/rollback latest` | 直接回退最近的检查点（不弹确认框 ⚠️） |
| `/rollback <n>` | 直接回退到第 n 轮之前 —— **不弹确认框、立即执行** ⚠️ |
| `/rollback list` | 查看可回退轮次 |
| `/rollback preview <n>` | 预览受影响文件 |
| `/rollback retry` | 继续未完成的恢复 |
| `/rollback abort` | 对话尚未提交撤回时，补偿文件操作 |
| `/rollback rescues` | 查看文件救援点 |
| `/rollback state` | 查看当前回退状态 |
| `/rollback diagnose` | 诊断信息 |

> ⚠️ **带参数的 `/rollback <n>` 与 `/rollback latest` 会跳过确认弹窗直接执行** —— 框架无法拦截带参数的
> 输入行（contributions/decorations 只对裸 token 生效，带参数的命令直接交给 handler）。
> 需要确认弹窗请用不带参数的 `/rollback` 或点击侧栏按钮。
> 内部 `rollback/query` 只开放 `list` / `state` / `preview` / `file` 四种只读查询。

运行中不能回退。回退只处理具备恢复依据的已跟踪文件，不是整个工作区备份。

### 删除会话

侧栏会话 `⋯` → **删除会话** → 确认弹窗 → 删除。

删除严格按以下顺序，保证任何中间状态都不撕裂：

1. 收集血缘（从持久化 header 读，含全部 subagent 子孙）
2. **拒绝**：血缘中任一会话有在跑的任务（回合 / 子代理 / 后台任务 / 定时提醒）
3. **拒绝**：血缘中任一会话有**未完成的回退事务**（会提示先 `/rollback retry` 或 `abort`）
4. 释放 Agent（深度优先，先子后父）
5. 清投影缓存
6. 删日志目录
7. 从工作区记账移除
8. **清除 rollback 全部存储**

第 2、3 步拒绝时不删除任何东西。第 4～8 步各自容错，失败只记日志。

> **recovery gap 不阻止删除。** 它是路径不匹配的永久记录，没有任何用户命令能清除它；
> 把它当成删除的前置条件会让会话永远删不掉。它在这里被直接清除。

---

## 实现说明

| 文件 | 职责 |
|---|---|
| `src/index.ts` | Host 入口：回退服务 + 删除路由 |
| `src/service.ts` | 回退核心（捕获、预览、执行、恢复） |
| `src/session-delete.ts` | 删除路由：血缘遍历、有序删除、拒绝检查 |
| `src/rollback-state-purge.ts` | rollback 存储的键编码与清除（合并的核心价值） |
| `src/client/index.ts` | Client 入口：合并两半，各自 try/catch |
| `src/client/rollback-client.ts` | 回退 UI（按钮、弹窗、轮次选择器） |
| `src/client/session-delete-client.ts` | 删除 UI（菜单项、确认弹窗、toast） |
| `src/invariant.ts` | 已废弃的空入口（`@deprecated`）：DSH 0.2.1 起不再有 invariant 服务，仅为旧配置保留 |

### 两个必须知道的 cordis 约束

**1. Client 只能有一个 `client.js`。**
DSH 的 `__ModuleLoader__` 按 manifest module id 分配 fiber，一个包只能注册一个 client bundle。
两半因此各自保留独立的 locale 命名空间（`rollback` / `session-delete`）、独立样式表、独立 `apply`，
由 `src/client/index.ts` 组合，一半失败不会清空另一半的 slot。

**2. Host 的 `inject` 只写回退半边，删除半边用延迟注入。**

> 同一条规则还有第三个后果：**未在 `inject` 中声明的服务，只能通过 `ctx.get(name)` 取，
> 不能用 `ctx.sessionPersistence` 这种属性读法**——cordis 的 Proxy 会对未声明的属性名直接抛
> `cannot get property "x" without inject`。删除半边需要的 `sessionPersistence` /
> `workspaceRegistry` / `sessionProjectionCache` 因此全部走 `this.service(name)`，
> 并用 `requireService` 在缺失时报 `session/delete-unsupported` (501)，而不是静默跳过。

cordis 把数组当**必需集合**：多写一个缺失的名字会让整个 Host 半边永久停在 pending，且没有任何报错。
但它同时也用 `inject` 构建 fiber 的服务查找表——**没写进 `inject` 的名字，`ctx.get()` 永远返回
`undefined`**，即使提供者后来激活了也一样。

这正是 1.0.0 版本的 bug：删除路由用 `ctx.get('connection')` 取服务，拿到 `undefined` 后静默跳过注册，
浏览器点删除得到 HTTP 404，而回退半边（服务都声明了）一切正常。

1.0.1 的修法：删除半边改用 `ctx.inject(['connection'], scope => ...)`——只为该 scope 声明依赖，
不阻塞插件，等提供者激活后再注册路由。

---

## 开发

```sh
pnpm install --ignore-scripts
pnpm exec tsdown                       # 构建 lib/index.js, lib/invariant.js, lib/client.js
node scripts/typecheck-host.mjs        # DSH 面向文件的类型检查
node tests/manual/purge.test.mjs       # purge 的 5 个断言
```

> 本机沙箱禁止 esbuild 派生子进程（`EPERM spawn`），因此 `vitest` 无法启动。
> `tests/manual/purge.test.mjs` 用 node 原生类型剥离直接跑 `src/rollback-state-purge.ts`，
> 覆盖同样的断言。上游那 37 个测试文件需要无沙箱环境才能跑。
>
> 另：pnpm 必须用 `node-linker=hoisted`（已写进 `.npmrc`）。junction 布局下 Node 解析不到
> 构建链里的 `ansis`。

---

## 已知边界

- 附件请求图缓存不清理（需先读日志拿内容哈希，代价不成比例）
- 血缘只覆盖已落盘的会话；纯内存中尚未 materialize 的子会话不在 `session.list()` 里
- 删除是「整条血缘全或无」
- 回退只跟踪 write/edit 结果与显式监视路径的有界扫描，不覆盖任意 shell / 终端 / 未注册工作区变更
- `recovery-gaps-v1` 记录永不过期（上游设计），只能靠删除会话清除

---

## 许可

MIT。回退部分版权归 domitor-syh（`@domitor-syh/dsh-rollback`），
删除部分版权归 Changqin1024（`dsh-session-delete-cascade`），两者均为 MIT。
