import { appendFile, mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { Plugin } from "@opencode/plugin"
import {
  appendNote,
  buildPrompt,
  expandHome,
  fallbackLine,
  normalizeSelection,
  parseConfig,
  parseModelRef,
  redactSecrets,
  safeJson,
  sanitizeExplanation,
  summarizeUsage,
  truncate,
  truncateTail,
  withTimeout,
  type ExplainRequest,
  type ModelSelection,
  type ParsedModelRef,
  type PluginConfig,
} from "./logic.ts"

const REASONING_EVENTS = [
  "session.reasoning.started",
  "session.reasoning.delta",
  "session.reasoning.ended",
] as const

interface ReasoningBucket {
  ordinal: number
  text: string
}

interface ReasoningStore {
  map: Map<string, Map<number, ReasoningBucket>>
  touch(key: string): void
  start(sessionID: string, messageID: string, ordinal: number): void
  delta(sessionID: string, messageID: string, ordinal: number, delta: string): void
  end(sessionID: string, messageID: string, ordinal: number, text: string): void
  get(sessionID: string, messageID: string | undefined): string
}

function createReasoningStore(maxMessages = 200, maxCharsPerMessage = 12000): ReasoningStore {
  const map = new Map<string, Map<number, ReasoningBucket>>()
  const keyOf = (sessionID: string, messageID: string) => `${sessionID}\u0000${messageID}`

  function trim(tag: string): void {
    if (map.size <= maxMessages) return
    for (const key of map.keys()) {
      if (map.size <= maxMessages) break
      if (key !== tag) map.delete(key)
    }
  }

  function bucket(sessionID: string, messageID: string, ordinal: number): ReasoningBucket {
    const key = keyOf(sessionID, messageID)
    let byOrdinal = map.get(key)
    if (!byOrdinal) {
      byOrdinal = new Map()
      map.set(key, byOrdinal)
    } else {
      map.delete(key)
      map.set(key, byOrdinal)
    }
    let entry = byOrdinal.get(ordinal)
    if (!entry) {
      entry = { ordinal, text: "" }
      byOrdinal.set(ordinal, entry)
    }
    trim(key)
    return entry
  }

  return {
    map,
    touch(key) {
      const value = map.get(key)
      if (!value) return
      map.delete(key)
      map.set(key, value)
      trim(key)
    },
    start(sessionID, messageID, ordinal) {
      bucket(sessionID, messageID, ordinal).text = ""
    },
    delta(sessionID, messageID, ordinal, delta) {
      const entry = bucket(sessionID, messageID, ordinal)
      entry.text = truncateTail(entry.text + delta, maxCharsPerMessage)
    },
    end(sessionID, messageID, ordinal, text) {
      bucket(sessionID, messageID, ordinal).text = truncateTail(text, maxCharsPerMessage)
    },
    get(sessionID, messageID) {
      if (!messageID) return ""
      const byOrdinal = map.get(keyOf(sessionID, messageID))
      if (!byOrdinal) return ""
      return Array.from(byOrdinal.values())
        .sort((a, b) => a.ordinal - b.ordinal)
        .map((entry) => entry.text.trim())
        .filter(Boolean)
        .join("\n")
    },
  }
}

interface ContextPack {
  context: string
  reasoning: string
  toolName?: string
  toolInput?: string
  sessionModel?: string
}

function extractText(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function buildContextExcerpt(messages: readonly any[], maxChars: number): string {
  const lines: string[] = []
  for (const message of messages) {
    if (!message || typeof message !== "object") continue
    if (message.type === "user" && typeof message.text === "string") {
      const text = message.text.replace(/\s+/g, " ").trim()
      if (text) lines.push(`用户: ${truncate(redactSecrets(text), 800)}`)
      continue
    }
    if (message.type === "assistant" && Array.isArray(message.content)) {
      const texts: string[] = []
      for (const part of message.content) {
        if (part?.type === "text" && typeof part.text === "string") {
          const text = part.text.replace(/\s+/g, " ").trim()
          if (text) texts.push(text)
        }
      }
      if (texts.length > 0) {
        lines.push(`助手: ${truncate(redactSecrets(texts.join(" ")), 800)}`)
      }
    }
  }
  const joined = lines.slice(-8).join("\n")
  return truncateTail(joined, maxChars)
}

function findToolCall(
  messages: readonly any[],
  source: { messageID?: string; id?: string } | undefined,
): { name?: string; input?: string; reasoning?: string; model?: string } {
  if (!source?.messageID) return {}
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message || message.type !== "assistant" || message.id !== source.messageID) continue
    let name: string | undefined
    let input: string | undefined
    const reasoningParts: string[] = []
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type === "reasoning" && typeof part.text === "string") {
          reasoningParts.push(part.text)
        }
        if (part?.type === "tool" && part.id === source.id) {
          name = typeof part.name === "string" ? part.name : undefined
          const state = part.state ?? {}
          const raw = state.input ?? state.raw ?? state
          input = safeJson(raw, 1600)
        }
      }
    }
    const model =
      message.model && typeof message.model === "object"
        ? `${message.model.providerID ?? "?"}/${message.model.id ?? "?"}`
        : undefined
    return {
      name,
      input,
      reasoning: reasoningParts.join("\n").trim(),
      model,
    }
  }
  return {}
}

