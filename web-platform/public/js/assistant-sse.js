/* Parse only user-visible assistant text from the Research Assistant SSE stream.
 *
 * The server relays OpenAI-compatible chunks unchanged. Metadata, tool events,
 * usage, finish reasons, malformed frames and [DONE] are protocol data, not
 * conversation text. Never fall back to rendering a raw JSON frame.
 */

function safeErrorMessage(value) {
  if (typeof value !== "string") return "The model provider returned an error.";
  const cleaned = value.replace(/[\\u0000-\\u001f\\u007f]/g, " ").trim().slice(0, 300);
  return cleaned || "The model provider returned an error.";
}

/**
 * @param {string} payload The joined SSE data field(s), excluding "data:".
 * @param {string} eventName The SSE event name ("message", "meta", "tool", "error").
 * @returns {{type:"ignore"|"done"|"text"|"error", text?:string, message?:string}}
 */
export function parseAssistantSsePayload(payload, eventName = "message") {
  const raw = typeof payload === "string" ? payload.trim() : "";
  if (!raw) return { type: "ignore" };
  if (raw === "[DONE]") return { type: "done" };

  // These are structured control-plane events; they must never enter chat.
  if (eventName === "meta" || eventName === "tool") return { type: "ignore" };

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
