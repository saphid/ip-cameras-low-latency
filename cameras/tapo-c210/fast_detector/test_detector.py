"""
Tests for detector.py (run: fast_detector/.venv/bin/python -m pytest -q fast_detector/test_detector.py).

Colour signatures must match hub/follow_engine.mjs exactly (the server compares them with the same maths), the
geometry helpers must stay inside the frame, and the stdin/stdout protocol is exercised end to end with synthetic,
person-free H.264 frames when a model is available (FAST_DETECTOR_MODEL=/path/to/yolo...onnx; skipped otherwise).
Nothing here reads or writes camera images.
"""

import json
from fractions import Fraction
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import detector  # noqa: E402

ENGINE = (HERE / '..' / '..' / '..' / 'hub' / 'follow_engine.mjs').resolve()
NODE = shutil.which('node')


def node_json(script):
    out = subprocess.run([NODE, '--input-type=module'], input=script, capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


@pytest.mark.skipif(NODE is None, reason='node not installed')
def test_color_lut_matches_follow_engine():
    js = node_json(f"""
      import {{ colorBin }} from '{ENGINE.as_posix()}';
      const out = new Array(32768);
      for (let i = 0; i < 32768; i++) out[i] = colorBin((((i >> 10) & 31) << 3) | 4, (((i >> 5) & 31) << 3) | 4, ((i & 31) << 3) | 4);
      console.log(JSON.stringify(out));
    """)
    assert np.array_equal(detector.BIN_LUT, np.array(js, dtype=np.uint8))


@pytest.mark.skipif(NODE is None, reason='node not installed')
def test_signature_matches_follow_engine():
    rng = np.random.default_rng(7)
    h, w = 90, 160
    rgb = rng.integers(0, 256, size=(h, w, 3), dtype=np.uint8)
    rgb[20:60, 50:80] = (200, 30, 40)
    box = [0.3, 0.2, 0.2, 0.5]
    rgba = np.concatenate([rgb, np.full((h, w, 1), 255, np.uint8)], axis=2)
    js = node_json(f"""
      import {{ computeSignature }} from '{ENGINE.as_posix()}';
      const data = Uint8ClampedArray.from({json.dumps(rgba.ravel().tolist())});
      console.log(JSON.stringify(Array.from(computeSignature({{ data, width: {w}, height: {h} }}, {json.dumps(box)}))));
    """)
    py = detector.compute_signature(rgb, box)
    assert py is not None and py.shape == (80,)
    assert np.allclose(py, np.array(js), atol=1e-6)
    assert abs(py[:40].sum() - 1) < 1e-9 and abs(py[40:].sum() - 1) < 1e-9
    assert detector.compute_signature(rgb, [0.5, 0.5, 0.001, 0.001]) is None


def test_nms_keeps_best_and_separate_boxes():
    boxes = np.array([[0, 0, 10, 20], [1, 1, 11, 21], [50, 0, 60, 20]], dtype=np.float32)
    scores = np.array([0.6, 0.9, 0.5], dtype=np.float32)
    assert detector.nms(boxes, scores, 0.5) == [1, 2]


def test_focus_crop_is_square_and_inside_frame():
    for focus in ([0.0, 0.0, 0.05, 0.2], [0.95, 0.7, 0.05, 0.3], [0.4, 0.2, 0.2, 0.9], [-0.2, 0.3, 0.1, 0.2]):
        x0, y0, side = detector.focus_crop(focus, 640, 360, 160)
        assert 120 <= side <= 360
        assert 0 <= x0 <= 640 - side and 0 <= y0 <= 360 - side


def test_decode_yolo_picks_person_rows():
    out = np.zeros((1, 84, 5), dtype=np.float32)
    out[0, :4, 0] = [80, 80, 20, 60]
    out[0, 4, 0] = 0.9  # person
    out[0, :4, 1] = [10, 10, 5, 5]
    out[0, 4, 1] = 0.1  # too weak
    out[0, 5, 2] = 0.99  # another class
    rows = detector.decode_yolo(out, 0.35, 160)
    assert rows.shape == (1, 5)
    assert np.allclose(rows[0], [70, 50, 90, 110, 0.9])


def test_valid_focus():
    assert detector.valid_focus([0.1, 0.2, 0.3, 0.4]) == [0.1, 0.2, 0.3, 0.4]
    assert detector.valid_focus([0.1, 0.2, 0, 0.4]) is None
    assert detector.valid_focus(['x', 0, 0, 0]) is None
    assert detector.valid_focus(None) is None


def synthetic_h264(n=20, w=640, h=360):
    """Person-free test pattern encoded in memory as Annex-B access units (keyframe first)."""
    import av
    enc = av.CodecContext.create('libx264', 'w')
    enc.width, enc.height, enc.pix_fmt = w, h, 'yuv420p'
    enc.options = {'tune': 'zerolatency', 'preset': 'ultrafast', 'bf': '0', 'g': '50', 'annexb': '1', 'repeat-headers': '1'}

    enc.time_base = Fraction(1, 25)
    aus = []
    for i in range(n):
        img = np.zeros((h, w, 3), dtype=np.uint8)
        img[:, :, 1] = 120
        img[:, (i * 8) % w:(i * 8) % w + 40, :] = 200
        fr = av.VideoFrame.from_ndarray(img, format='rgb24').reformat(format='yuv420p')
        fr.pts = i
        for p in enc.encode(fr):
            aus.append((bytes(p), bool(p.is_keyframe)))
    for p in enc.encode(None):
        aus.append((bytes(p), bool(p.is_keyframe)))
    return aus


def rec(typ, flags, seq, at_ms, payload):
    return struct.pack('>BBIdI', typ, flags, seq, at_ms, len(payload)) + payload


MODEL = os.environ.get('FAST_DETECTOR_MODEL', '')


@pytest.mark.skipif(not MODEL or not os.path.exists(MODEL), reason='set FAST_DETECTOR_MODEL to run the process test')
def test_process_protocol_end_to_end():
    aus = synthetic_h264()
    assert aus[0][1], 'stream starts with a keyframe'
    with tempfile.TemporaryDirectory() as cwd:
        p = subprocess.Popen([sys.executable, '-I', '-B', str(HERE / 'detector.py'), '--model', MODEL, '--fps', '25'],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=cwd,
                             env={'PATH': os.environ.get('PATH', ''), 'OPENVINO_TELEMETRY_OPTOUT': '1'})
        ready = json.loads(p.stdout.readline())
        assert ready['type'] == 'ready' and ready['input'] == 160
        p.stdin.write(rec(2, 0, 0, 0, json.dumps({'active': True, 'reset': True, 'focus': [0.4, 0.2, 0.1, 0.5]}).encode()))
        for i, (au, key) in enumerate(aus):
            p.stdin.write(rec(1, 1 if key else 0, i + 1, time.time() * 1000, au))
            p.stdin.flush()
            time.sleep(0.04)
        p.stdin.close()
        lines = [json.loads(line) for line in p.stdout.read().splitlines() if line.strip()]
        assert p.wait(timeout=10) == 0
        dets = [m for m in lines if m['type'] == 'det']
        assert len(dets) >= 5, lines
        for m in dets:
            assert m['w'] == 640 and m['h'] == 360
            assert m['doneAt'] >= m['frameAt']
            assert 'crop' in m['passes']
            assert isinstance(m['dets'], list)
        assert os.listdir(cwd) == [], 'the detector wrote nothing to disk'