async function gatherContext(
  ctx: any,
  event: any,
  config: PluginConfig,
  reasoningStore: ReasoningStore,
): Promise<ContextPack> {
  const pack: ContextPack = { context: "", reasoning: "" }
  try {
    const messages: any[] = (await ctx.session.context({ sessionID: event.sessionID })) ?? []
    if (Array.isArray(messages)) {
      pack.context = buildContextExcerpt(messages, config.contextChars)
      const found = findToolCall(messages, event.source)
      pack.toolName = found.name
      pack.toolInput = found.input
      pack.sessionModel = found.model
      const live = reasoningStore.get(event.sessionID, event.source?.messageID)
      pack.reasoning = live || found.reasoning || ""
    }
  } catch {
    // Context is best-effort; the hook must still work with only the operation info.
    pack.reasoning = reasoningStore.get(event.sessionID, event.source?.messageID)
  }
  if (!config.includeReasoning) pack.reasoning = ""
  return pack
}

async function writeDebugLog(config: PluginConfig, record: Record<string, unknown>): Promise<void> {
  if (!config.debug) return
  try {
    const file = expandHome(config.debugLog)
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, "utf8")
  } catch {
    // Debug logging must never break the permission flow.
  }
}

interface ExplainAttempt {
  source: "session" | "fast" | "static"
  text: string
  usage?: unknown
  cost?: unknown
  model?: string
  error?: string
}

function modelString(ref: ParsedModelRef | null): string | undefined {
  if (!ref) return undefined
  return `${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ""}`
}

