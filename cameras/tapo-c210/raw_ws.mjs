/**
 * Zero-Dependency RFC 6455 WebSocket Server Helper (Node 24 built-ins only)
 *
 * Features:
 * - HTTP Upgrade handshake with Sec-WebSocket-Accept + TCP_NODELAY.
 * - Full RFC 6455 client frame parser: 7/16/64-bit lengths, masking, fragmented
 *   data frames, interleaved control frames, auto-pong on ping (0x09 -> 0x0A),
 *   close handshake (0x08), and strict maxPayloadBytes DoS/OOM guard.
 * - Zero-copy corked frame writes for high-throughput raw video/audio streaming.
 * - Clean lifecycle with zero uncaught exceptions on half-closed/errored sockets.
 */

import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024;
const DEFAULT_MAX_FRAGMENTS = 64;
const DEFAULT_MAX_BUFFERED_BYTES = 512 * 1024;
const DEFAULT_OVERSIZED_DRAIN_THRESHOLD = 64 * 1024;
const DEFAULT_MAX_SINGLE_FRAME_BYTES = 2 * 1024 * 1024;

function buildServerFrameHeader(opcode, payloadLen) {
  let hdr;
  if (payloadLen < 126) {
    hdr = Buffer.allocUnsafe(2);
    hdr[0] = 0x80 | (opcode & 0x0f);
    hdr[1] = payloadLen;
  } else if (payloadLen < 65536) {
    hdr = Buffer.allocUnsafe(4);
    hdr[0] = 0x80 | (opcode & 0x0f);
    hdr[1] = 126;
    hdr.writeUInt16BE(payloadLen, 2);
  } else {
    hdr = Buffer.allocUnsafe(10);
    hdr[0] = 0x80 | (opcode & 0x0f);
    hdr[1] = 127;
    hdr.writeBigUInt64BE(BigInt(payloadLen), 2);
  }
  return hdr;
}

export class WebSocketConnection {
  constructor(
    socket,
    {
      maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES,
      maxFragments = DEFAULT_MAX_FRAGMENTS,
      maxBufferedBytes = DEFAULT_MAX_BUFFERED_BYTES,
      oversizedDrainThreshold = DEFAULT_OVERSIZED_DRAIN_THRESHOLD,
      maxSingleFrameBytes = DEFAULT_MAX_SINGLE_FRAME_BYTES,
      onBackpressureOverflow = null,
    } = {}
  ) {
    this.socket = socket;
    this.maxPayloadBytes = maxPayloadBytes;
    this.maxFragments = Math.max(1, Number(maxFragments) || DEFAULT_MAX_FRAGMENTS);
    this.maxBufferedBytes =
      Number.isFinite(Number(maxBufferedBytes)) && Number(maxBufferedBytes) > 0
        ? Number(maxBufferedBytes)
        : DEFAULT_MAX_BUFFERED_BYTES;
    this.oversizedDrainThreshold =
      Number.isFinite(Number(oversizedDrainThreshold)) && Number(oversizedDrainThreshold) >= 0
        ? Number(oversizedDrainThreshold)
        : DEFAULT_OVERSIZED_DRAIN_THRESHOLD;
    this.maxSingleFrameBytes =
      Number.isFinite(Number(maxSingleFrameBytes)) && Number(maxSingleFrameBytes) > 0
        ? Number(maxSingleFrameBytes)
        : DEFAULT_MAX_SINGLE_FRAME_BYTES;
    this.onBackpressureOverflow = typeof onBackpressureOverflow === 'function' ? onBackpressureOverflow : null;
    this.closed = false;
    this.closeSent = false;
    this.lastPongAt = Date.now();

    this._buf = Buffer.alloc(0);
    this._fragOpcode = 0;
    this._fragChunks = [];
    this._fragBytes = 0;

    this._messageListeners = new Set();
    this._closeListeners = new Set();

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', () => this._finalizeClose(1006, 'socket error'));
    socket.on('end', () => this._finalizeClose(1000, ''));
    socket.on('close', () => this._finalizeClose(1006, ''));
  }

  get bufferedBytes() {
    if (this.closed || this.socket.destroyed) return 0;
    return this.socket.writableLength || 0;
  }

  get isOpen() {
    return !this.closed && !this.closeSent && !this.socket.destroyed && this.socket.writable;
  }

  onMessage(fn) {
    if (typeof fn !== 'function') throw new TypeError('onMessage listener must be a function');
    this._messageListeners.add(fn);
    return () => this._messageListeners.delete(fn);
  }

