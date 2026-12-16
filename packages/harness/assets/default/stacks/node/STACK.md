# stacks/node

> **样本量 4**（含 1 个深度规则库，规则密度极高）。
> **本文件只收"在 Node/TS 项目里会复现"的形态。** 跨栈成立的一律上浮到 `~/.ai/harness/core-rules.md`。

## 必读

- **变更检测 MUST NOT 只用文件大小**：`node_modules` 里的文件常为预分配定长，inode/文件索引才是判据（Linux/macOS 用 inode，Windows 用文件索引）。判据恒假时系统不报错，只是永远漏更新。
- **hardlink 与同一文件 MUST 区分**：包管理器用 hardlink 去重，路径不同但 inode 相同。只比路径会把同一文件认成两份。
- **原生 addon 在打包/部署时可能不落盘**：`node-gyp-build` 类 install 脚本在 `pnpm deploy` 等裁剪流程中可能未执行，运行时报 `No native build was found`。MUST 在打包脚本里显式校验 `.node` 是否存在。
- **peer dependency 冲突会让打包直接失败**：`unmet peer X@^a: found b` 是真实退出码，**MUST 检查退出码**，MUST NOT 只看 stderr 里的警告。
- **ESM/CJS 混用是加载期失败，不是运行期**：import 一个 CJS 模块在某些 Node 版本下静默拿到 default 而非具名导出，问题在深层调用时才暴露。
- **类型标注在 JS 项目里完全不存在**：`// @ts-check` 不开就是无类型，MUST NOT 假设存在任何静态保证。

## 本项目相关

- 无（本项目为 Android/Python，未使用 Node 栈）

## 补充：后台定时任务在开发态烧 CPU（跨 2 项目复现）

- **dev server 里的 `setInterval` MUST NOT 无条件启动**：
  实证：Vite 插件的 `configureServer` 里起 `startHeartbeat()`，每 5s 执行一次
  Redis `KEYS` 全扫描 → **空闲时 CPU 占 29%（8 核跑满 1 核）**。
  现象是"用户没有任何请求，但机器很热" —— **极难归因到 dev 插件**。

- **MUST 提供显式开关**：如 `QBE_NO_HEARTBEAT=1` 才能禁。
  **判据**：dev 环境的默认档位应与生产一致，dev-only 行为 MUST 显式开启而非隐式生效。

- **定时器 MUST 在热重载时被清理**：`module.hot.dispose` 未清 timer →
  每改一次文件就多一个泄漏的 interval，CPU 占用随重载次数**线性增长**。
