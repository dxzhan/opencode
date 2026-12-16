import { Option, Schema } from "effect"

declare const OPENCODE_VERSION: string
declare const OPENCODE_UPSTREAM_VERSION: string
declare const OPENCODE_SOURCE_PATH: string
declare const OPENCODE_CHANNEL: string
declare const OPENCODE_ARTIFACT: string
declare const OPENCODE_RELEASE_HIGHLIGHTS: string

const version = typeof OPENCODE_VERSION === "string" ? OPENCODE_VERSION : "local"
// 本地构建（0.0.0-local-*）记录合并的官方基线版本；更新通知拿它和官方最新版比较，
// 这样合并完官方源码重新打包后不会反复提示同一版本。
const upstreamVersion = typeof OPENCODE_UPSTREAM_VERSION === "string" ? OPENCODE_UPSTREAM_VERSION : version
// 本地构建时记录源码仓库所在目录（宿主路径）；官方更新自动合并/构建/暂存从这里运行。
const sourcePath = typeof OPENCODE_SOURCE_PATH === "string" ? OPENCODE_SOURCE_PATH : ""
const channel = typeof OPENCODE_CHANNEL === "string" ? OPENCODE_CHANNEL : "local"
const artifact = typeof OPENCODE_ARTIFACT === "string" ? OPENCODE_ARTIFACT : "cli"
// Stable release builds embed the release notes' Highlights; every other build has none.
const highlights =
  typeof OPENCODE_RELEASE_HIGHLIGHTS === "string"
    ? Option.getOrElse(
        Schema.decodeUnknownOption(
          Schema.fromJsonString(Schema.Array(Schema.Struct({ title: Schema.String, body: Schema.String }))),
        )(OPENCODE_RELEASE_HIGHLIGHTS),
        () => [],
      )
    : []

export {
  version as OPENCODE_VERSION,
  upstreamVersion as OPENCODE_UPSTREAM_VERSION,
  sourcePath as OPENCODE_SOURCE_PATH,
  channel as OPENCODE_CHANNEL,
  artifact as OPENCODE_ARTIFACT,
  highlights as OPENCODE_HIGHLIGHTS,
}
export const OPENCODE_LOCAL = channel === "local"