export default Plugin.define({
  id: "opencode.permission-explainer",
  async setup(ctx: any) {
    const config = parseConfig(ctx.options as Record<string, unknown> | undefined)
    const reasoningStore = createReasoningStore()
    const sessionOverrides = new Map<string, ModelSelection>()
    const registrations: Array<{ dispose?: () => Promise<void> | void }> = []

    const controller = new AbortController()
    const reasoningLoop = (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [...REASONING_EVENTS],
          signal: controller.signal,
        })) {
          const data = event?.data ?? {}
          const sessionID = extractText(data.sessionID)
          const messageID = extractText(data.assistantMessageID)
          const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0
          if (!sessionID || !messageID) continue
          if (event.type === "session.reasoning.started") {
            reasoningStore.start(sessionID, messageID, ordinal)
          } else if (event.type === "session.reasoning.delta") {
            reasoningStore.delta(sessionID, messageID, ordinal, extractText(data.delta))
          } else if (event.type === "session.reasoning.ended") {
            reasoningStore.end(sessionID, messageID, ordinal, extractText(data.text))
          }
        }
      } catch {
        // Aborted on unload, or the event stream ended; reasoning is optional.
      }
    })()

    async function explainWithSession(
      event: any,
      request: ExplainRequest,
      timeoutMs: number,
    ): Promise<ExplainAttempt> {
      const prompt = buildPrompt(request, true)
      const result = await withTimeout(
        ctx.session.generate({ sessionID: event.sessionID, prompt }),
        timeoutMs,
        "session model timeout",
      )
      const text = extractText(result?.text)
      if (!text.trim()) throw new Error("session model returned empty text")
      return {
        source: "session",
        text,
        usage: result?.tokens,
        cost: result?.cost,
        model: request.sessionModel,
      }
    }

    async function explainWithFast(
      event: any,
      request: ExplainRequest,
      modelRef: ParsedModelRef,
      timeoutMs: number,
    ): Promise<ExplainAttempt> {
      const prompt = buildPrompt(request, false)
      const generate = ctx.experimental?.generate ?? ctx.generate
      if (!generate?.text) throw new Error("generate.text unavailable")
      const result = await withTimeout(
        generate.text({
          model: modelRef,
          prompt,
        }),
        timeoutMs,
        "fast model timeout",
      )
      const text = extractText(result?.text)
      if (!text.trim()) throw new Error("fast model returned empty text")
      return {
        source: "fast",
        text,
        usage: result?.tokens ?? result?.usage,
        cost: result?.cost,
        model: modelString(modelRef),
      }
    }

    const hookReg = await ctx.permission.hook("evaluate", async (event: any) => {
      if (event.effect !== "ask") return
      const started = Date.now()
      const override = sessionOverrides.get(event.sessionID)
      const configuredSel: ModelSelection = override ?? config.modelSel
      const parsedModel = parseModelRef(config.model)
      const fastUsable = configuredSel === "fast" && parsedModel !== null

      let activeSel: ModelSelection = override ?? config.modelSel
      if (activeSel === "fast" && !parsedModel) activeSel = "session"

      let attempt: ExplainAttempt | undefined
      let error: string | undefined
      let promptChars = 0
      let timedOut = false

      try {
        const pack = await gatherContext(ctx, event, config, reasoningStore)
        const request: ExplainRequest = {
          action: typeof event.action === "string" ? event.action : "unknown",
          resources: Array.isArray(event.resources) ? event.resources.map(String) : [],
          metadata: event.metadata,
          agent: typeof event.agent === "string" ? event.agent : undefined,
          toolName: pack.toolName,
          toolInput: pack.toolInput,
          reasoning: pack.reasoning,
          context: pack.context,
          sessionModel: pack.sessionModel,
          maxChars: config.maxChars,
        }

        if (activeSel === "fast" && parsedModel) {
          try {
            attempt = await explainWithFast(event, request, parsedModel, config.timeoutMs)
          } catch (fastError) {
            error = fastError instanceof Error ? fastError.message : String(fastError)
            if (error.includes("timeout")) timedOut = true
            const elapsed = Date.now() - started
            const remaining = config.timeoutMs - elapsed
            if (!timedOut && remaining >= 500) {
              attempt = await explainWithSession(event, request, remaining)
            } else {
              throw fastError
            }
          }
        } else {
          attempt = await explainWithSession(event, request, config.timeoutMs)
        }

        promptChars = buildPrompt(
          request,
          attempt.source === "session",
        ).length
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
        if (error.includes("timeout")) timedOut = true
      }

      const action = typeof event.action === "string" ? event.action : "unknown"
      const resources: string[] = Array.isArray(event.resources) ? event.resources.map(String) : []

      let source: "session" | "fast" | "static" = "static"
      let responseChars = 0
      if (attempt) {
        const clean = sanitizeExplanation(attempt.text, config.maxChars)
        if (clean) {
          event.message = appendNote(event.message, clean, config.maxChars)
          source = attempt.source
          responseChars = clean.length
        }
      }
      if (source === "static") {
        const line = fallbackLine(action, resources)
        event.message = appendNote(event.message, line, config.maxChars)
        responseChars = line.length
      }

      const usage = summarizeUsage(attempt?.usage)
      await writeDebugLog(config, {
        event: "permission.evaluate",
        sessionID: event.sessionID,
        action,
        resources,
        sourceMessageID: event.source?.messageID,
        toolCallID: event.source?.id,
        configuredSelection: config.modelSel,
        sessionOverride: override ?? null,
        requestedSelection: configuredSel,
        effectiveSelection: activeSel,
        fastModelConfigured: Boolean(fastUsable),
        model: attempt?.model ?? (source === "session" ? undefined : modelString(parsedModel)),
        source,
        elapsedMs: Date.now() - started,
        timeoutMs: config.timeoutMs,
        timedOut,
        promptChars,
        responseChars,
        tokens: usage,
        cost: attempt?.cost ?? null,
        error: error ?? null,
        fallback: source === "static" ? "static" : error ? "recovered" : null,
        reasoningChars: reasoningStore.get(event.sessionID, event.source?.messageID).length,
        debug: config.debug,
      })
    })
    if (hookReg) registrations.push(hookReg)

    const commandReg = await ctx.command.transform((editor: any) => {
      editor.add({
        name: "permission-model",
        description: "选择权限说明生成模型（当前会话）：session | fast | default",
        execute: async ({ sessionID, prompt }: any) => {
          const arg = extractText(prompt?.text).trim().split(/\s+/)[0]?.toLowerCase() ?? ""
          if (arg === "session" || arg === "fast") {
            sessionOverrides.set(sessionID, arg)
          } else if (arg === "default" || arg === "reset" || arg === "clear") {
            sessionOverrides.delete(sessionID)
          } else {
            throw new Error("用法：/permission-model session|fast|default")
          }
          await writeDebugLog(config, {
            event: "command.permission-model",
            sessionID,
            argument: arg,
            sessionOverride: sessionOverrides.get(sessionID) ?? null,
            configuredSelection: config.modelSel,
          })
        },
      })
    })
    if (commandReg) registrations.push(commandReg)

    return async () => {
      controller.abort()
      for (const registration of registrations.reverse()) {
        try {
          await registration.dispose?.()
        } catch {
          // ignore disposal failures
        }
      }
      await reasoningLoop.catch(() => {})
      reasoningStore.map.clear()
      sessionOverrides.clear()
    }
  },
})
