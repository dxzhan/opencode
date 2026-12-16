#!/usr/bin/env node
/**
 * 沙箱挂载副本与宿主目录之间的三向同步（仅用于沙箱复制出来的 ~/.ai）。
 *
 * 语义：
 *   - base.json   = 建立沙箱快照时宿主内容的清单（sha256 / 链接目标 / 权限位）
 *   - snapshot    = 沙箱里挂载并修改的副本
 *   - host        = 本机真实目录
 *   - diff        = snapshot 相对 base 的改动（A/M/D）
 *   - push        = 只把 diff 中的路径应用到 host（先备份被覆盖的 host 文件），
 *                   不碰 host 上其它文件；若 host 同一路径也变了（与 base 不同）= 冲突，拒绝。
 *   - 跳过 `state/` 与 `.git/`：前者是宿主运行时状态，后者不是能力内容。
 *
 * 用法：
 *   node ai-sync.mjs manifest <root> <out.json>
 *   node ai-sync.mjs status|diff|push --base <json> --snapshot <dir> --host <dir> [--backup <dir> --yes]
 */
import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

const SKIP_TOP = new Set(["state", ".git"])

function parseArgs(argv) {
  const [cmd, ...rest] = argv
  const opts = { _: [] }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === "--yes") opts.yes = true
    else if (a === "--force") opts.force = true
    else if (a.startsWith("--")) {
      opts[a.slice(2)] = rest[++i]
    } else opts._.push(a)
  }
  return { cmd, opts }
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex")
}

/** 生成 { 相对路径: {t:'f', h:sha256, m:mode} | {t:'l', h:sha256(target), target} } */
export function manifest(root) {
  const out = {}
  if (!existsSync(root)) return out
  const walk = (dir, rel) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    } catch {
      return
    }
    for (const e of entries) {
      const r = rel === "" ? e.name : `${rel}/${e.name}`
      if (rel === "" && SKIP_TOP.has(e.name)) continue
      const p = join(dir, e.name)
      let st
      try {
        st = lstatSync(p)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) {
        const target = readlinkSync(p)
        out[r] = { t: "l", target, h: createHash("sha256").update(target).digest("hex") }
      } else if (st.isDirectory()) {
        walk(p, r)
      } else if (st.isFile()) {
        out[r] = { t: "f", h: sha256File(p), m: st.mode & 0o777 }
      }
    }
  }
  walk(root, "")
  return out
}

function diff(base, snap) {
  const keys = new Set([...Object.keys(base), ...Object.keys(snap)])
  const out = []
  for (const k of [...keys].sort()) {
    const b = base[k]
    const s = snap[k]
    if (!b && s) out.push({ kind: "A", path: k })
    else if (b && !s) out.push({ kind: "D", path: k })
    else if (JSON.stringify(b) !== JSON.stringify(s)) out.push({ kind: "M", path: k })
  }
  return out
}

function entryOf(root, rel) {
  const p = join(root, rel)
  if (!existsSync(p)) return undefined
  const st = lstatSync(p)
  if (st.isSymbolicLink()) {
    const target = readlinkSync(p)
    return { t: "l", target, h: createHash("sha256").update(target).digest("hex") }
  }
  if (st.isFile()) return { t: "f", h: sha256File(p), m: st.mode & 0o777 }
  return undefined
}

function conflicts(base, host, changes) {
  const out = []
  for (const c of changes) {
    const hostEntry = entryOf(host, c.path)
    const baseEntry = base[c.path]
    if (JSON.stringify(hostEntry ?? null) !== JSON.stringify(baseEntry ?? null)) {
      out.push(`${c.path}（沙箱 ${c.kind}，宿主自快照后已变化）`)
    }
  }
  return out
}

