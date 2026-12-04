/* Parse only user-visible assistant text and safe activity metadata from SSE.
 *
 * Upstream OpenAI-compatible chunks are relayed verbatim. Tool and provider
 * events are structured control-plane data: expose only bounded, allowlisted
 * fields so researchers can see what the Worker actually did without ever
 * rendering raw JSON, credentials, or arbitrary provider payloads.
 */

function safeText(value, max = 240) {
  if (typeof value !== "string") return "";
  return value.replace(/[\\u0000-\\u001f\\u007f]/g, " ").trim().slice(0, max);
}

function safeErrorMessage(value) {
  return safeText(value, 300) || "The model provider returned an error.";
}

/**
 * @param {string} payload The joined SSE data field(s), excluding "data:".
 * @param {string} eventName The SSE event name ("message", "meta", "tool", "error").
 * @returns {{type:"ignore"|"done"|"text"|"error"|"meta"|"tool", text?:string, message?:string, meta?:object, tool?:object}}
 */
export function parseAssistantSsePayload(payload, eventName = "message") {
  const raw = typeof payload === "string" ? payload.trim() : "";
  if (!raw) return { type: "ignore" };
  if (raw === "[DONE]") return { type: "done" };

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    // The endpoint contract is JSON SSE. Malformed/raw payloads are not text.
    if (eventName === "error") return { type: "error", message: "The model provider returned an error." };
    return { type: "ignore" };
  }

  if (eventName === "error") {
    return {
      type: "error",
      message: safeErrorMessage(data?.error ?? data?.message)
    };
  }

  if (eventName === "meta") {
    return {
      type: "meta",
      meta: {
        provider: safeText(data?.provider, 40),
        model: safeText(data?.model, 120),
        evidence_status: data?.evidence_status === "unverified" ? "unverified" : "",
        generated: data?.generated === true
      }
    };
  }

  if (eventName === "tool") {
    const toolId = safeText(data?.tool_id, 120);
    if (!/^[a-z0-9][a-z0-9_.-]{0,119}$/i.test(toolId)) return { type: "ignore" };
    const status = data?.status === "ok" ? "ok" : data?.status === "error" ? "error" : "";
    if (!status) return { type: "ignore" };
    return {
      type: "tool",
      tool: {
        tool_id: toolId,
        status,
        execution_location: data?.execution_location === "worker" ? "worker" : "unreported",
        summary: safeText(data?.result_card?.summary, 240),
        error: status === "error" ? safeErrorMessage(data?.error?.message) : ""
      }
    };
  }

  // OpenAI-compatible streaming response: this is the actual provider format.
  const content = data?.choices?.[0]?.delta?.content;
  if (typeof content === "string" && content.length > 0) {
    return { type: "text", text: content };
  }

  // Backward compatibility for the older app-specific stream envelope.
  if (typeof data?.delta === "string" && data.delta.length > 0) {
    return { type: "text", text: data.delta };
  }
  if (typeof data?.reply === "string" && data.reply.length > 0) {
    return { type: "text", text: data.reply };
  }

  // Role-only, empty-delta, finish_reason and usage-only chunks are protocol.
  return { type: "ignore" };
}
