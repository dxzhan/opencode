import { $ } from "bun"
import semver from "semver"
import path from "path"

const rootPkgPath = path.resolve(import.meta.dir, "../../../package.json")
const rootPkg = await Bun.file(rootPkgPath).json()
const expectedBunVersion = rootPkg.packageManager?.split("@")[1]

if (!expectedBunVersion) {
  throw new Error("packageManager field not found in root package.json")
}

// relax version requirement
const expectedBunVersionRange = `^${expectedBunVersion}`

if (!semver.satisfies(process.versions.bun, expectedBunVersionRange)) {
  throw new Error(`This script requires bun@${expectedBunVersionRange}, but you are using bun@${process.versions.bun}`)
}

const env = {
  OPENCODE_CHANNEL: process.env["OPENCODE_CHANNEL"],
  OPENCODE_VERSION: process.env["OPENCODE_VERSION"],
  OPENCODE_LOCAL_BUILD: process.env["OPENCODE_LOCAL_BUILD"],
}
// 本地交付构建与官方使用同一通道（latest），只把本地版本标记放进 semver build metadata。
const LOCAL_BUILD = env.OPENCODE_LOCAL_BUILD === "1"
const CHANNEL = await (async () => {
  if (env.OPENCODE_CHANNEL) return env.OPENCODE_CHANNEL
  if (LOCAL_BUILD) return "latest"
  if (env.OPENCODE_VERSION && !env.OPENCODE_VERSION.startsWith("0.0.0-")) return "latest"
  const branch = await $`git branch --show-current`.text().then((x) => x.trim())
  if (!branch) return "detached"
  const channel = branch.replace(/[^a-zA-Z0-9._-]/g, "-")
  if (/^[a-zA-Z0-9]/.test(channel)) return channel
  return `branch-${channel}`
})()
const IS_PREVIEW = CHANNEL !== "latest"

// The release workflow's plan job owns release versions; builds only read them.
const VERSION = (() => {
  if (env.OPENCODE_VERSION) return env.OPENCODE_VERSION
  if (LOCAL_BUILD) return `${rootPkg.version}+local.${localBuildNumber()}`
  if (!IS_PREVIEW) throw new Error("OPENCODE_VERSION is required for latest-channel builds")
  // Local builds use the official base version plus semver build metadata
  // (for example 2.5.1+local.20261216120641). Semver ignores build metadata for
  // precedence, so official 2.5.1 stays "same release" (no false update) while
  // official 2.5.2 is newer and triggers the merge/rebuild notification.
  if (CHANNEL === "local") return `${rootPkg.version}+local.${localBuildNumber()}`
  return `0.0.0-${CHANNEL}-${previewBuildNumber()}`
})()
const LOCAL = LOCAL_BUILD || CHANNEL === "local" || VERSION.includes("+local.")

function localBuildNumber() {
  return new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "")
}

function previewBuildNumber() {
  const runNumber = process.env["GITHUB_RUN_NUMBER"]
  if (!runNumber) return new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")
  const runAttempt = process.env["GITHUB_RUN_ATTEMPT"]
  if (runAttempt && runAttempt !== "1") return `${runNumber}.${runAttempt}`
  return runNumber
}

const bot = ["actions-user", "opencode", "opencode-agent[bot]"]
const teamPath = path.resolve(import.meta.dir, "../../../.github/TEAM_MEMBERS")
const team = [
  ...(await Bun.file(teamPath)
    .text()
    .then((x) => x.split(/\r?\n/).map((x) => x.trim()))
    .then((x) => x.filter((x) => x && !x.startsWith("#")))),
  ...bot,
]

export const Script = {
  get channel() {
    return CHANNEL
  },
  get version() {
    return VERSION
  },
  get preview() {
    return IS_PREVIEW
  },
  get local() {
    return LOCAL
  },
  get team() {
    return team
  },
}
console.log(`opencode script`, JSON.stringify(Script, null, 2))
