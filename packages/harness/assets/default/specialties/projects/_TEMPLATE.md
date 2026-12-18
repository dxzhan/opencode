# 项目专项：<project-name>

> 项目实例保存到项目 harness：`<global.data>/files/memory/projects/<project>/harness/specialties/<name>.md`
> （旧 `<project>/.ai/specialties/<name>.md` 只读回退）。本模板只给结构；无实例不要硬造。

## 项目边界与真源

- 仓库根/关键模块/分层依赖方向：`<...>`
- 唯一真源/禁止写入目录/运行态路径：`<...>`
- 项目适用技术栈声明：`<STACKS.md 路径>`；关联跑 `~/.ai/specialties/{languages,frameworks}/*.md`

## 确定性门禁（以仓库实际脚本为准）

- 快速/受影响检查：`<command>`
- 全量检查/必须门禁：`<command>`
- 已知环境限制/不能运行的命令及原因：`<...>`

## 项目特有失效形态/边界

- `<形态>` — 反例/触发条件/判据文件（引用 `decisions.md`/`failure-modes.md` 编号，不复制）
- `<owner/禁止编辑文件/共享资源>`

## 覆盖声明

- 如覆盖全局/栈规则，MUST 写「对 <规则路径> 的覆盖 + 理由」；无覆盖写"无"。
