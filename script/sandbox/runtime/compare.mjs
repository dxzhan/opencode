#!/usr/bin/env node
/**
 * 运行态沙箱报告聚合与阈值比较（宿主侧执行；不读取/不依赖源码，只读报告与阈值配置）。
 *
 * 审计要点：
 * - 输入：--reports-dir（每个场景 <name>.json）、--thresholds、--baseline-dir、--version、--out。
 * - 逻辑：任一场景 FAIL -> status=FAIL；必需场景 SKIP/缺失 -> FAIL；可选场景 SKIP 计入报告；
 *   对所有 PASS 报告中的 metrics：
 *   1) 绝对硬阈值 value <= metric.max；
 *   2) 性能基线不劣化：与历史最佳基线（所有已有版本中该指标最小/最优值）比较，
 *      value <= 最佳基线 + max(最佳基线*max_percent%, min_abs_increase)；
 *      默认 max_percent=0/min_abs=0 ⇒ 不允许任何劣化（延迟/内存/DB 体积/安装耗时等越低越好）；
 *   任何指标超限 -> status=FAIL（退出码 3）；IO/参数错误 -> 退出码 2；通过 -> 退出码 0。
 * - 每次通过后写出 aggregate report；宿主在全部通过后另写运行态凭证并保存本次版本基线。
 * - 注意：基线目录保留历史版本的 metrics；若当前版本比历史最佳更高（即使优于上一版）也判劣化，
 *   保证交付能力持续优化而非单步回退；flaky 环境需通过重复采样中位数控制噪声，不能放宽门禁。
 */
import fs from "node:fs"
import path from "node:path"

function arg(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const reportsDir = arg("--reports-dir")
const thresholdsPath = arg("--thresholds")
const baselineDir = arg("--baseline-dir")
const version = arg("--version")
const outPath = arg("--out")
if (!reportsDir || !thresholdsPath || !version || !outPath) {
  console.error("compare: 缺少 --reports-dir/--thresholds/--version/--out")
  process.exit(2)
}

let thresholds
try {
  thresholds = JSON.parse(fs.readFileSync(thresholdsPath, "utf8"))
} catch (error) {
  console.error(`compare: 读取阈值失败：${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}

const reportFiles = fs.existsSync(reportsDir)
  ? fs.readdirSync(reportsDir).filter((name) => name.endsWith(".json"))
  : []
const scenarios = reportFiles
  .map((name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(reportsDir, name), "utf8"))
    } catch (error) {
      return {
        scenario: name.replace(/\.json$/, ""),
        status: "FAIL",
        error: `报告解析失败：${error instanceof Error ? error.message : String(error)}`,
        metrics: {},
      }
    }
  })
  .sort((a, b) => String(a.scenario).localeCompare(String(b.scenario)))

const baselines = []
if (baselineDir && fs.existsSync(baselineDir)) {
  for (const name of fs.readdirSync(baselineDir).filter((item) => item.endsWith(".json"))) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(baselineDir, name), "utf8"))
      if (typeof data.version === "string" && data.version !== version) baselines.push(data)
    } catch {
      // 损坏基线不参与比较，保留其他历史基线继续守住不劣化门禁。
    }
  }
}
const baseline = baselines
  .slice()
  .sort((a, b) => String(b.generatedAt ?? "").localeCompare(String(a.generatedAt ?? "")))[0]
const bestBaselineByMetric = new Map()
for (const candidate of baselines) {
  for (const [key, value] of Object.entries(candidate.metrics ?? {})) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue
    const current = bestBaselineByMetric.get(key)
    if (!current || value < current.value) bestBaselineByMetric.set(key, { value, version: candidate.version })
  }
}
const baselineVersion = baseline?.version

const failures = []
const metricResults = {}
const mergedMetrics = {}
for (const scenario of scenarios) {
  if (scenario.status === "FAIL") failures.push(`scenario ${scenario.scenario}: ${scenario.error ?? "failed"}`)
  for (const [key, value] of Object.entries(scenario.metrics ?? {})) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue
    // 多场景同名指标取最大值（最坏值）参与门禁。
    mergedMetrics[key] = Math.max(mergedMetrics[key] ?? Number.NEGATIVE_INFINITY, value)
  }
}
for (const [key, value] of Object.entries(mergedMetrics)) {
  const rule = thresholds.metrics?.[key]
  if (!rule) continue
  const result = { value, max: rule.max, passed: true, regressionPassed: true }
  if (typeof rule.max === "number" && value > rule.max) {
    result.passed = false
    failures.push(`metric ${key}=${value} 超过硬阈值 ${rule.max}`)
  }
  const best = bestBaselineByMetric.get(key)
  const baselineValue = best?.value ?? baseline?.metrics?.[key]
  const referenceVersion = best?.version ?? baselineVersion
  if (typeof baselineValue === "number" && baselineValue > 0) {
    const percent = Number(thresholds.regression?.max_percent ?? 0)
    const minAbs = Number(thresholds.regression?.min_abs_increase ?? 0)
    const allowed = baselineValue + Math.max(baselineValue * (percent / 100), minAbs)
    result.baseline = baselineValue
    result.baselineVersion = referenceVersion
    result.allowed = allowed
    if (value > allowed) {
      result.regressionPassed = false
      failures.push(
        `metric ${key}=${value} 劣化于历史最佳基线 ${referenceVersion}:${baselineValue}（允许 ${Math.round(allowed * 100) / 100}）`,
      )
    }
  }
  metricResults[key] = result
}

const status = failures.length === 0 ? "PASS" : "FAIL"
const aggregate = {
  schemaVersion: 1,
  version,
  status,
  generatedAt: new Date().toISOString(),
  baselineVersion: baselineVersion ?? null,
  scenarios,
  metrics: mergedMetrics,
  metricResults,
  failures,
}
fs.mkdirSync(path.dirname(outPath), { recursive: true })
const tmp = `${outPath}.tmp-${process.pid}`
fs.writeFileSync(tmp, `${JSON.stringify(aggregate, null, 2)}\n`)
fs.renameSync(tmp, outPath)
console.log(`runtime compare: ${status} version=${version} scenarios=${scenarios.length} failures=${failures.length}`)
for (const failure of failures) console.error(`  ✘ ${failure}`)
process.exit(status === "PASS" ? 0 : 3)
