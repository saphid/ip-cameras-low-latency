// FIXTURE (test-only): the viewer-side visual-follow block of cameras/tapo-c210/index.html at commit f92ea37, verbatim.
// tests/test_visual_walk_sim.mjs runs it in a vm sandbox to reproduce the 2026-12-09 walk-test failure (visual steering
// never engaged). Not served or loaded by the viewer.
    /* ===================== VISUAL FOLLOW: BROWSER MEAN-SHIFT TRACKER STEERS THE PTZ ===================== */
    // While a software follow is active (and the server advertises visualFollow.enabled), track the target from the
    // decoded live frames at <=10 Hz and report the box over the control WebSocket. Frigate boxes (~2 fps, often
    // >1 s behind) only seed/correct the tracker. Each follow move bumps state.visualFollow.motionSeq: the tracker
    // pauses until the motor settles, shifts by the commanded angle, and ignores pre-move Frigate boxes for a while.
    // Nothing here runs (and the module is never loaded) unless a follow is active.
    const VF_FOV_H_DEG = 85;
    const VF_FOV_V_DEG = 48;
    const VF_STEP_MS = 100;
    const VF_VIDEO_LATENCY_MS = 250; // camera -> decoded frame, added on top of the server's settle estimate
    const VF_FRIGATE_LAG_MS = 1200; // boxes without a known frame time this soon after a move may be pre-move
    const VF_HEARTBEAT_MS = 250; // liveness while paused/unseeded, so the server holds Frigate re-steps
    const visualFollow = {
      mod: null,
      loading: null,
      loadFailed: false,
      tracker: null,
      timer: null,
      active: false,
      targetId: null,
      generationKey: '',
      motionSeq: null,
      pauseUntil: 0,
      pendingShift: null,
      frigateIgnoreUntil: 0,
      lastFrameSeq: -1,
      usedDetKey: '', // detection box already applied to the tracker
      taintedDetKey: '', // detection box seen inside a post-move window (may predate the move)
      seedAttempts: 0,
      seedOk: 0,
      prevCenter: null,
      prevAt: 0,
      vel: [0, 0],
      sent: 0,
      heartbeats: 0,
      lastHeartbeatAt: 0,
      lastConfidence: null,
      lastBox: null,
      lastError: null,
      grabCanvas: document.createElement('canvas'),
      grabCtx: null,
    };

    function vfLoad() {
      if (visualFollow.mod) return Promise.resolve(visualFollow.mod);
      if (!visualFollow.loading) {
        visualFollow.loading = import('./follow_engine.mjs').then((mod) => {
          visualFollow.mod = mod;
          visualFollow.tracker = new mod.MeanShiftTracker();
          visualFollow.grabCtx = visualFollow.grabCanvas.getContext('2d', { willReadFrequently: true });
          return mod;
        }).catch((err) => {
          visualFollow.loadFailed = true;
          visualFollow.lastError = err?.message || 'Follow engine failed to load';
          throw err;
        });
      }
      return visualFollow.loading;
    }

    function vfResetTracker() {
      visualFollow.tracker?.reset();
      visualFollow.prevCenter = null;
      visualFollow.vel = [0, 0];
      visualFollow.lastConfidence = null;
      visualFollow.lastBox = null;
    }

    function vfStop() {
      if (visualFollow.timer) { clearInterval(visualFollow.timer); visualFollow.timer = null; }
      visualFollow.active = false;
      visualFollow.targetId = null;
      visualFollow.generationKey = '';
      visualFollow.pendingShift = null;
      visualFollow.pauseUntil = 0;
      visualFollow.usedDetKey = '';
      visualFollow.taintedDetKey = '';
      vfResetTracker();
    }

    /** Apply the pending camera-move shift to the tracker box (once), before any update or detector correction. */
    function vfApplyShift() {
      const t = visualFollow.tracker;
      const sh = visualFollow.pendingShift;
      if (!sh) return;
      visualFollow.pendingShift = null;
      if (t?.ready && t.box) {
        t.box = [t.box[0] + sh[0], t.box[1] + sh[1], t.box[2], t.box[3]];
        t.vel = [0, 0];
      }
    }

    /** Downscaled RGBA copy of the newest full live frame (never the zoomed/cropped display). */
    function vfGrab(maxW = 256) {
      let src = null;
      let sw = 0;
      let sh = 0;
      if (isWebCodecsMode() && hasStoredFrame && frameStore.width > 0) {
        src = frameStore; sw = frameStore.width; sh = frameStore.height;
      } else if (videoEl.classList.contains('visible') && videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
        src = videoEl; sw = videoEl.videoWidth; sh = videoEl.videoHeight;
      }
      if (!src || !visualFollow.grabCtx) return null;
      const w = Math.min(maxW, sw);
      const h = Math.max(1, Math.round((w * sh) / sw));
      const c = visualFollow.grabCanvas;
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
      try {
        visualFollow.grabCtx.drawImage(src, 0, 0, w, h);
        const img = visualFollow.grabCtx.getImageData(0, 0, w, h);
        return { data: img.data, width: w, height: h };
      } catch {
        return null;
      }
    }

    /** Called on every tracker state push. */
    function visualFollowSync(state) {
      const vf = state?.visualFollow;
      const follow = state?.follow;
      const want = Boolean(vf?.enabled && follow && follow.status !== 'npu-handoff' && follow.id != null);
      if (!want) {
        if (visualFollow.active) vfStop();
        return;
      }
      const now = performance.now();
      const targetId = String(follow.id);
      const genKey = `${targetId}|${follow.startedAt || ''}`;
      // Pause / Frigate-ignore deadlines for the latest follow move. Uses the server-reported move age, because the
      // move may predate this push (startFollow's first step happens before the first follow state is sent).
      const applyMotionWindows = () => {
        const settle = Math.max(0, Number(vf.settleMs) || 0);
        const age = Number.isFinite(vf.motionAgeMs) ? Math.max(0, vf.motionAgeMs) : 0;
        visualFollow.pauseUntil = now + Math.max(0, settle + VF_VIDEO_LATENCY_MS - age);
        visualFollow.frigateIgnoreUntil = now + Math.max(0, settle + VF_VIDEO_LATENCY_MS + VF_FRIGATE_LAG_MS - age);
      };
      if (!visualFollow.active) {
        visualFollow.active = true;
        visualFollow.motionSeq = Number.isInteger(vf.motionSeq) ? vf.motionSeq : 0;
        visualFollow.pauseUntil = 0;
        visualFollow.frigateIgnoreUntil = 0;
        if (Number.isFinite(vf.motionAgeMs)) applyMotionWindows();
        if (!visualFollow.timer) visualFollow.timer = setInterval(vfStep, VF_STEP_MS);
        vfLoad().catch(() => {});
      }
      if (genKey !== visualFollow.generationKey) {
        // New follow session or reacquired Frigate id: re-seed from that object's detection box.
        visualFollow.generationKey = genKey;
        visualFollow.targetId = targetId;
        visualFollow.usedDetKey = '';
        visualFollow.taintedDetKey = '';
        vfResetTracker();
      }
      // Epochs only move forward (an older push, e.g. a late command ack, must not rewind them)
      if (Number.isInteger(vf.motionSeq) && vf.motionSeq > visualFollow.motionSeq) {
        applyMotionWindows();
        if (vf.motionSeq === visualFollow.motionSeq + 1 && !vf.motionReset && visualFollow.tracker?.ready) {
          // Camera pans right -> the scene (and the person) shifts left, tilts up -> shifts down.
          const prev = visualFollow.pendingShift || [0, 0];
          visualFollow.pendingShift = [
            prev[0] - (Number(vf.motionXDeg) || 0) / VF_FOV_H_DEG,
            prev[1] + (Number(vf.motionYDeg) || 0) / VF_FOV_V_DEG,
          ];
        } else {
          // Missed an epoch (dropped state push) or the move failed: the box position is unknown; re-seed from a
          // post-move detection.
          visualFollow.pendingShift = null;
          vfResetTracker();
        }
        visualFollow.motionSeq = vf.motionSeq;
        visualFollow.prevCenter = null;
      } else if (vf.motionSeq === visualFollow.motionSeq && Number.isFinite(vf.motionAgeMs)) {
        // The server re-anchors settle at command completion (slow moves): extend, never shorten, the windows
        const pause = visualFollow.pauseUntil;
        const ignore = visualFollow.frigateIgnoreUntil;
        applyMotionWindows();
        visualFollow.pauseUntil = Math.max(pause, visualFollow.pauseUntil);
        visualFollow.frigateIgnoreUntil = Math.max(ignore, visualFollow.frigateIgnoreUntil);
      }
      // Seed / correct from Frigate only with a genuinely new box that cannot predate the last move: either the
      // server knows its frame was captured after the move settled (targetBoxFresh), or the post-move window has
      // passed. Boxes seen inside the window are marked used, so a late pre-move box is never adopted afterwards.
      if (!visualFollow.tracker) return;
      const obj = (state.objects || []).find((o) => String(o.id) === targetId);
      if (!obj || !Array.isArray(obj.box) || obj.box.length !== 4) return;
      const detKey = obj.box.map((n) => Number(n).toFixed(3)).join(',');
      if (detKey === visualFollow.usedDetKey) return;
      if (now < visualFollow.pauseUntil) return; // camera still moving: decide once it has settled
      if (vf.targetBoxFresh !== true) {
        if (now < visualFollow.frigateIgnoreUntil) {
          visualFollow.taintedDetKey = detKey;
          return;
        }
        if (detKey === visualFollow.taintedDetKey) return;
      }
      const frame = vfGrab();
      if (!frame) return;
      vfApplyShift(); // a correction must compare against the post-move box, and must not be shifted again later
      visualFollow.usedDetKey = detKey;
      const wasReady = visualFollow.tracker.ready;
      if (!wasReady) visualFollow.seedAttempts++;
      const ok = wasReady
        ? visualFollow.tracker.correct(frame, obj.box)
        : visualFollow.tracker.init(frame, obj.box);
      if (ok && !wasReady) visualFollow.seedOk++;
      if (ok) visualFollow.prevCenter = null;
    }

    function vfHeartbeat(now) {
      if (visualFollow.loadFailed) return; // cannot track: do not make the server hold Frigate steps
      if (now - visualFollow.lastHeartbeatAt < VF_HEARTBEAT_MS) return;
      if (!controlWs || controlWs.readyState !== WebSocket.OPEN || !visualFollow.targetId) return;
      visualFollow.lastHeartbeatAt = now;
      try {
        controlWs.send(JSON.stringify({
          type: 'visual_box', targetId: visualFollow.targetId, box: null, motionSeq: visualFollow.motionSeq ?? 0,
        }));
        visualFollow.heartbeats++;
      } catch {}
    }

    function vfStep() {
      if (!visualFollow.active || pausedByVisibility || document.hidden) return;
      const now = performance.now();
      if (!visualFollow.tracker || now < visualFollow.pauseUntil) { vfHeartbeat(now); return; }
      const t = visualFollow.tracker;
      vfApplyShift();
      if (!t.ready) {
        // Not seeded yet (e.g. no frame was available when the box arrived): retry with the current state.
        visualFollowSync(trackerState);
        if (!t.ready) vfHeartbeat(now);
        return;
      }
      if (framesPresented === visualFollow.lastFrameSeq) return; // only genuinely new frames
      const frame = vfGrab();
      if (!frame) return;
      visualFollow.lastFrameSeq = framesPresented;
      const res = t.update(frame);
      if (!res) return;
      const box = res.box;
      const cx = box[0] + box[2] / 2;
      const cy = box[1] + box[3] / 2;
      if (visualFollow.prevCenter && now > visualFollow.prevAt) {
        const dt = (now - visualFollow.prevAt) / 1000;
        if (dt > 0.02 && dt < 1) {
          const ivx = (cx - visualFollow.prevCenter[0]) / dt;
          const ivy = (cy - visualFollow.prevCenter[1]) / dt;
          visualFollow.vel = [0.5 * ivx + 0.5 * visualFollow.vel[0], 0.5 * ivy + 0.5 * visualFollow.vel[1]];
        }
      } else {
        visualFollow.vel = [0, 0];
      }
      visualFollow.prevCenter = res.confidence >= 0.4 ? [cx, cy] : null;
      visualFollow.prevAt = now;
      visualFollow.lastConfidence = res.confidence;
      visualFollow.lastBox = box;
      if (!controlWs || controlWs.readyState !== WebSocket.OPEN) return;
      try {
        controlWs.send(JSON.stringify({
          type: 'visual_box',
          targetId: visualFollow.targetId,
          box: box.map((n) => Math.round(n * 10000) / 10000),
          confidence: Math.round(res.confidence * 1000) / 1000,
          vx: Math.round(visualFollow.vel[0] * 1000) / 1000,
          vy: Math.round(visualFollow.vel[1] * 1000) / 1000,
          ageMs: lastPresentedAt > 0 ? Math.max(0, Date.now() - lastPresentedAt) : 0,
          motionSeq: visualFollow.motionSeq,
        }));
        visualFollow.sent++;
      } catch {}
    }