  onClose(fn) {
    if (typeof fn !== 'function') throw new TypeError('onClose listener must be a function');
    if (this.closed) {
      queueMicrotask(() => {
        try { fn(1000, ''); } catch {}
      });
      return () => {};
    }
    this._closeListeners.add(fn);
    return () => this._closeListeners.delete(fn);
  }

  _handleBackpressureOverflow(opcode, projectedBytes, frameBytes) {
    if (this.onBackpressureOverflow) {
      try {
        this.onBackpressureOverflow({
          opcode,
          bufferedBytes: this.bufferedBytes,
          projectedBytes,
          frameBytes,
          maxBufferedBytes: this.maxBufferedBytes,
        });
      } catch {}
    }
    if (!this.closed) {
      this.close(1008, 'backpressure');
      try { this.socket.destroy(); } catch {}
    }
  }

  _writeFrame(opcode, payloadBuf, { allowOversizedIfDrained = false, bypassBudget = false } = {}) {
    if (this.closed || this.socket.destroyed || !this.socket.writable) return false;
    const data = payloadBuf && payloadBuf.length ? payloadBuf : Buffer.alloc(0);
    const hdr = buildServerFrameHeader(opcode, data.length);
    const frameLen = hdr.length + data.length;

    if (!bypassBudget) {
      const currentBuffered = this.bufferedBytes;
      const projected = currentBuffered + frameLen;
      const withinBudget = projected <= this.maxBufferedBytes;
      const allowedOversized =
        !withinBudget &&
        opcode !== 0x09 &&
        opcode !== 0x0a &&
        allowOversizedIfDrained &&
        currentBuffered < this.oversizedDrainThreshold &&
        frameLen <= this.maxSingleFrameBytes;

      if (!withinBudget && !allowedOversized) {
        this._handleBackpressureOverflow(opcode, projected, frameLen);
        return false;
      }
    }

    try {
      if (data.length === 0) {
        this.socket.write(hdr);
      } else {
        this.socket.cork();
        this.socket.write(hdr);
        this.socket.write(data);
        this.socket.uncork();
      }
      return true;
    } catch {
      this._finalizeClose(1006, 'write error');
      return false;
    }
  }

  sendBinary(buf, opts) {
    if (!this.isOpen) return false;
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    return this._writeFrame(0x02, b, opts);
  }

  sendText(str, opts) {
    if (!this.isOpen) return false;
    const b = Buffer.from(String(str), 'utf8');
    return this._writeFrame(0x01, b, opts);
  }

  sendPing(payload = Buffer.alloc(0)) {
    if (!this.isOpen) return false;
    const b = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    return this._writeFrame(0x09, b.length > 125 ? b.subarray(0, 125) : b);
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    if (!this.closeSent && !this.socket.destroyed && this.socket.writable) {
      this.closeSent = true;
      const reasonBuf = reason ? Buffer.from(String(reason), 'utf8').subarray(0, 123) : Buffer.alloc(0);
      const body = Buffer.allocUnsafe(2 + reasonBuf.length);
      body.writeUInt16BE(code & 0xffff, 0);
      if (reasonBuf.length) reasonBuf.copy(body, 2);
      const closeFrameLen = 2 + body.length;
      if (this.bufferedBytes + closeFrameLen <= this.maxBufferedBytes) {
        this._writeFrame(0x08, body, { bypassBudget: true });
        try { this.socket.end(); } catch {}
        const sock = this.socket;
        const t = setTimeout(() => {
          if (!sock.destroyed) {
            try { sock.destroy(); } catch {}
          }
        }, 250);
        t.unref();
      } else {
        try { this.socket.destroy(); } catch {}
      }
    } else {
      try { this.socket.destroy(); } catch {}
    }
    this._finalizeClose(code, reason);
  }

  _finalizeClose(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this._buf = Buffer.alloc(0);
    this._fragChunks = [];
    this._fragBytes = 0;
    this._fragOpcode = 0;
    for (const fn of this._closeListeners) {
      try { fn(code, reason); } catch {}
    }
    this._closeListeners.clear();
    this._messageListeners.clear();
  }

  _failProtocol(code, reason) {
    try { this.socket.pause(); } catch {}
    this.close(code, reason);
  }

  _emitMessage(data, isBinary) {
    for (const fn of this._messageListeners) {
      try { fn(data, isBinary); } catch {}
    }
  }

