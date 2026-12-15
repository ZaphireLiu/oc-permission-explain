import { appendFile, mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { Plugin } from "@opencode/plugin/tui"

function expandHome(path: string): string {
  if (path === "~") return process.env.HOME ?? path
  if (path.startsWith("~/")) return `${process.env.HOME ?? "~"}${path.slice(1)}`
  return path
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
      void log({
        event: "tui.permission.asked",
        sessionID: event?.data?.sessionID,
        requestID: event?.data?.id,
        hasMessage: typeof raw === "string" && raw.length > 0,
        text: text.slice(0, 120),
      })
      if (!text) return
      context.ui.toast.show({
        title: "权限说明",
        message: text,
        variant: "info",
        duration: 300000,
        sessionID: event?.data?.sessionID,
      })
    })
    return () => stop()
  },
})
