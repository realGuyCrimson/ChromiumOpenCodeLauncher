// Chromium native messaging framing: each message is a 32-bit length in
// native byte order (little-endian on every Windows target) followed by that
// many bytes of UTF-8 JSON.
// https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging

// Requests from the extension are tiny ({"type":"launch"}); anything large is
// either a bug or abuse, so refuse it instead of buffering it.
export const MAX_INCOMING_BYTES = 64 * 1024;
// Chromium rejects host->browser messages larger than 1 MB.
export const MAX_OUTGOING_BYTES = 1024 * 1024;

export class ProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function encodeMessage(value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  if (body.length > MAX_OUTGOING_BYTES) {
    throw new ProtocolError('MESSAGE_TOO_LARGE', `outgoing message is ${body.length} bytes`);
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

// Incremental decoder: feed it stdin chunks, get back complete frames.
// Each frame is { value } for parseable JSON or { error } for a frame whose
// body was not valid JSON (the stream stays in sync, so we can answer it).
// A frame whose declared length exceeds the limit is fatal: we cannot skip
// it safely without reading attacker-chosen amounts of data.
export class MessageDecoder {
  constructor({ maxBytes = MAX_INCOMING_BYTES } = {}) {
    this.maxBytes = maxBytes;
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const frames = [];
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length > this.maxBytes) {
        throw new ProtocolError('MESSAGE_TOO_LARGE', `incoming message declares ${length} bytes`);
      }
      if (this.buffer.length < 4 + length) break;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      try {
        frames.push({ value: JSON.parse(body.toString('utf8')) });
      } catch {
        frames.push({ error: 'invalid JSON' });
      }
    }
    return frames;
  }

  get pendingBytes() {
    return this.buffer.length;
  }
}
