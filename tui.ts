import { appendFile, mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { Plugin } from "@opencode/plugin/tui"

function expandHome(path: string): string {
  if (path === "~") return process.env.HOME ?? path
  if (path.startsWith("~/")) return `${process.env.HOME ?? "~"}${path.slice(1)}`
  return path
}

function sessionRoot(context: any, sessionID: string): string {
  try {
    return context.data.session.root(sessionID) ?? sessionID
  } catch {
    return sessionID
  }
}

function isViewingSession(context: any, sessionID: string, route: any): boolean {
  if (!sessionID) return false
  if (route?.type !== "session" || typeof route.sessionID !== "string") return false
  return sessionRoot(context, route.sessionID) === sessionRoot(context, sessionID)
}

function explanationFrom(message: unknown): string {
  if (typeof message !== "string") return ""
  const lines = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const note = lines.find((line) => /^说明\s*[:：]/.test(line)) ?? lines[lines.length - 1] ?? ""
  return note.replace(/^说明\s*[:：]\s*/, "").trim()
}

export default Plugin.define({
  id: "opencode.permission-explainer.tui",
  setup(context) {
    const options = (context.options ?? {}) as Record<string, unknown>
    const debug = options.debug === true
    const debugLog = expandHome(
      typeof options.debugLog === "string" && options.debugLog.trim()
        ? options.debugLog.trim()
        : "~/.local/state/opencode/permission-explainer.log",
    )
    const log = async (record: Record<string, unknown>) => {
      if (!debug) return
      try {
        await mkdir(dirname(debugLog), { recursive: true })
        await appendFile(
          debugLog,
          `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`,
          "utf8",
        )
      } catch {
        // debug logging must never break the TUI
      }
    }

    void log({ event: "tui.setup" })

    const stop = context.data.on("permission.asked", (event: any) => {
      const raw = event?.data?.message
      const text = explanationFrom(raw)
      const sessionID = typeof event?.data?.sessionID === "string" ? event.data.sessionID : ""
      const route = context.ui.router.current()
      const viewing = isViewingSession(context, sessionID, route)
      void log({
        event: "tui.permission.asked",
        sessionID,
        requestID: event?.data?.id,
        routeType: route?.type,
        routeSessionID: route?.type === "session" ? route.sessionID : undefined,
        viewing,
        hasMessage: typeof raw === "string" && raw.length > 0,
        text: text.slice(0, 120),
      })
      if (!text) return
      if (!viewing) return
      context.ui.toast.show({
        title: "权限说明",
        message: text,
        variant: "info",
        duration: 300000,
        sessionID,
      })
    })
    return () => stop()
  },
})
