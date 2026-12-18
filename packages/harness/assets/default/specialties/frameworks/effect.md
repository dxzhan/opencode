# 框架专项：Effect（effect-smol / Effect v4 语义）

> 引用 `~/.ai/shared/reviewer-duty.md`；仅当项目依赖 Effect 且版本匹配时加载（版本以 package.json/lockfile 为准）。

## 确定性检查

- 类型检查优先暴露 Effect 服务/错误通道不一致；测试使用仓库既有 Layer/TestClock/TestServices 模式。
- 禁止用 `Effect.runSync` 绕过异步/服务层来做生产调度（测试/只读投影边界除外且须有理由）。

## 专属失效形态

- 缺少 Layer/服务提供、错误通道被 `orDie`/`catchCause` 静默吞掉，或把失败伪装成默认成功值。
- 作用域/资源泄漏：`forkScoped`、`acquireRelease`、fiber 未随 scope 释放；中断/取消未传播。
- 并发边界：无界并发/未设超时/无界重试或轮询；应使用 semaphore/lock/timeout/backoff 明确语义。
- Service 绑定与嵌套 yield 风格违规、循环依赖、在同步 helper 内不该运行 effect。
- Clock/随机/环境未通过 Effect 上下文注入，导致测试不可复现或时间漂移。

## 常见误报

- 为可读性保留的纯同步校验/构造不需要改成 Effect；只在真实 effectful 工作处返回 Effect。
