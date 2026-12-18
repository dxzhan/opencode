# 专项覆盖层（Specialties）

> 通用规范只放 `~/.ai/shared/`；角色职责只放 `~/.ai/agents/`；**语言/框架/项目专项只放这里或项目 harness 的 `specialties/`**。
> 避免把所有语言、框架、项目细节塞进每个角色 prompt 或通用铁律。

## 固定目录

```
~/.ai/specialties/
├── languages/_TEMPLATE.md       # 语言专项模板（如 typescript.md、python.md）
├── frameworks/_TEMPLATE.md      # 框架/库专项模板（如 effect.md、react.md）
└── projects/_TEMPLATE.md        # 项目专项模板（实例写到项目自己的 harness/specialties/）
```

项目专项实例位置（唯一真源）：`<global.data>/files/memory/projects/<project>/harness/specialties/<name>.md`
（旧 `<project>/.ai/specialties/<name>.md` 仅只读回退）。

## 解析优先级与触发

1. 项目官方记忆 `specialties/` > 旧项目只读 `.ai/specialties/` > `languages/` > `frameworks/` > 角色定义 > `shared/`。
2. 主持人/lead 根据项目 `STACKS.md`、文件语言、依赖清单自动选择相关专项；**不要把所有专项都塞给每个角色**。
3. 角色文件里的 `reviewer-specialties`/`team-specialties` 字段声明可叠加类别；未命中就显式记录「专项未覆盖」，
   不得假装按专项检查过。
4. 专项文件只写该范围内成立的失效形态、确定性检查命令、常见误报和审查清单；通用证据/反幻觉/隔离纪律仍引用 `shared/`。

## 写作判据

- 每条专项检查尽量对应**可运行确定性检查**（命令/工具/规则/测试）或明确反例；纯经验标注 `[经验]`。
- 不复制 `shared/` 条款，不复制 `stacks/<stack>/STACK.md` 全文，只引用路径。
- 项目专项负责命令、边界、owner、门禁与例外；语言/框架专项保持可跨项目复用。
