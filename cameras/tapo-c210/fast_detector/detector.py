#!/usr/bin/env python3
"""
Fast person detector for C210 software follow (child process of cameras/tapo-c210/server.mjs).

The viewer server pipes the camera's low-resolution H.264 stream (Annex-B access units, each stamped with the
server's arrival time) into stdin and reads one JSON line per detected frame from stdout. Frames are decoded and
inspected in memory only: nothing is ever written to disk and nothing leaves the process except box coordinates,
scores and an 80-bin colour signature per person (the same torso/legs histogram as hub/follow_engine.mjs).

stdin records: struct '>BBIdI' = type, flags, seq, atMs (float64 server epoch ms), length; then `length` bytes.
  type 1 = video access unit (flags bit 0 = keyframe; SPS/PPS precede every keyframe)
  type 2 = control JSON: {"active": bool, "focus": [x, y, w, h] | null, "reset": bool}
stdout lines: {"type": "ready" | "det" | "stats" | "error", ...}

Inference runs only while active, at most --fps times per second, always on the newest decoded frame. A square crop
around the focus box (the followed person) gives the fixed 160x160 model enough pixels at range; a letterboxed
full-frame pass runs every --full-every frames, and whenever the crop finds no one, to see other people too.
"""

import argparse
import json
import math
import os
import signal
import struct
import sys
import threading
import time

import numpy as np

HDR = struct.Struct('>BBIdI')
T_VIDEO = 1
T_CTRL = 2
MAX_RECORD = 4 * 1024 * 1024

# ---- colour signature (port of hub/follow_engine.mjs colorBin / computeSignature) ----
HUE_BINS = 12
SAT_BINS = 3
GRAY_BINS = 4
SAT_MIN = 0.22
VAL_MIN = 0.16
PART_BINS = HUE_BINS * SAT_BINS + GRAY_BINS  # 40
SIGNATURE_LENGTH = PART_BINS * 2


def color_bins(r, g, b):
    """Vectorised colorBin: arrays of 0..255 RGB -> bin index (same maths as the JS, including JS % semantics)."""
    r = np.asarray(r, dtype=np.float64)
    g = np.asarray(g, dtype=np.float64)
    b = np.asarray(b, dtype=np.float64)
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    v = mx / 255.0
    delta = mx - mn
    with np.errstate(divide='ignore', invalid='ignore'):
        s = np.where(mx == 0, 0.0, delta / np.where(mx == 0, 1, mx))
        safe = np.where(delta == 0, 1, delta)
        h = np.where(mx == r, np.fmod((g - b) / safe, 6.0),
                     np.where(mx == g, (b - r) / safe + 2.0, (r - g) / safe + 4.0))
    h = np.fmod(h * 60.0 + 360.0, 360.0)
    hi = np.minimum(HUE_BINS - 1, np.floor(h / (360.0 / HUE_BINS))).astype(np.int64)
    si = np.minimum(SAT_BINS - 1, np.floor(((s - SAT_MIN) / (1 - SAT_MIN)) * SAT_BINS)).astype(np.int64)
    gray = HUE_BINS * SAT_BINS + np.minimum(GRAY_BINS - 1, np.floor(v * GRAY_BINS)).astype(np.int64)
    return np.where((s < SAT_MIN) | (v < VAL_MIN), gray, hi * SAT_BINS + si)


def build_bin_lut():
    i = np.arange(32768)
    return color_bins((((i >> 10) & 31) << 3) | 4, (((i >> 5) & 31) << 3) | 4, ((i & 31) << 3) | 4).astype(np.uint8)


BIN_LUT = build_bin_lut()


def compute_signature(rgb, box, inset_x=0.2, inset_y=0.06, min_pixels=24):
    """Two-part (torso / legs) colour signature of a normalised box in an HxWx3 uint8 RGB frame, or None."""
    height, width = rgb.shape[:2]
    bx, by, bw, bh = box
    x0 = max(0, math.floor((bx + bw * inset_x) * width))
    x1 = min(width, math.ceil((bx + bw * (1 - inset_x)) * width))
    y0 = max(0, math.floor((by + bh * inset_y) * height))
    y1 = min(height, math.ceil((by + bh * (1 - inset_y)) * height))
    if x1 - x0 < 2 or y1 - y0 < 4:
        return None
    mid = (y0 + y1) // 2
    crop = rgb[y0:y1, x0:x1]
    idx = ((crop[..., 0].astype(np.int32) >> 3) << 10) | ((crop[..., 1].astype(np.int32) >> 3) << 5) | (crop[..., 2].astype(np.int32) >> 3)
    bins = BIN_LUT[idx]
    upper = bins[: mid - y0]
    lower = bins[mid - y0:]
    if upper.size + lower.size < min_pixels or upper.size == 0 or lower.size == 0:
        return None
    hu = np.bincount(upper.ravel(), minlength=PART_BINS)[:PART_BINS] / upper.size
    hl = np.bincount(lower.ravel(), minlength=PART_BINS)[:PART_BINS] / lower.size
    return np.concatenate([hu, hl])


