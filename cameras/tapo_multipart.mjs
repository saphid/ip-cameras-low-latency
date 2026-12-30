const BOUNDARY = Buffer.from('----device-stream-boundary--');
const MAX_INCOMING_BUF_BYTES = 8 * 1024 * 1024;
const EMPTY = Buffer.alloc(0);

const MAX_RESPONSE_HEADER_BYTES = 64 * 1024;

// Count through CRLFCRLF, leaving coalesced media in the original socket chunk.
export function createTapoResponseHeaderReader() {
  let pending;
  let used = 0;
  return (chunk) => {
    const prefix = chunk.subarray(0, MAX_RESPONSE_HEADER_BYTES - used);
    if (pending) prefix.copy(pending, used);
    const data = pending ? pending.subarray(0, used + prefix.length) : prefix;
    const end = data.indexOf('\r\n\r\n', Math.max(0, used - 3));
    if (end !== -1) {
      pending = null;
      return { header: data.toString('latin1', 0, end), bodyOffset: end + 4 - used };
    }
    if (data.length === MAX_RESPONSE_HEADER_BYTES) return { tooLarge: true };
    if (!pending) {
      pending = Buffer.allocUnsafe(MAX_RESPONSE_HEADER_BYTES);
      prefix.copy(pending);
    }
    used = data.length;
    return null;
  };
}

export function createTapoMultipartReader(onVideo, onOverflow) {
  let buf = EMPTY;
  let used = 0;
  let partEnd = 0;

  return (chunk) => {
    if (used === 0) {
      buf = chunk;
    } else {
      if (used + chunk.length > buf.length) {
        const capacity = Math.min(used * 2, MAX_INCOMING_BUF_BYTES);
        const next = Buffer.allocUnsafe(Math.max(used + chunk.length, capacity));
        buf.copy(next, 0, 0, used);
        buf = next;
      }
      chunk.copy(buf, used);
    }
    used += chunk.length;

    while (used > 0 && used >= partEnd) {
      const data = buf.subarray(0, used);
      const boundary = data.indexOf(BOUNDARY);
      if (boundary === -1) {
        used = Math.min(used, BOUNDARY.length);
        buf = Buffer.from(data.subarray(-used));
        break;
      }

      let start = boundary + BOUNDARY.length;
      if (start + 2 > used) break;
      if (data[start] === 0x0d && data[start + 1] === 0x0a) start += 2;
      else if (data[start] === 0x0a) start++;

      const end = data.indexOf('\r\n\r\n', start);
      if (end === -1) break;
      const header = data.subarray(start, end).toString('latin1');
      const length = parseInt(header.match(/Content-Length:\s*(\d+)/i)?.[1] || '0', 10);
      const payloadStart = end + 4;
      partEnd = payloadStart + length;
      if (used < partEnd) break;

      const type = header.match(/Content-Type:\s*([^\r\n;]+)/i)?.[1]?.trim().toLowerCase();
      if (type === 'video/mp2t' && length > 0) {
        const encrypted = header.match(/X-If-Encrypt:\s*(\d+)/i)?.[1] === '1';
        onVideo(data.subarray(payloadStart, partEnd), encrypted);
      }
      used -= partEnd;
      buf = used ? buf.subarray(partEnd) : EMPTY;
      partEnd = 0;
    }

    if (used > MAX_INCOMING_BUF_BYTES) {
      buf = Buffer.from(buf.subarray(used - 1024 * 1024, used));
      used = buf.length;
      partEnd = 0;
      onOverflow();
    }
  };
}
