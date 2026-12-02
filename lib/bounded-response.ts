export const MAX_HEALTH_RESPONSE_BYTES = 16 * 1024; // 16 KiB

export type BoundedResponseResult = {
  text: string;
  truncated: boolean;
  bytesRead: number;
};

/**
 * Streams a Fetch Response body up to maxBytes and cancels the underlying
 * stream immediately once the cap is reached, preventing OOM on huge or
 * unbounded responses.
 */
export async function readBoundedResponseText(
  response: Pick<Response, "body">,
  maxBytes = MAX_HEALTH_RESPONSE_BYTES
): Promise<BoundedResponseResult> {
  if (!response.body || maxBytes <= 0) {
    return { text: "", truncated: false, bytesRead: 0 };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remaining = maxBytes - bytesRead;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          bytesRead += remaining;
        }
        truncated = true;
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors on already-closing streams
        }
        break;
      }

      chunks.push(value);
      bytesRead += value.byteLength;

      if (bytesRead >= maxBytes) {
        // Peek one more read? No: cancel immediately once cap is hit to avoid
        // pulling more data into memory.
        truncated = true;
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors
        }
        break;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release errors
    }
  }

  const combined = new Uint8Array(bytesRead);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  return {
    text: decoder.decode(combined),
    truncated,
    bytesRead,
  };
}