# ---- detection geometry ----

def nms(boxes, scores, iou_thr=0.5):
    """Greedy NMS over pixel [x1, y1, x2, y2] boxes. Returns kept indices, best first."""
    order = np.argsort(-scores)
    keep = []
    while order.size:
        i = order[0]
        keep.append(int(i))
        if order.size == 1:
            break
        rest = order[1:]
        xx1 = np.maximum(boxes[i, 0], boxes[rest, 0])
        yy1 = np.maximum(boxes[i, 1], boxes[rest, 1])
        xx2 = np.minimum(boxes[i, 2], boxes[rest, 2])
        yy2 = np.minimum(boxes[i, 3], boxes[rest, 3])
        inter = np.clip(xx2 - xx1, 0, None) * np.clip(yy2 - yy1, 0, None)
        area_i = (boxes[i, 2] - boxes[i, 0]) * (boxes[i, 3] - boxes[i, 1])
        area_r = (boxes[rest, 2] - boxes[rest, 0]) * (boxes[rest, 3] - boxes[rest, 1])
        iou = inter / np.maximum(area_i + area_r - inter, 1e-9)
        order = rest[iou < iou_thr]
    return keep


def focus_crop(focus, width, height, model_size):
    """Square pixel crop (x0, y0, side) around a normalised focus box, inside the frame."""
    fx, fy, fw, fh = focus
    side = max(fh * height * 2.2, fw * width * 3.0, model_size * 0.75)
    side = int(round(min(side, width, height)))
    cx = (fx + fw / 2) * width
    cy = (fy + fh / 2) * height
    x0 = int(round(min(max(cx - side / 2, 0), width - side)))
    y0 = int(round(min(max(cy - side / 2, 0), height - side)))
    return x0, y0, side


def decode_yolo(out, conf, model_size):
    """YOLO (1, 4+classes, anchors) output -> person rows [x1, y1, x2, y2, score] in model input pixels."""
    a = out[0]
    scores = a[4]
    sel = scores >= conf
    if not np.any(sel):
        return np.zeros((0, 5), dtype=np.float32)
    cx, cy, w, h = a[0, sel], a[1, sel], a[2, sel], a[3, sel]
    rows = np.stack([cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2, scores[sel]], axis=1)
    rows[:, :4] = np.clip(rows[:, :4], 0, model_size)
    return rows.astype(np.float32)


class Detector:
    def __init__(self, model_path, device='CPU', threads=1, conf=0.35, model_size=160):
        import openvino as ov  # imported here so the pure helpers above are testable without the runtime
        self.model_size = model_size
        self.conf = conf
        core = ov.Core()
        model = core.read_model(model_path)
        shape = list(model.inputs[0].get_partial_shape().to_shape())
        if shape[2] != model_size or shape[3] != model_size:
            raise ValueError(f'model input {shape} is not {model_size}x{model_size}')
        cfg = {'PERFORMANCE_HINT': 'LATENCY'}
        if device.upper().startswith('CPU'):
            cfg['INFERENCE_NUM_THREADS'] = int(threads)
        t0 = time.perf_counter()
        self.compiled = core.compile_model(model, device, cfg)
        self.compile_ms = (time.perf_counter() - t0) * 1000
        self.req = self.compiled.create_infer_request()
        self.device = device
        self.buf = np.full((1, 3, model_size, model_size), 114 / 255, dtype=np.float32)
        for _ in range(3):  # the first inferences are several times slower: pay that before a follow needs a box
            self.req.infer({0: self.buf})

    def _infer(self, img):
        """img: model_size x model_size x 3 uint8 RGB -> person rows in model pixels."""
        self.buf[0] = img.transpose(2, 0, 1).astype(np.float32) * (1 / 255)
        self.req.infer({0: self.buf})
        return decode_yolo(self.req.get_output_tensor(0).data, self.conf, self.model_size)

    def detect_full(self, rgb):
        import cv2
        h, w = rgb.shape[:2]
        m = self.model_size
        scale = m / max(w, h)
        nw, nh = int(round(w * scale)), int(round(h * scale))
        img = np.full((m, m, 3), 114, dtype=np.uint8)
        px, py = (m - nw) // 2, (m - nh) // 2
        img[py:py + nh, px:px + nw] = cv2.resize(rgb, (nw, nh), interpolation=cv2.INTER_AREA)
        rows = self._infer(img)
        rows[:, [0, 2]] = (rows[:, [0, 2]] - px) / scale
        rows[:, [1, 3]] = (rows[:, [1, 3]] - py) / scale
        return rows

    def detect_crop(self, rgb, crop):
        import cv2
        x0, y0, side = crop
        m = self.model_size
        patch = rgb[y0:y0 + side, x0:x0 + side]
        interp = cv2.INTER_AREA if side > m else cv2.INTER_LINEAR
        rows = self._infer(cv2.resize(patch, (m, m), interpolation=interp))
        s = side / m
        rows[:, :4] *= s
        rows[:, [0, 2]] += x0
        rows[:, [1, 3]] += y0
        h, w = rgb.shape[:2]
        # A person cut by an inner crop edge is only partly visible here: leave them to the full-frame pass
        e = 2.0
        cut = ((rows[:, 0] <= x0 + e) & (x0 > 0)) | ((rows[:, 2] >= x0 + side - e) & (x0 + side < w)) | \
              ((rows[:, 1] <= y0 + e) & (y0 > 0)) | ((rows[:, 3] >= y0 + side - e) & (y0 + side < h))
        return rows[~cut]


