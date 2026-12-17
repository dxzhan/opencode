import { Plugin } from "@opencode/plugin/tui"
import type { AttentionSoundName } from "@opencode/plugin/tui/context"

function notify(
  context: Plugin.Context,
  sessionID: string | undefined,
  message: string,
  sound: AttentionSoundName,
  title?: string,
) {
  const session = sessionID ? context.data.session.get(sessionID) : undefined
  const isSubagent = session?.parentID !== undefined
  void context.attention.notify({
    title: title ?? session?.title,
    message,
    notification: isSubagent ? false : { when: "blurred" },
    sound: { name: sound, when: "always" },
  })
}

// Only direct children: a grandchild reports to its own parent, so waiting on it could mean no sound at all. Running
// shells don't count, or a session with a dev server running would never play one.
function hasRunningChild(context: Plugin.Context, sessionID: string) {
  return context.data.session
    .family(sessionID)
    .some(
      (child) =>
        child !== sessionID &&
        context.data.session.get(child)?.parentID === sessionID &&
        context.data.session.status(child) === "running",
    )
}

export default Plugin.define({
  id: "opencode.notifications",
  setup(context) {
    const errored = new Set<string>()
    const terminal = new Set<string>()
    const forms = new Set<string>()
    const permissions = new Set<string>()

    const started = (sessionID: string) => {
      errored.delete(sessionID)
      terminal.delete(sessionID)
    }
    const ended = (sessionID: string) => {
      if (terminal.has(sessionID)) return
      terminal.add(sessionID)
      if (errored.has(sessionID)) {
        errored.delete(sessionID)
        return
      }
      const session = context.data.session.get(sessionID)
      notify(context, sessionID, "Session done", session?.parentID ? "subagent_done" : "done")
    }

    const dispose = [
      context.data.on("form.created", (event) => {
        if (forms.has(event.data.form.id)) return
        forms.add(event.data.form.id)
        notify(context, event.data.form.sessionID, "Input needs response", "question", event.data.form.title)
      }),
      context.data.on("form.replied", (event) => forms.delete(event.data.id)),
      context.data.on("form.cancelled", (event) => forms.delete(event.data.id)),
      context.data.on("permission.asked", (event) => {
        if (permissions.has(event.data.id)) return
        permissions.add(event.data.id)
        notify(context, event.data.sessionID, "Permission needs input", "permission")
      }),
      context.data.on("permission.replied", (event) => permissions.delete(event.data.requestID)),
      context.data.on("session.execution.started", (event) => started(event.data.sessionID)),
      context.data.on("session.execution.succeeded", (event) => {
        // A running subagent's report wakes the session again, so it isn't done yet. Subagent sounds stay as they were.
        const session = context.data.session.get(event.data.sessionID)
        if (!session?.parentID && hasRunningChild(context, event.data.sessionID)) return
        ended(event.data.sessionID)
      }),
      context.data.on("session.execution.interrupted", (event) => ended(event.data.sessionID)),
      context.data.on("session.execution.failed", (event) => {
        const sessionID = event.data.sessionID
        if (terminal.has(sessionID)) return
        if (errored.has(sessionID)) {
          ended(sessionID)
          return
        }
        errored.add(sessionID)
        // 用量/套餐类错误由会话内联 UsageLimitNotice 展示，不再做全局 toast：否则其它项目/旧自动化会话
        // 在 free 模型上被 OpenCode Go 网关拒绝（provider.go-active）时会每 5 分钟弹一次无关提示，
        // 即使当前会话已经使用 OpenCode Go 模型也会被误扰。这里把 go-active 一并交给内联提示处理。
        if (
          !["provider.free-limit", "provider.go-limit", "provider.go-access", "provider.go-active"].includes(
            event.data.error.type,
          )
        ) {
          notify(context, sessionID, event.data.error.message, "error")
          context.ui.toast.show({
            sessionID,
            title: "Session failed",
            message: event.data.error.message,
            variant: "error",
          })
        }
        ended(sessionID)
      }),
    ]

    return () => dispose.reverse().forEach((cleanup) => cleanup())
  },
})