  _onData(chunk) {
    if (this.closed || !chunk || chunk.length === 0) return;
    this._buf = this._buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this._buf, chunk]);

    while (!this.closed && this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;

      if (rsv !== 0) {
        this._failProtocol(1002, 'RSV bits not supported');
        return;
      }
      if (!masked) {
        this._failProtocol(1002, 'Client frames must be masked');
        return;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || payloadLen > 125)) {
        this._failProtocol(1002, 'Invalid control frame');
        return;
      }

      let offset = 2;
      if (payloadLen === 126) {
        if (this._buf.length < 4) return;
        payloadLen = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buf.length < 10) return;
        const hi = this._buf.readUInt32BE(2);
        if ((hi & 0x80000000) !== 0) {
          this._failProtocol(1002, 'Invalid 64-bit length');
          return;
        }
        const bigLen = this._buf.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this._failProtocol(1009, 'Payload too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this._failProtocol(1009, 'Payload too large');
        return;
      }

      const frameSize = offset + 4 + payloadLen;
      if (this._buf.length < frameSize) return;

      const mask0 = this._buf[offset];
      const mask1 = this._buf[offset + 1];
      const mask2 = this._buf[offset + 2];
      const mask3 = this._buf[offset + 3];
      const payload = Buffer.allocUnsafe(payloadLen);
      const dataStart = offset + 4;
      for (let i = 0; i < payloadLen; i++) {
        const m = (i & 3) === 0 ? mask0 : (i & 3) === 1 ? mask1 : (i & 3) === 2 ? mask2 : mask3;
        payload[i] = this._buf[dataStart + i] ^ m;
      }

      this._buf = frameSize >= this._buf.length ? Buffer.alloc(0) : this._buf.subarray(frameSize);

      if (isControl) {
        if (opcode === 0x08) {
          // Close frame
          if (payload.length === 1) {
            this._failProtocol(1002, 'Invalid close frame payload');
            return;
          }
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
          const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
          this.close(code, reason);
          return;
        } else if (opcode === 0x09) {
          // Ping -> auto-pong (safe when interleaved mid-fragmentation per RFC 6455)
          this._writeFrame(0x0a, payload);
        } else if (opcode === 0x0a) {
          // Pong (safe when interleaved mid-fragmentation per RFC 6455)
          this.lastPongAt = Date.now();
        } else {
          this._failProtocol(1002, 'Unknown control opcode');
          return;
        }
        continue;
      }

      if (opcode === 0x01 || opcode === 0x02) {
        if (this._fragOpcode !== 0) {
          this._failProtocol(1002, 'Unexpected data frame during fragmentation');
          return;
        }
        if (fin) {
          if (opcode === 0x01) {
            this._emitMessage(payload.toString('utf8'), false);
          } else {
            this._emitMessage(payload, true);
          }
        } else {
          if (this.maxFragments < 2) {
            this._failProtocol(1009, 'Too many fragments');
            return;
          }
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
          this._fragBytes = payload.length;
        }
      } else if (opcode === 0x00) {
        if (this._fragOpcode === 0) {
          this._failProtocol(1002, 'Unexpected continuation frame');
          return;
        }
        if (this._fragChunks.length >= this.maxFragments) {
          this._failProtocol(1009, 'Too many fragments');
          return;
        }
        if (this._fragBytes + payload.length > this.maxPayloadBytes) {
          this._failProtocol(1009, 'Fragmented message too large');
          return;
        }
        this._fragChunks.push(payload);
        this._fragBytes += payload.length;
        if (fin) {
          const full = Buffer.concat(this._fragChunks, this._fragBytes);
          const op = this._fragOpcode;
          this._fragOpcode = 0;
          this._fragChunks = [];
          this._fragBytes = 0;
          if (op === 0x01) {
            this._emitMessage(full.toString('utf8'), false);
          } else {
            this._emitMessage(full, true);
          }
        }
      } else {
        this._failProtocol(1002, 'Unknown opcode');
        return;
      }
    }
  }
}

/**
 * Complete RFC 6455 HTTP Upgrade handshake and return a WebSocketConnection.
 * Returns null (and responds 400 + destroys socket) if the upgrade headers are invalid.
 */
export function upgradeWebSocket(req, socket, head, options = {}) {
  const upgrade = String(req.headers['upgrade'] || '').toLowerCase();
  const key = String(req.headers['sec-websocket-key'] || '').trim();
  if (upgrade !== 'websocket' || !key) {
    try {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    } catch {}
    try { socket.destroy(); } catch {}
    return null;
  }

  const accept = crypto
    .createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');

  const response =
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n` +
    '\r\n';

  try {
    socket.setNoDelay(true);
    socket.write(response);
  } catch {
    try { socket.destroy(); } catch {}
    return null;
  }

  const conn = new WebSocketConnection(socket, options);
  if (head && head.length > 0) {
    const initial = Buffer.from(head);
    queueMicrotask(() => conn._onData(initial));
  }
  return conn;
}
