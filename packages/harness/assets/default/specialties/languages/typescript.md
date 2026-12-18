# 语言专项：TypeScript / JavaScript（Bun/Node）

> 引用 `~/.ai/shared/reviewer-duty.md` 通用纪律；本文件只列该语言专项。可由语言自动命中。

## 确定性检查优先

- 包类型检查：从对应 package 目录运行 `bun typecheck` 或 `bun run typecheck:tsc`（仓库声明优先）。
- 受影响测试：对应包目录运行 `bun test <files>`；全量仅在受影响集通过且范围需要时运行。
- 格式/静态：`bun run check` / `bun run lint:changed`（仓库实际脚本为准）。
- 严格模式、`any` 滥用、未处理 Promise/Effect 失败：优先用类型/lint 证据，不靠肉眼断言。

## 常见失效形态

- TypeScript 类型断言/`as any`/非空 `!` 掩盖真实 `undefined`，在边界输入/旧数据形状下崩溃。
- 异步边界：fire-and-forget Promise、缺少取消/超时、`Effect` 中嵌套 service yield 或吞 cause（应观察真实 cause）。
- `JSON.parse`/环境变量/配置入口缺边界校验，或重复防御式 revalidate 已由 schema 保证的内部值。
- 路径拼接穿越、`eval`/动态 import 外部输入、shell 字符串注入；检查是否走项目单点 helper。
- 时间/数值：`Date` 时区、毫秒 vs 秒、`Number` 精度/NaN；序列化丢字段。
- Bun 特有：`Bun.file`/sync FS 在热路径阻塞事件循环；测试临时目录未清理、全局 mock 污染。

## 常见误报

- 已在 Schema/构造器边界校验过的内部类型参数，不必要求每层重复 `typeof` 检查。
- 仅风格偏好（命名/目录）不是缺陷，除非违反项目规则或导致可复现错误。

## 输出要求补充

- 指出受影响 package 与真实运行的类型/测试命令和退出码；未跑写"未覆盖"。