function backupOne(hostRoot, backupRoot, rel) {
  const src = join(hostRoot, rel)
  if (!existsSync(src)) return
  const dst = join(backupRoot, rel)
  mkdirSync(dirname(dst), { recursive: true })
  const st = lstatSync(src)
  if (st.isSymbolicLink()) symlinkSync(readlinkSync(src), dst)
  else copyFileSync(src, dst)
}

function applyOne(hostRoot, snapshotRoot, change) {
  const dst = join(hostRoot, change.path)
  mkdirSync(dirname(dst), { recursive: true })
  if (change.kind === "D") {
    rmSync(dst, { force: true })
    return
  }
  const src = join(snapshotRoot, change.path)
  const st = lstatSync(src)
  if (st.isSymbolicLink()) {
    rmSync(dst, { force: true })
    symlinkSync(readlinkSync(src), dst)
    return
  }
  const tmp = `${dst}.ai-sync-tmp`
  copyFileSync(src, tmp)
  chmodSync(tmp, st.mode & 0o777)
  renameSync(tmp, dst)
}

const { cmd, opts } = parseArgs(process.argv.slice(2))
const die = (m) => {
  console.error(`ai-sync: ${m}`)
  process.exit(2)
}

if (cmd === "manifest") {
  const [root, outFile] = opts._
  if (!root || !outFile) die("用法：manifest <root> <out.json>")
  const m = manifest(resolve(root))
  mkdirSync(dirname(resolve(outFile)), { recursive: true })
  writeFileSync(outFile, `${JSON.stringify(m, null, 1)}\n`)
  console.log(`manifest ${Object.keys(m).length} files → ${outFile}`)
  process.exit(0)
}

if (!["status", "diff", "push"].includes(cmd ?? "")) die("用法：status|diff|push --base --snapshot --host")

const basePath = opts.base
const snapDir = opts.snapshot
const hostDir = opts.host
if (!basePath || !snapDir || !hostDir) die("缺 --base/--snapshot/--host")
const base = existsSync(basePath) ? JSON.parse(readFileSync(basePath, "utf8")) : {}
const snap = manifest(snapDir)
const changes = diff(base, snap)
const pending = changes.length

if (cmd === "status") {
  if (pending === 0) {
    console.log("clean（沙箱 ~/.ai 相对快照基线无改动）")
    process.exit(0)
  }
  const counts = { A: 0, M: 0, D: 0 }
  for (const c of changes) counts[c.kind]++
  console.log(`pending=${pending}（A=${counts.A} M=${counts.M} D=${counts.D}）`)
  for (const c of changes.slice(0, 30)) console.log(`  ${c.kind} ${c.path}`)
  if (pending > 30) console.log(`  … 还有 ${pending - 30} 条（跑 ai diff 查看）`)
  process.exit(1)
}

if (cmd === "diff") {
  if (pending === 0) {
    console.log("（无改动）")
    process.exit(0)
  }
  for (const c of changes) console.log(`${c.kind} ${c.path}`)
  process.exit(0)
}

// push
const bad = conflicts(base, hostDir, changes)
if (bad.length > 0 && !opts.force) {
  console.error("ai-sync: 冲突（宿主同一路径在快照后也变了；先人工合并或备份后 --force）：")
  for (const b of bad) console.error(`  - ${b}`)
  process.exit(2)
}
const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)
const backupDir = opts.backup ? `${opts.backup}-${stamp}` : undefined
console.log(`push ${pending} 条到 ${hostDir}${backupDir ? `（备份 → ${backupDir}）` : ""}`)
for (const c of changes) console.log(`  ${c.kind} ${c.path}`)
if (!opts.yes) {
  console.log("未执行（需要 --yes）")
  process.exit(0)
}
for (const c of changes) {
  if (backupDir) backupOne(hostDir, backupDir, c.path)
  applyOne(hostDir, snapDir, c)
}
writeFileSync(basePath, `${JSON.stringify(snap, null, 1)}\n`)
console.log(`done：已应用 ${pending} 条，基线已更新`)
