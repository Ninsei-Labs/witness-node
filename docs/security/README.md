# Security reports

This directory keeps external security reports for the witness node. A report is evidence, not a claim that the
findings are fixed; each material finding needs its own fix and regression test.

## OpenVuln — 2026-12-11

The full report is [`openvuln-witness-node-2026-12-11.md`](openvuln-witness-node-2026-12-11.md).

| Key | Severity | Area | Status |
|---|---|---|---|
| `BUG-R2-S1-A1-H3` | High | Slice route memory amplification | Open |
| `BUG-R2-S1-A1-H1` | Medium | Pool proxy memory amplification | Open |
| `BUG-R2-S1-A1-H2` | Medium | Tip-read parse amplification | Open |
| `BUG-R2-S1-A5-H4` | Medium | Request-body chunk amplification | Open |
| `BUG-R2-S2-A4-H1` | Medium | Signing over an unauthenticated daemon channel | Open |

The high finding is the first fix: bound the retained transaction count and the aggregate slice budget. The four
medium findings should follow as separate changes with their own breaking-run or mutation proof.
