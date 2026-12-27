# Can a C210 patch keep manual tracking and Follow in order?

Run `npm run eval:follow` with Node 22 or newer. The command checks the exact
misses for two deliberate regressions, each regression alone, and the unchanged
[tracker](../../../cameras/tapo-c210/ptz_tracker.mjs). It needs no camera,
network, model, or installed skill.

## Try a repair

1. Run `npm run eval:follow -- --prepare`. It prints a new temporary directory.
2. Give the writer only that directory. It contains the [task and local skill](SKILL.md),
   the broken `ptz_tracker.mjs`, and its `fast_detector.mjs` dependency. Keep
   the repository, reference, and grader separate.
3. Review the edited tracker. From the repository root, run
   `npm run eval:follow -- /path/to/ptz_tracker.mjs`. Only 6/6 exits successfully.
4. Remove the exercise directory when finished. The runner removes its own
   grading directories after each run.

Run only reviewed JavaScript. Each variant runs in a new Node process with a
temporary home, file reads limited to the fixture, and a five-second timeout.
The runner disables Frigate connections, visual follow, and the fast detector.
Node permissions alone cannot isolate untrusted code on all supported versions.

## What the six points mean

Each case starts with a fresh tracker, a fake camera with two tracking switches,
and one synthetic target to the right. The fake camera can hold a write until a
second command arrives. The [grader](score.mjs) checks the order of switch
writes and moves, the reported follow state, and recovery after Stop.

- A completed enable, a pending enable, and an enable in the same turn as
  Follow must each turn tracking on, pause it before moving right, and restore
  it on Stop.
- A manual off command during a pending pause must win without a transient
  re-enable or a move.
- An unverified pause must restore tracking without moving. An unverified
  manual override must leave the prior setting available for Stop.

The [C210 regression suite](../../../cameras/tapo-c210/tests/test_direct_ptz.mjs)
checks restoration after a failed override in round 3, a stale write in round 5,
and same-turn ordering in R2-A. The two deliberate changes reproduce the
round 5 and R2-A assertion failures in isolation.

The starter scores **4/6**. Awaiting cancellation before joining the hardware
queue lets Follow move before manual enable. Removing the ownership check
briefly re-enables tracking between two off commands. Repairing either fault alone
scores **5/6**. The unchanged tracker scores **6/6**.

These are synthetic edits to a copy of the current source. The scores measure
patch behavior on fixed inputs. They cannot establish who introduced a past
bug, how often an agent makes it, or how a physical camera would respond.
