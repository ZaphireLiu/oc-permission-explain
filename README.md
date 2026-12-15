# opencode-permission-explainer

在 OpenCode 弹出权限确认（`effect === "ask"`）时，让模型生成一行说明并追加到权限提示的 `message` 中；不改变 `allow` / `deny` 决策。

## 配置

在 `~/.config/opencode/opencode.jsonc` 的 `plugins` 中加入：

```jsonc
{
  "package": "file:///home/liuhan/Workshop/oc-permission-explain",
  "options": {
    "model": "opencode-go/subq-savant-1.4-free",
    "modelSel": "session",
    "timeoutMs": 10000,
    "maxChars": 80,
    "contextChars": 4000,
    "includeReasoning": true,
    "debug": true,
    "debugLog": "~/.local/state/opencode/permission-explainer.log"
  }
}
```

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `model` | 无 | 独立轻量模型，格式 `provider/model`，也支持 `provider/model#variant` |
| `modelSel` | `"session"` | `"session"` 使用当前对话模型；`"fast"` 使用 `model` |
| `timeoutMs` | `10000` | 单次生成超时；失败回退到静态说明 |
| `maxChars` | `80` | 生成的说明最大字符数 |
| `contextChars` | `4000` | 传给轻量模型的最近会话上下文长度 |
| `includeReasoning` | `true` | 采集 `session.reasoning.*` 并附上当前调用对应的推理片段 |
| `debug` | `false` | 输出 DEBUG 日志（JSONL，仅元数据，不含 prompt/返回正文） |
| `debugLog` | `~/.local/state/opencode/permission-explainer.log` | DEBUG 日志路径 |

`modelSel: "fast"` 时若 `model` 未配置，会回退到对话模型；轻量模型调用失败或超时，会尝试回退到对话模型（时间不够则直接静态说明）。

## 动态选择（会话级）

- `/permission-model session`：当前会话使用对话模型
- `/permission-model fast`：当前会话使用 `model` 指定的轻量模型
- `/permission-model default`：清除当前会话覆盖，恢复配置默认

覆盖只保存在插件进程内存中，重启后恢复配置默认。命令成功执行时静默更新，可在 DEBUG 日志中查看 `command.permission-model` 记录。

## DEBUG 日志

每条 `permission.evaluate` 记录包括：

- `sessionID`、`action`、`resources`、`sourceMessageID`、`toolCallID`
- `configuredSelection`、`sessionOverride`、`requestedSelection`、`effectiveSelection`
- `model`、`source`（`session` / `fast` / `static`）、`elapsedMs`、`timedOut`
- `tokens`：`input`、`output`、`reasoning`、`cacheRead`、`cacheWrite`、`promptTokens`、`totalTokens`、`cacheHitPct`
- `error`、`fallback`

使用对话模型时通过 `ctx.session.generate` 生成（不写入会话历史），返回的 `tokens.cache` 可用于观察 prompt cache 命中率；轻量模型通过 `ctx.experimental.generate.text` 生成，不返回 token 用量，日志中 `tokens` 为 `null`。

## 行为说明

- 仅在 `permission.evaluate` 且 `event.effect === "ask"` 时工作；`allow` / `deny` 不处理。
- 生成说明追加到已有 `event.message`，不覆盖其它插件留下的说明。
- 自带 TUI 部分（`tui.ts`）：监听 `permission.asked`，仅当当前 TUI 正在查看该会话（同一 root 会话）时，把 `message` 中的 `说明：...` 以 TUI toast 显示 5 分钟（当前 TUI 权限弹窗本体不渲染 `request.message`）。
- 会话内容与推理片段视为不可信输入，发送前做长度限制与基础密钥脱敏；模型输出限制为单行纯文本。

## 已知限制

- 若多个 TUI 同时查看同一会话，它们仍会各自显示一条本地 toast；原生 toast 没有跨实例关闭 API，在一个 TUI 中关闭不会同步移除其它实例中的 toast。
