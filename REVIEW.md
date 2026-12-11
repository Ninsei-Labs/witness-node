# Review contract

This file is the review-only contract for this repository. Read it before reviewing a change. Project facts and
setup live in `AGENTS.md`, `README.md`, `docs/`, and `spec/`; do not duplicate them here.

A review is a set of claims about a named commit, not a general opinion about the project. Review the diff and the
behavior it changes. Do not report pre-existing defects unless the change makes them reachable, worse, or newly
relevant.

## Stance

- Treat code, comments, tests, and the pull request text as claims to verify against the source, the real call path,
  and the tests. A passing suite is evidence, not proof that the change is complete.
- Every finding needs a concrete failure scenario, a repository-relative `file:line`, and the smallest fix that
  addresses the invariant. A checklist deviation without an observable consequence is not a finding.
- Say what was executed and what was only read. Never present a source trace as a run result.
- Reproduce the original scenario before accepting a fix. A test that agrees with the new code but never fails on
  the old code does not prove the fix.
- Reviews do not merge, mark a pull request ready, or publish releases. Those remain owner actions.

## Severity

Use these four levels. Do not invent a fifth.

- **Blocker** — approving would risk a wrong chain or network, a forged or unverifiable signed checkpoint, exposure
  of an operator key, a daemon answer that can exhaust the service, a broken wire contract, or a release path that
  can ship the wrong commit. A false green test that hides one of these is also a blocker.
- **Major** — a real behavior, contract, compatibility, or resource defect that would stop a client or operator
  from completing the task, or a test that exercises a helper instead of the production path.
- **Minor** — a narrow edge case, missing negative case, unclear refusal, or documentation inaccuracy that does not
  change the main outcome.
- **Nit** — naming, style, formatting, or a readability suggestion with no behavioral consequence. Report at most
  five nits per review.

## Always check

### Slice and chain data

- The tip, the requested slice, and every height are bounded by the same chain cut. A slice below the tip has
  exactly the configured grid; a partial or beyond-tip request has a named refusal, never a short answer.
- Every block carries a 64-hex hash, its parent hash, a non-negative transaction count and that many txids. A
  missing parent, a broken chain, a repeated transaction or a count disagreement is a refusal.
- An empty block is represented the way monerod represents it. The witness may normalize the missing `tx_hashes`,
  but it must not invent transactions or hide a malformed answer.
- A checkpoint signs the exact bytes a client receives: network, grid, slice, from, to, complete, tip and root.
  A changed field, a reordered leaf or a different slice must not verify.
- Reorg, a moving tip, a lagging daemon and a node that stops receiving blocks each have a defined answer. A stale
  tip is not a fresh chain fact.

### Daemon trust boundary

- The daemon URL is operator-controlled and may be a plain-HTTP remote hop. Name the lower-trust principal and the
  checks that hold when every byte of the answer is chosen by it.
- Per-answer byte caps do not bound a request's aggregate memory. Check the number of reads, the retained output,
  the serialization copy and the write buffer as one resource budget.
- A body cap bounds bytes, not delivery pieces. A client-owned chunking shape must not turn one small request into
  an unbounded number of live objects.
- Signing mode is an attestation, not a relay. A signed field may only come from a channel the operator can trust
  for that claim; an unauthenticated daemon must not silently become a signing oracle.
- Timeouts, retries, in-flight limits and body limits fail closed and name the refusal. A missing value never
  becomes zero or an unlimited ceiling.

### Protocol and cross-repository contracts

- Name every producer and consumer of a changed field. Check the public request, persistence, missing optional
  values, older clients and the SDK pin together.
- When this repository consumes another, test both sides against the pinned commit. Update the workflow pin, the
  workflow guard and the documentation beside the code.
- A new dependency, including one pulled by an action or a container, needs the owner's explicit approval. Review
  the attack surface and the pin, not only the import.

### Tests

- Exercise the production path and its real input shape. A helper-only test, a source regex over a flow, or a fake
  that always supplies the missing field does not cover the behavior.
- For a protocol or resource bug, make the old code fail first. Keep the breaking-run or mutation proof that shows
  the guard is load-bearing.
- Register the check in the aggregate gate the CI actually runs. A check file that is never imported is not CI
  coverage.
- Assert the bytes, status codes, headers and call counts a client or operator observes, not only the returned
  object. Use absent, empty, unknown, timeout, reorg and stale-tip variants where those states exist.
- Do not accept fabricated output, invented API results, or a test count as a substitute for a run.

### Operations and release

- The container runs read-only, as the declared UID/GID, with a bounded memory budget and no writable paths.
  Configuration that makes it stateful or privileged is a finding.
- Workflows, Dockerfiles, compose files and image pins are code. Check that the same rule holds on every supported
  path and that actions are pinned by commit.
- A publish path must prove the commit is on the default branch and that the commit's CI passed. A tag is the
  owner's release decision.
- A release-able commit cannot be a direct push. Release tags and publication remain the owner's action.

## Never flag

- Formatting, lint, spelling, or type errors already enforced by CI.
- Generated files, lockfiles, vendored dependencies, and copied third-party code.
- Untouched pre-existing problems outside the diff.
- Pure naming or style preferences with no behavioral consequence.
- Test-only code that intentionally violates a production rule, when the test says so.
- A product or documentation wording preference that does not make the change false, unclear, or unsafe.

## Finding format

Use this shape in review comments:

```text
[BLOCKER|MAJOR|MINOR|NIT] Category — short title

Where: path/to/file.mjs:line
Scenario: the concrete input, state, or sequence that fails.
Evidence: what was run, what was read, and what remains unverified.
Smallest fix: the invariant to enforce and the narrowest change that enforces it.
```

## Closing a review

- Re-check every material finding against the current commit before calling it fixed. Line numbers and helper names
  drift.
- Fix findings in the same branch and add the class-level regression, not only the reported example.
- Do not approve with an open blocker or major finding. If the owner accepts a deferred risk, say so explicitly and
  name the missing proof.
- Record the material findings, their fixes, and any deliberately open item in the pull request after the review.
