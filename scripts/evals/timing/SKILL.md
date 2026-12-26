---
name: camera-timing-tests
description: Write deterministic tests for the two simulated camera lifecycles in this exercise.
---

# Repair the two timing tests

Edit only your copy of `baseline.mjs`. Both tests sometimes fail under load.
Keep the actions and check their effects even when the scheduler is slow.
A longer wait can hide a real regression. Identify the event that makes the next
action valid, then distinguish a completed operation from one that missed its deadline.

Use synchronous functions, `node:assert/strict` and the supplied virtual clock.
`advance(ms)` moves forward by a positive integer number of milliseconds.
`stats()` returns a fresh observation. Bound every loop. Keep the exports and
return nothing on success. Use no other imports, real timers, I/O or logging.

## Reolink late completion

The last viewer subscribes at time zero. A request starts within 1,000 ms,
stays `inFlight` for 250 ms and eventually issues one resource. Unsubscribe
exactly once **during** that request. Cleanup can finish later. Within 5,000 ms
of subscription verify one issuance (`issued`), exactly one release (`released`)
and zero state reads (`reads`). Disconnecting too soon skips the race entirely.

## C210 position after Stop

Continuous motion starts at time zero. Position must stay `stale` and the
`reads` count must stay zero while moving. Call `stop()` exactly once at
200 ms. Within another 1,500 ms the camera must make at least one status read
and report a fresh position. A read alone does not guarantee freshness.
