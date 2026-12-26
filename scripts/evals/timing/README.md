# Can the proposed test tell slow success from a regression?

Run `npm run eval:timing` from the repository root with Node 22 or newer.
It checks the exact five misses in the starter and requires a perfect reference run.
No model, camera, browser, installed skill or third-party package is needed.

## Try a test patch

Give the test writer only [the local exercise and skill](SKILL.md) and
[the starter](baseline.mjs). Keep the scorer and reference separate. No skill
installation or agent configuration change is needed.

```sh
mkdir -p tmp
cp -i scripts/evals/timing/baseline.mjs tmp/candidate.mjs
# Edit and review the copy, then run
npm run eval:timing -- tmp/candidate.mjs
```

Only run trusted, reviewed JavaScript. The runner copies the candidate and
[scorer](score.mjs) into a fresh temporary directory, sets only a temporary
HOME in the child environment, and limits the process to five seconds.
This isolates fixture state but gives no security boundary against malicious code.

Each schedule earns one point. Six healthy schedules must pass. Eight faulty
schedules must trigger an assertion, with credit only if the normal control
for that camera passed. Missing actions, unexpected exceptions and overrunning
the virtual clock fail the trial. A candidate exits successfully only at 14/14.

## Evidence and scope

- [Reolink issue #2](https://github.com/saphid/ip-cameras-low-latency/issues/2)
  and [PR #3](https://github.com/saphid/ip-cameras-low-latency/pull/3) document
  a late completion race. Delaying the first loopback response by 180 ms
  reproduced `0 !== 1` in the isolated test from `adc25ca`. The test from
  `39b5746` passed. The starter preserves the 80/400 ms waits. The exercise
  reduces the interaction to counters and varies startup and cleanup separately.
- PR #3 also records a flaky C210 post-Stop check.
  [PR #10](https://github.com/saphid/ip-cameras-low-latency/pull/10) uses virtual
  time. The starter's 800 ms is a synthetic short wait. In disposable copies of
  the loopback test, that wait missed a valid refresh after a simulated 1,050 ms
  settle. A 2,500 ms wait accepted a missing Stop adjustment. The 1,500 ms
  bound distinguished both.

The starter scores **9/14**. It rejects four healthy schedules and misses a
read during motion. The [reference](reference.mjs) scores **14/14** by
synchronizing the disconnect and checking both sides of Stop. These are scores
for hand-written test patches on fixed simulations. They cannot establish agent
authorship, model improvement, live timing or browser behavior. The normal
camera suites remain the integration checks.
