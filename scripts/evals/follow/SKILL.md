---
name: c210-follow
description: Repair the interaction between manual tracking and software follow on a C210.
---

# Keep C210 tracking commands in order

When I enable onboard tracking and immediately tap Follow, the camera sometimes
moves before the switch changes. If I turn tracking off while Follow is starting,
it can briefly switch back on. Fix both races in `ptz_tracker.mjs`.

Use the existing tracker API. Let a manual command finish before a later Follow
pauses both switches and steers. Stop should restore the prior setting. If a
manual command supersedes Follow, an old response must never undo that choice.
Keep recovery after a failed write.

Work offline with Node 22 or newer. Use a fake pan and tilt controller, synthetic
Frigate events, and promises to hold and release writes. Keep the network and
detector off. No camera, services, or extra packages are needed.