def to_dets(rgb, rows, with_signature=True):
    h, w = rgb.shape[:2]
    if rows.shape[0] == 0:
        return []
    keep = nms(rows[:, :4], rows[:, 4], 0.5)
    out = []
    for i in keep[:12]:
        x1, y1, x2, y2, sc = rows[i]
        box = [float(x1) / w, float(y1) / h, float(x2 - x1) / w, float(y2 - y1) / h]
        if box[2] <= 0.005 or box[3] <= 0.01:
            continue
        d = {'box': [round(v, 4) for v in box], 'score': round(float(sc), 3)}
        if with_signature:
            sig = compute_signature(rgb, box)
            if sig is not None:
                d['sig'] = [round(float(v), 4) for v in sig]
        out.append(d)
    return out


# ---- process plumbing ----

class State:
    def __init__(self):
        self.lock = threading.Condition()
        self.latest = None  # (seq, at_ms, av.VideoFrame, decode_ms)
        self.active = False
        self.focus = None
        self.eof = False
        self.decoded = 0
        self.decode_ms = 0.0


def read_exact(stream, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def valid_focus(f):
    if not isinstance(f, list) or len(f) != 4:
        return None
    try:
        x, y, w, h = (float(v) for v in f)
    except (TypeError, ValueError):
        return None
    if not all(math.isfinite(v) for v in (x, y, w, h)) or w <= 0.005 or h <= 0.005 or w > 1 or h > 1:
        return None
    return [min(max(x, -0.5), 1.0), min(max(y, -0.5), 1.0), w, h]


def reader_loop(st, stdin, emit):
    import av
    codec = None
    want_key = True
    while True:
        hdr = read_exact(stdin, HDR.size)
        if hdr is None:
            break
        typ, flags, seq, at_ms, length = HDR.unpack(hdr)
        if length > MAX_RECORD:
            emit({'type': 'error', 'error': 'record-too-large'})
            break
        payload = read_exact(stdin, length) if length else b''
        if payload is None:
            break
        if typ == T_CTRL:
            try:
                msg = json.loads(payload.decode('utf-8'))
            except ValueError:
                continue
            with st.lock:
                if 'active' in msg:
                    st.active = bool(msg['active'])
                if 'focus' in msg:
                    st.focus = valid_focus(msg['focus'])
                if msg.get('reset'):
                    codec = None
                    want_key = True
                    st.latest = None
                st.lock.notify_all()
            continue
        if typ != T_VIDEO:
            continue
        is_key = bool(flags & 1)
        if want_key and not is_key:
            continue
        if codec is None:
            codec = av.CodecContext.create('h264', 'r')
            codec.thread_count = 1  # frame threading would hold frames back; 640x360 decodes in ~1 ms anyway
            codec.flags |= int(av.codec.context.Flags.low_delay)
        want_key = False
        t0 = time.perf_counter()
        try:
            frames = codec.decode(av.Packet(payload))
        except Exception:  # corrupt access unit: resync on the next keyframe
            codec = None
            want_key = True
            continue
        dms = (time.perf_counter() - t0) * 1000
        for fr in frames:
            with st.lock:
                st.latest = (seq, at_ms, fr, dms)
                st.decoded += 1
                st.decode_ms = dms if st.decoded == 1 else 0.9 * st.decode_ms + 0.1 * dms
                st.lock.notify_all()
    with st.lock:
        st.eof = True
        st.lock.notify_all()


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--model', required=True)
    ap.add_argument('--device', default='CPU')
    ap.add_argument('--threads', type=int, default=1)
    ap.add_argument('--fps', type=float, default=12.0)
    ap.add_argument('--conf', type=float, default=0.35)
    ap.add_argument('--full-every', type=int, default=3)
    ap.add_argument('--max-age-ms', type=float, default=400.0)
    args = ap.parse_args(argv)

    out_lock = threading.Lock()

    def emit(obj):
        line = json.dumps(obj, separators=(',', ':'))
        with out_lock:
            try:
                sys.stdout.write(line + '\n')
                sys.stdout.flush()
            except (BrokenPipeError, ValueError):
                os._exit(0)

    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
    try:
        det = Detector(args.model, args.device, args.threads, args.conf)
    except Exception as err:  # noqa: BLE001 - report and exit; the server keeps steering without us
        emit({'type': 'error', 'error': f'model: {type(err).__name__}: {str(err)[:200]}'})
        return 2
    emit({'type': 'ready', 'device': det.device, 'compileMs': round(det.compile_ms), 'input': det.model_size,
          'threads': args.threads, 'fps': args.fps, 'pid': os.getpid()})

    st = State()
    threading.Thread(target=reader_loop, args=(st, sys.stdin.buffer, emit), daemon=True).start()

    min_interval = 1.0 / max(0.5, args.fps)
    last_seq = -1
    last_start = 0.0
    n = 0
    stats = {'frames': 0, 'skipped': 0, 'infer_ms': 0.0, 'passes': 0, 'since': time.monotonic()}
    while True:
        with st.lock:
            while not st.eof and (not st.active or st.latest is None or st.latest[0] == last_seq):
                st.lock.wait(timeout=1.0)
            if st.eof:
                return 0
        wait = last_start + min_interval - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        with st.lock:
            if not st.active or st.latest is None or st.latest[0] == last_seq:
                continue
            seq, at_ms, frame, _ = st.latest
            focus = st.focus
            decode_ms = st.decode_ms
        last_seq = seq
        start_wall = time.time() * 1000
        if start_wall - at_ms > args.max_age_ms:  # backlog from a GOP replay: only the present matters
            stats['skipped'] += 1
            continue
        last_start = time.monotonic()
        t0 = time.perf_counter()
        rgb = frame.to_ndarray(format='rgb24')
        h, w = rgb.shape[:2]
        rows = []
        passes = []
        if focus is not None:
            crop = focus_crop(focus, w, h, det.model_size)
            r = det.detect_crop(rgb, crop)
            rows.append(r)
            passes.append('crop')
        if focus is None or n % max(1, args.full_every) == 0 or rows[0].shape[0] == 0:
            rows.append(det.detect_full(rgb))
            passes.append('full')
        n += 1
        allrows = np.concatenate(rows, axis=0) if rows else np.zeros((0, 5), dtype=np.float32)
        dets = to_dets(rgb, allrows)
        infer_ms = (time.perf_counter() - t0) * 1000
        emit({'type': 'det', 'seq': seq, 'frameAt': at_ms, 'doneAt': round(time.time() * 1000, 1),
              'w': w, 'h': h, 'inferMs': round(infer_ms, 1), 'decodeMs': round(decode_ms, 2),
              'passes': passes, 'dets': dets})
        stats['frames'] += 1
        stats['passes'] += len(passes)
        stats['infer_ms'] += infer_ms
        el = time.monotonic() - stats['since']
        if el >= 5.0:
            f = stats['frames']
            emit({'type': 'stats', 'fps': round(f / el, 1), 'inferMs': round(stats['infer_ms'] / max(1, f), 1),
                  'passesPerFrame': round(stats['passes'] / max(1, f), 2), 'skipped': stats['skipped'],
                  'decodeMs': round(decode_ms, 2), 'decoded': st.decoded})
            stats = {'frames': 0, 'skipped': 0, 'infer_ms': 0.0, 'passes': 0, 'since': time.monotonic()}


if __name__ == '__main__':
    sys.exit(main())
