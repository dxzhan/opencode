# gates/CONTRACT.md — 门禁契约

> 每个 `~/.ai/gates/*.sh` MUST 同时满足四项。缺任何一项，该门禁视为**未完成**。
> 判据来源：某 Python 项目的 `scripts/check_*.py` 契约段（脚本名｜参数｜退出码｜成功输出串）。

## 四项契约

| # | 项 | 约定 | 为什么 |
|---|---|---|---|
| 1 | **脚本名** | `check-<对象>.sh`，kebab-case | 可被聚合器按名索引 |
| 2 | **参数** | **无参数**（配置走环境变量） | 有参数 = 可被配置绕过判据 |
| 3 | **退出码** | `0`=通过，`1`=有问题（含内部检查失败） | 唯一能被工具可靠读取的信号 |
| 4 | **成功输出串** | `<kebab-name>: OK` 作为**最后一行** | 见下 |

## 项目根解析（带项目侧扫描的门禁适用）

`check-refs` / `check-staleness` / `check-freshness` 除 `~/.ai` 外还扫项目侧。项目根 MUST 按下序解析，
**MUST NOT 把项目路径硬编码进门禁脚本**（`~/.ai/harness/layering.md` §五：L1 不得驻留项目内容）：

1. `$AI_PROJECT` 环境变量 —— 所指目录 MUST 含 `.ai/STACKS.md`，否则**立即 exit 1**
   （无效配置 MUST 显式失败，MUST NOT 静默回退）
2. 从 cwd 逐级上溯，取第一个含 `.ai/STACKS.md` 且 `.ai` ≠ `~/.ai`（harness 自身）的目录
3. 均未命中 → 项目侧**跳过**，且契约串之前 MUST 输出范围披露行（`项目侧：未检测到…`）
   —— 范围收窄 MUST 显式可见，MUST NOT 静默

判据来源：2026-10-01 前三脚本硬编码单项目路径。`check-adversarial` 重放时 cwd=`$AI`、
`setup.sh --repair` 用调用者 cwd，两种上下文按上序自动适配；无参数契约（第 2 项）不变。

## 契约串的能力边界（实测，勿高估）

**契约串只能抓「门禁完全没输出」**。以下三种失效**契约串抓不到**：

| 失效 | 为什么抓不到 |
|---|---|
| 门禁被 `\|\| true` 吞 | 脚本自己打印了成功串，退出 0 —— 它"真的"认为自己通过 |
| 门禁提前 `exit 0` | 同上 |
| 门禁判据本身写错（恒真） | 门禁如实报告"通过"，但它检查的东西是空的 |

**实测（2026-09-29）**：前两种注入后，聚合器均判 `PASS`。

**结论：契约串是「有没有跑」的信号，不是「判据对不对」的信号。**
判据强度 MUST 由**反向样本**证明（`core-rules §四`）——
即：注入一个该被拒的输入，看门禁是否真的返回非 0。

**聚合器的正确用法**：
- `SILENT` → 门禁没执行，查接线
- `PASS` → 门禁执行了**并自称通过**；是否可信取决于它是否有已验证的反向样本
- `FAIL` → 门禁执行了并发现问题

## 第 4 项为什么必要

**只有退出码时，无法区分「跑过了且通过」与「静默跳过了」。**

门禁被接线检查漏掉、被条件分支跳过、被 `|| true` 吞掉 —— 三种情况都可能给出 0。
而一个稳定输出串：
- 可被聚合器 `grep` 判定，不依赖解析 emoji
- 人可肉眼确认门禁真的跑了
- CI 日志可被外部工具校验

## 硬约束

- **成功串 MUST 是输出的最后一行** —— 失败时 MUST NOT 出现
- **失败时 MUST NOT 出现 `OK`** —— 聚合器用 `grep -c ": OK$"` 判定
- **成功串 MUST 与门禁名一致** —— `<kebab-name>: OK`
- 门禁内部可有多行 `✅` 提示，但最后一行 MUST 是契约串

## 聚合器如何用

```bash
for g in ~/.ai/gates/*.sh; do
  out=$(bash "$g" 2>&1); rc=$?
  name=$(basename "$g" .sh)
  if [ $rc -ne 0 ];        then echo "FAIL $name"
  elif [ "$(echo "$out" | grep -c ': OK$')" -ge 1 ]; then echo "PASS $name"
  else echo "SILENT $name (退出 0 但无契约串 → 门禁没真正执行)"; fi
done
```

`SILENT` 那一支就是第 4 项要抓的形态：**退出 0 但没有任何成功标识**。

## 反向样本（判据强度）

| 注入 | 期望 |
|---|---|
| 门禁在成功路径提前 `return 0` | 聚合器报 `SILENT` |
| 门禁失败但仍输出 `: OK` | 聚合器必须判 FAIL（退出码优先） |
| 门禁输出含颜色转义导致 `: OK$` 匹配不到 | 聚合器报 `SILENT`，进而暴露问题 |

## 门禁清单（2026-09-29）

`check-assets` `check-brief-drift` `check-budgets` `check-freshness` `check-hygiene`
`check-refs` `check-review-evolution` `check-roles` `check-staleness` `check-adversarial`
`check-commit-cadence` `check-followup-comments` `check-long-task-progress` `check-waste-prevention`
`check-project-stacks` `check-checklist-execution`

清单与条数**以 `gates/` 目录与 `adversarial-samples.jsonl` 实行为准**，本节不硬编码计数
（旧版写「共 10 个」已随门禁增删而失真，2026-10-30 订正）。

## 新增门禁时

1. 复制 `gates/_template.sh`（含四项契约骨架）
2. MUST 注入至少一个反向样本证明能拒（`core-rules §四`）
3. MUST 在 `gates/` 有独立接线证据（`gate-must-be-wired`）
4. MUST 跑 `~/.ai/scripts/verify-loop.sh` 确认聚合器报 PASS 而非 SILENT
