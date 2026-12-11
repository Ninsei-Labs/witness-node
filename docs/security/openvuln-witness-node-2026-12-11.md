# OpenVuln report — Ninsei-Labs/witness-node

## [high] Witness fixed-slice route /v1/witness/slice (readWitnessSlice assembly loop) uncontrolled resource consumption — 20 individually-capped 8 MiB daemon block answers retained per request plus whole-slice serialization, causing OOM kill and full-service denial of service
- key: `BUG-R2-S1-A1-H3`
- disclosure: owner_only
- cwe: CWE-400
- file: `src/witnessServer.mjs`

# Witness fixed-slice route /v1/witness/slice (readWitnessSlice assembly loop) uncontrolled resource consumption — 20 individually-capped 8 MiB daemon block answers retained per request plus whole-slice serialization, causing OOM kill and full-service denial of service

- **Project:** Ninsei-Labs/witness-node
- **Finding key:** BUG-R2-S1-A1-H3
- **CWE:** CWE-400
- **CVSS:** 7.5 (`CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H`)
- **EV priority:** P1
- **EV score:** 7
- **PoC status:** reproduced
- **EXP status:** confirmed
- **Affected versions:** 0.3.1..0.3.2 confirmed from the fix history: the per-answer 8 MiB daemon caps landed in 0.3.1 (PR #55) without any aggregate bound, and 0.3.2 is the audited release. The 20-block fan-out + whole-slice retention + whole-slice serialization design is present in all earlier releases as well (before 0.3.1 the daemon answers were not even byte-capped, which is strictly worse).

## Exploitability rationale

R:M — the attacker must control the daemon-side answers: be the daemon the witness reads (an operator pointed at a public/hostile node, or a compromised monerod) or sit on the path of the plain-HTTP witness→daemon hop (WITNESS_XMR_DAEMON=http://… in witness.env.example; remote daemons are a supported shape per src/witnessServer.mjs's own header comment). No witness-side privileges are needed. The anonymous-client side alone cannot trigger this finding — the client is only the trigger, and innocent swap-client traffic is a fully sufficient trigger (measured: three SDK clients' first requests OOM-killed the 1 GiB deployment with no attacker client at all). E:D — the vulnerable route is the service's flagship, default-on endpoint; every deployment of this service serves /v1/witness/slice, and the attack fits inside every limit of the documented nginx fronting (2 concurrent per IP, 0.4 r/s, 54-byte bodies; two source IPs or innocent-traffic overlap reach the deterministic 3-4-walk kill; the 2-walk single-IP shape is borderline at 99% of the limit and retryable at ~5 s per attempt). C:D — deterministic logic gap, no race or layout dependence: a valid-shaped 8 MiB get_block answer per height always passes every check and is always retained and re-serialized. I:D — denial of service: JSC heap exhaustion or container OOM kill, a restart→OOM crash loop under a persistent hostile daemon (15 kills in 155 s reproduced, 9 of them from innocent traffic alone after the attacker stopped; 9% business-level request success for swap clients), and event-loop stalls for all clients while the amplified slice is being assembled and serialized (/live p95 1,033 ms, max 5,007 ms vs 2 ms baseline).

## Code anchors

| File | Line | Function |
|---|---:|---|
| `src/witnessServer.mjs` | 366 | `createWitnessServer (slice route)` |
| `src/witnessServer.mjs` | 371 | `createWitnessServer (slice route)` |
| `src/witnessServer.mjs` | 215 | `send` |
| `src/witnessSlice.mjs` | 19 | `DAEMON_RESPONSE_LIMITS` |
| `src/witnessSlice.mjs` | 174 | `daemonJsonRpc` |
| `src/witnessSlice.mjs` | 300 | `readWitnessSlice` |
| `src/witnessSlice.mjs` | 309 | `readWitnessSlice` |
| `src/witnessSlice.mjs` | 256 | `txidsOf` |
| `src/witnessSlice.mjs` | 218 | `readGetBlockCompat` |

## Background

@ninsei-labs/witness-node is a small read-only HTTP service (Bun runtime, one container) that fronts a Monero daemon (monerod) for an atomic-swap arrival protocol. Swap clients ask it for a fixed 20-block "slice" of consecutive Monero blocks — identified by slice number rather than by height so the witness never learns which block an order's payout lands in — and receive each block's header plus the list of its transaction ids (txids); operators may additionally Ed25519-sign the slice as a checkpoint. The service's flagship route is POST /v1/witness/slice: one client request triggers one get_info (tip) read plus one get_block read per height in the slice (up to 20). The project maintains explicit resource-safety contracts around this: client request bodies are capped at 1 KiB, every daemon answer is byte-capped per read (8 MiB for JSON-RPC), daemon-backed request concurrency is capped at 4 (WITNESS_MAX_INFLIGHT), and the maintainers explicitly reduced the /get_transactions answer cap to 2 MiB in v0.3.2 because "the route keeps the answer in memory while it checks the daemon status and returns it, so a larger ceiling would exceed the test stand's 128 MiB per-witness container budget" (issue #69 / PR #71). Public witnesses run in 1 GiB containers, two per shared host. The witness→daemon hop is a trust boundary: the daemon URL is plain http:// by default, so a hostile or compromised daemon — or an on-path attacker on that hop — fully controls every answer the witness parses, which is precisely why the per-answer caps exist ("The client body limits do not protect the witness from a daemon that sends a huge pool or transaction answer", src/witnessSlice.mjs).

## Description

The per-answer byte caps do not bound per-request resident memory on the slice route. For one client POST the route (src/witnessServer.mjs:364-371) performs 21 daemon reads — one get_info plus up to 20 get_block calls — each individually capped at 8 MiB, and readWitnessSlice (src/witnessSlice.mjs:276-317) RETAINS every block's parsed and normalized txids array in its local blocks array for the whole walk and until the response is written: blocks.push({ height, hash, prev_hash, num_txes, txids }) at src/witnessSlice.mjs:309. Nothing bounds the txid count: num_txes is only checked to be a non-negative safe integer (src/witnessSlice.mjs:300-303), each txid only to be 64-hex (txidsOf, src/witnessSlice.mjs:256-270), and the txid list length only to EQUAL num_txes (src/witnessSlice.mjs:305-308) — shape and consistency, never a ceiling. The only quantitative limit on the txid count is the 8 MiB per-answer byte cap, which bounds a single answer (~125,200 txids at 67 bytes per txid in JSON) but never the 20-answer aggregate: no accumulator of total bytes or total txids exists anywhere on the path. At send time the entire assembled slice is serialized in one piece — res.end(JSON.stringify(body)) at src/witnessServer.mjs:215 — with no outgoing-response size cap, and the optional checkpoint signing (signWitnessSlice, src/witnessCheckpoint.mjs:61-76) only adds a shallow spread plus 20 leaf hashes, so it does not shrink the payload. The result is that a daemon-controlled input that passes every validation check still drives the process's live memory: 20 blocks × ~125,200 txids ≈ 2.5M txids per request, a retained live set of roughly 180-260 MB (≥72 bytes per 64-hex txid: character data plus array slot, before JavaScript string-object overhead; dynamically measured at 418 MiB retained / 175 bytes per txid on Bun 1.4.5), a ~167 MB serialized response string, and a same-order socket write buffer, all simultaneously live — a per-request peak of roughly 350-590 MB (dynamically measured at 711.9-904.3 MiB VmHWM across runs, 167,749,252-byte response, 2,503,660 txids, all validation checks passed). One such request, holding only one of the 4 in-flight slots, exceeds the project's own 128 MiB per-witness budget by ~3-4.6× (dynamically measured 5.6-7.1×), exceeds 50% of the 1 GiB public container (762.8 MiB / 74% measured for one request through the documented nginx fronting — a single request survives the 1 GiB shape), and the 1 GiB container is exceeded and killed by concurrent walks: two concurrent walks (the per-IP limit_conn 2 maximum of the reference fronting) graze the limit (survived at 1,015.8 MiB in one measured run, OOM-killed at 1,058.9 MiB in a second — each retry costs ~5 s), while three or more are deterministic kills (three innocent SDK clients' first requests OOM-killed the 1 GiB container 4.3 s after the business traffic began; two source IPs × 2 concurrent — every documented fronting limit respected — peaked at 1,046.7+ MiB and were OOM-killed with zero bytes served; 4 concurrent walks peaked at 2,990 MiB VmHWM and were OOM-killed under a 1 GiB cgroup limit 4.6 s into the walks with zero bytes served; a single request OOM-killed a 128 MiB-limited witness in 856 ms). Under the shipped restart: unless-stopped posture with the daemon still hostile, the kill becomes a sustained crash loop: 15 OOM kills in 155 s were reproduced, 9 of them after the attacker stopped sending anything (one kill per ~8-12 s driven by innocent business traffic alone), leaving the innocent swap clients a 9% slice-request success rate and /live p95 1,033 ms / max 5,007 ms between kills. The 8 s per-read timeout and 55 s slice deadline bound only time; the hostile daemon answers instantly. The exact-height get_block compatibility mode (readGetBlockCompat, src/witnessSlice.mjs:217-249, enabled only with WITNESS_ALLOW_GET_BLOCK=1) carries the same uncapped tx_hashes retention and whole-answer relay pattern as a secondary surface. This is the same defect class the project already fixed for /get_transactions in v0.3.2 (issue #69 / PR #71: a hostile daemon's oversized answer inflated RSS from 31 MiB to 456 MiB, fixed by a 2 MiB cap sized to the 128 MiB budget): the fix bounded one route's single answer and left the slice route's 20-answer fan-out, whole-slice retention, and whole-slice serialization unbounded.

## Attack

The attacker must control the answers the witness receives from its Monero daemon: either run the daemon the witness is pointed at (an operator configuration the documentation warns about — "use the operator's own daemon, not a public one" — but which the service explicitly supports, e.g. remote stagenet nodes), compromise the operator's monerod, or sit on the network path of the plain-HTTP witness→daemon hop. From that position the attack is one or a few anonymous requests: the attacker (or any client, innocent or colluding) sends 54-byte slice POSTs through the public fronting, the attacker's daemon replies to the tip read and all 20 block reads instantly with the amplified answers above, and the witness process accumulates hundreds of MB of live memory (retained txid object graph + serialized response + write buffer) before relaying a ~167 MB response. Measured against the documented production posture (the README reference nginx fronting, 1 GiB container, restart: unless-stopped), the attack passes the fronting unchanged: the per-IP limit_conn 2 admits the 2-concurrent shape (the third concurrent connection is refused 429), the per-IP 3 r/s rate limit never engages (the attack needs 0.4 r/s), the 4k body cap admits the request, and the 60 s proxy read timeout never fires (walks finish in ~3-5 s); two source IPs — or one attacker plus innocent client traffic, or three innocent swap clients with no attacker client at all — reach the 3+ concurrent walks that deterministically OOM-kill the container. Observable impact: RSS climbs past the container limit within seconds; the process is OOM-killed (with restart: unless-stopped in the reference compose file, it restarts into the same hostile daemon and is killed again — a sustained crash loop, reproduced at 15 kills in 155 s, of which 9 occurred after the attacker stopped sending anything, driven by the swap clients' own polling; between kills full garbage-collection cycles on the amplified live set stall the event loop for every client — /live p95 1,033 ms, max 5,007 ms — and every route — /live, /health, /info, the pool and transaction reads, not just the slice route — is lost for all clients while the process is down; the one client per kill window that does get an answer receives a 167 MB hostile slice it must still parse and scan. A 54-byte request also produces a ~3,100,000× response amplification through the operator's reverse proxy (~160 MB relayed per served request). On deployments that follow the shipped compose.yaml — which sets no memory limit — nothing bounds the process at all: two 54-byte requests drive 2.3 GiB resident, and the only boundary left is the host's kernel OOM killer choosing a victim across every co-located service.

### Payload

No malformed input is needed — every payload passes all validation. The attacker's daemon answers get_info with a synchronized, trusted, status-OK tip of the right nettype (e.g. height 3,400,000, top_block_hash any 64-hex), and answers every get_block for the requested 20-height range with a ~8 MiB body of the shape {"jsonrpc":"2.0","id":"witness","result":{"block_header":{"height":H, "hash":"<64 hex>","prev_hash":"<64 hex>","num_txes":125000},"tx_hashes":["<64 hex>" × ~125,000]}}. All fields satisfy the reader's checks (hash and prev_hash format, integer num_txes, per-txid 64-hex format, txid count equal to num_txes), and each answer is individually under the 8 MiB cap. The client side of the attack is a single well-formed 1 KiB POST {"version":1,"network":"…","grid":20,"slice":N} to /v1/witness/slice for any slice index whose start height is at or below the claimed tip.

## Data flow

### Step 1 — `src/witnessServer.mjs:364-366`

An anonymous client sends POST /v1/witness/slice with a 1 KiB body; parseWitnessSliceRequest accepts it (closed field set version/network/grid/slice, grid fixed to 20) and takeSlot() admits it as one of the 4 in-flight daemon-backed requests.

### Step 2 — `src/witnessServer.mjs:368 -> src/witnessSlice.mjs:185-206`

readDaemonTip issues the get_info read; the hostile daemon's answer (height, top_block_hash, synchronized, status OK, matching nettype) passes every readiness check, so the attacker controls the tip the walk is bounded by.

### Step 3 — `src/witnessServer.mjs:369-370 -> src/witnessSlice.mjs:293-294`

readWitnessSlice walks the slice's heights (at most 20, fixed by the grid) and issues one get_block JSON-RPC read per height; each answer is individually capped at 8 MiB (DAEMON_RESPONSE_LIMITS.json via daemonJsonRpc's default, src/witnessSlice.mjs:174) — a per-answer cap that is never summed across the walk.

### Step 4 — `src/witnessSlice.mjs:300-308`

Per-block validation is shape-only: num_txes must be a non-negative safe integer (no ceiling), each tx_hashes entry must be 64-hex (txidsOf, src/witnessSlice.mjs:256-270), and txids.length must equal num_txes (consistency, not a bound). An 8 MiB answer carrying ~125,200 well-formed txids passes every check.

### Step 5 — `src/witnessSlice.mjs:309`

blocks.push({ height, hash, prev_hash, num_txes, txids }) retains every block's normalized txid array in the slice object for the rest of the walk and until the response is fully written; no aggregate byte or txid accumulator exists in the function (src/witnessSlice.mjs:276-317). After 20 blocks ~2.5M txid strings (~180-260 MB live, unreachable by GC) are held by one request.

### Step 6 — `src/witnessServer.mjs:371 -> src/witnessServer.mjs:215`

send(200, slice) ends with res.end(JSON.stringify(body)): the whole slice — all 20 blocks' txids — is serialized into one ~167 MB string with no outgoing-response size cap, while the retained txid object graph is still live in send's closure and the runtime allocates a same-order write buffer; per-request live memory peaks at roughly 350-590 MB. Optional checkpoint signing (signWitnessSlice, src/witnessCheckpoint.mjs:61-76) adds only a shallow spread plus 20 leaf hashes and does not shrink the payload.

### Step 7 — `src/witnessServer.mjs:380-382 -> compose.yaml:27`

The slot is released only after the response is written; peak memory persists through the whole send. Under the documented 1 GiB container the allocation ends in an OOM kill, and with restart: unless-stopped a persistent hostile daemon turns it into a restart→OOM crash loop; up to 4 such walks (default WITNESS_MAX_INFLIGHT) are admitted concurrently.

### Step 8 — `src/witnessSlice.mjs:217-249`

Secondary surface, off by default: readGetBlockCompat (WITNESS_ALLOW_GET_BLOCK=1) applies the same uncapped tx_hashes normalization, retention and whole-answer relay to a single exact-height get_block answer, so the same fix must cover it.

## Fix / patch notes

diff --git a/src/witnessSlice.mjs b/src/witnessSlice.mjs
--- a/src/witnessSlice.mjs
+++ b/src/witnessSlice.mjs
@@ -15,3 +15,10 @@
 export const WITNESS_SLICE_BLOCKS = 20;

+// A PER-BLOCK TRANSACTION-COUNT CEILING. The slice walk retains every block's txids in memory until
+// the whole slice is serialized and written, so the per-answer byte caps alone do not bound one
+// request's memory: the count must stay inside what an honest Monero block can carry. 4096 is far
+// above the largest real Monero block and keeps a 20-block slice of txids well inside the
+// per-witness memory budget.
+export const MAX_BLOCK_TXES = 4096;
+
 // ROUTE-SPECIFIC CAPS ON DAEMON ANSWERS. The client body limits do not protect the witness from a daemon that
@@ -224,5 +231,9 @@ export async function readGetBlockCompat({
   const numTxes = header && Number(header.num_txes);
   if (!Number.isSafeInteger(numTxes) || numTxes < 0) {
     throw new WitnessSliceError("bad-daemon-answer", { why: "no-num-txes", height });
   }
+  if (numTxes > MAX_BLOCK_TXES) {
+    throw new WitnessSliceError("bad-daemon-answer", { why: "too-many-txes", height,
+      got: numTxes, limit: MAX_BLOCK_TXES });
+  }
   let txHashes = Array.isArray(block.tx_hashes) ? block.tx_hashes : null;
@@ -300,6 +311,10 @@ export async function readWitnessSlice({
     const numTxes = header && Number(header.num_txes);
     if (!Number.isSafeInteger(numTxes) || numTxes < 0) {
       throw new WitnessSliceError("bad-daemon-answer", { why: "no-num-txes", height });
     }
+    if (numTxes > MAX_BLOCK_TXES) {
+      throw new WitnessSliceError("bad-daemon-answer", { why: "too-many-txes", height,
+        got: numTxes, limit: MAX_BLOCK_TXES });
+    }
     const txids = txidsOf(block);
     if (txids.length !== numTxes) {

## References

- https://cwe.mitre.org/data/definitions/400.html
- https://cwe.mitre.org/data/definitions/770.html
- https://owasp.org/www-community/attacks/Resource_consumption

---

_Rendered from original VulnHunter / VulnForge `report.yaml` by OpenVuln._


## [medium] Witness daemon-pool proxy route (/get_transaction_pool_hashes, src/witnessServer.mjs): in-cap daemon answers are fully buffered, parsed and relayed with route-asymmetric caps, causing memory amplification that breaches the documented 128 MiB per-witness budget (kernel OOM kill and a restart-policy crash loop in that shape) and sustained all-route latency degradation inside the ~1 GiB public container
- key: `BUG-R2-S1-A1-H1`
- disclosure: owner_only
- cwe: CWE-400
- file: `src/witnessSlice.mjs`

# Witness daemon-pool proxy route (/get_transaction_pool_hashes, src/witnessServer.mjs): in-cap daemon answers are fully buffered, parsed and relayed with route-asymmetric caps, causing memory amplification that breaches the documented 128 MiB per-witness budget (kernel OOM kill and a restart-policy crash loop in that shape) and sustained all-route latency degradation inside the ~1 GiB public container

- **Project:** Ninsei-Labs/witness-node
- **Finding key:** BUG-R2-S1-A1-H1
- **CWE:** CWE-400
- **CVSS:** 5.9 (`CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:N/A:H`)
- **EV priority:** P2
- **EV score:** 6
- **PoC status:** reproduced
- **EXP status:** downgraded
- **Affected versions:** 0.3.1–0.3.2 (the 8 MiB pool cap plus whole-answer relay, confirmed by the 0.3.1/0.3.2 changelog and by the source at package version 0.3.2). Releases before 0.3.1 read daemon answers with no byte cap at all — the same amplification with an unbounded wire base.

## Exploitability rationale

R:M — the amplification payload must come from the configured Monero daemon: a hostile or compromised monerod, or an on-path attacker on the plain-HTTP witness→daemon hop (the daemon URL is http:// by default and daemonBaseUrl enforces no TLS/loopback). The request side is fully remote and unauthenticated (body must be {}), but the malicious answer content requires the upstream position, so the composite is a MITM/server-role premise, not a plain anonymous-client one. E:D — the pool route is on by default (allowPool = true; WITNESS_ALLOW_POOL=0 is opt-out), public, unauthenticated, uses the default 8 MiB cap and the default WITNESS_MAX_INFLIGHT=4; every default deployment is affected, and the EXP measured that the documented nginx front does not gate the trigger: limit_conn 2 caps one IP at 2 concurrent pool requests (which already exceed the 128 MiB budget), two IPs — or >=2 ordinary SDK clients polling the default-on route — drive all 4 shared slots with zero 429s, all per-IP limits respected. C:D — the amplification is deterministic given the answer shape (buffer→parse→relay logic, no race or heap-layout dependence), dynamically confirmed on Bun 1.4.5 against the real entry point (poc/) and re- confirmed end-to-end through the real documented nginx front with the two documented deployment shapes (exp/): 2 admitted dense answers peak the witness at 209-222 MiB, 4 at 263-269 MiB, one single request with a dense in-cap get_info tip at 203 MiB, a sustained 4-slot attack plateaus at 317-335 MiB. I:C — downgraded from I:D by the real-production impact assessment (exp_status: downgraded): the impact is availability only (no confidentiality or integrity impact; the operator key and all other state stay local), and the maximum demonstrable impact is shape-dependent. Under the documented 128 MiB per-witness budget the chain is total and fully dynamic: one anonymous IP through the documented front kernel-OOM-kills the process in ~1 s (2 admitted requests; e5b), and a sustained attack plus the documented restart: unless-stopped policy holds /live at 11.8% availability (9 kills in 60 s, docker-backoff crash loop, every route including the non-daemon /live and /health dead with the process) — but that is the test-stand/contract sizing, not the observed public deployment. Under the ~1 GiB public container the process does not die at any measured load (peak 317-335 MiB with zero cgroup memory-pressure events, including unlimited-rate direct exposure); the measured effect is sustained severe degradation — all-route latency inflates from ~1-6 ms to 400-1,900 ms for as long as the attack runs, the daemon-backed routes sit mostly at 503 busy, each admitted 2-byte request is answered with an 8 MiB attacker-chosen body, and the service fully self-recovers within <= 30 s of the attack stopping. Blast radius beyond the witness is contained by per-container limits (a sibling witness in its own ~1 GiB cgroup measured +2.8% peak, no latency change), and the documented compose.yaml sets no mem_limit, so unlimited deployments get a ~330 MiB/witness host draw rather than a hard bound. The premise (a hostile daemon) can already deny daemon-backed evidence by refusing to answer; this defect's increment is the death of the non-daemon routes, the crash-loop churn, the memory plateau, the response amplification, and the breach of the service's own stated 128 MiB bounded-memory contract under default settings — real, deterministic, availability-only, and degraded to I:C because the flagship production shape survives with recoverable degradation.

## Code anchors

| File | Line | Function |
|---|---:|---|
| `src/witnessSlice.mjs` | 22 | `DAEMON_RESPONSE_LIMITS (module scope)` |
| `src/witnessSlice.mjs` | 127 | `readBoundedBody` |
| `src/witnessSlice.mjs` | 135 | `readBoundedBody` |
| `src/witnessSlice.mjs` | 141 | `readBoundedBody` |
| `src/witnessSlice.mjs` | 161 | `request` |
| `src/witnessServer.mjs` | 110 | `createWitnessServer` |
| `src/witnessServer.mjs` | 112 | `createWitnessServer` |
| `src/witnessServer.mjs` | 215 | `send` |
| `src/witnessServer.mjs` | 275 | `takeSlot` |
| `src/witnessServer.mjs` | 315 | `createWitnessServer (pool route handler)` |
| `src/witnessServer.mjs` | 323 | `createWitnessServer (pool route handler)` |
| `src/witnessServer.mjs` | 324 | `createWitnessServer (pool route handler)` |
| `src/witnessServer.mjs` | 325 | `createWitnessServer (pool route handler)` |
| `src/witnessServer.mjs` | 331 | `createWitnessServer (pool route handler)` |
| `src/witnessServer.mjs` | 338 | `createWitnessServer (pool route handler)` |

## Background

witness-node is a read-only HTTP service (runtime Bun 1.4.5 / JavaScriptCore, image oven/bun:1.4.5-slim) that fronts exactly one configured Monero daemon for the Ninsei atomic-swap arrival protocol: swap clients ask it for fixed 20-block slices, transaction bodies, and the global transaction-pool hash list in order to decide whether a Monero payment arrived, without disclosing order-specific heights. The route at issue, POST /get_transaction_pool_hashes, is on by default (WITNESS_ALLOW_POOL=0 is the opt-out), is public and unauthenticated, and its request body must be exactly {}. Each call takes one of WITNESS_MAX_INFLIGHT (default 4) daemon-work slots, first reads the daemon tip via get_info, then reads the daemon's pool-hash answer under an 8 MiB byte cap (DAEMON_RESPONSE_LIMITS.pool) and relays it to the client. The daemon hop is plain HTTP and daemon answers are treated as untrusted input throughout the codebase — the byte caps exist specifically because "the bytes are buffered here before they are parsed or relayed" (src/witnessSlice.mjs:13-15). The service's own availability contract, stated in the 0.3.2 changelog and enforced by tools/check-witness-memory.mjs, is that one admitted read must keep the process inside a 128 MiB per-witness memory budget; the project's public deployment posture runs witnesses in ~1 GiB containers, two per shared host. That memory contract was applied to /get_transactions in v0.3.2 (issue #69 / PR #71: a 60 MiB answer took the process from 31 to 456 MiB RSS, so the transactions cap was cut to 2 MiB) — but the pool route kept the 8 MiB cap and the identical buffering pipeline.

## Description

The pool route's memory bound is asymmetric and insufficient: the byte cap bounds wire bytes, not the process's resident memory, and nothing bounds the amplified quantity. Per admitted request the pipeline materializes the answer at least 5-6 full sizes: (1) the chunk array accumulated by readBoundedBody (chunks.push at src/witnessSlice.mjs:127), (2) the merged copy (new Uint8Array(total) at :135), (3) the decoded string (new TextDecoder().decode(merged) at :141) — all alive or uncollected when (4) JSON.parse(await readBoundedBody(...)) at :161 builds the object graph, which happens before any field validation; then (5) JSON.stringify(body) in send() (src/witnessServer.mjs:215) and (6) the string→bytes conversion inside res.end() for the socket write, both while the parsed graph is still live. On top of the copies, the graph itself is an attacker-chosen expansion: the handler validates only untrusted (:328-330), status (:331-333) and tx_hashes (:334-337) — every other daemon field is never inspected — and then relays the whole answer with { ...answer, tx_hashes } (:338). Two answer shapes pass all validation while choosing the heap profile: a legit-shaped ~120k-entry 64-hex array (~1.5-2× heap expansion) and a dense-object filler such as {"status":"OK","tx_hashes":[], "pad":{"k1":0,"k2":0,...}} (~5-12× in JavaScriptCore dictionary-mode property tables), the latter being fully attacker-chosen precisely because extra fields are unvalidated and relayed. The route also parses a second 8 MiB-capped answer first (the get_info tip read at :324 uses the default json cap; a padded get_info passes readDaemonTip's named-field checks), whose garbage can overlap under GC lag. With the default WITNESS_MAX_INFLIGHT=4, four requests overlap their live sets by construction (each holds its slot across the whole daemon round trip). Calibrated by the project's own measurement of this identical pipeline (#69: 60 MiB answer → 7.1× RSS) and by dynamic POC + EXP measurement on Bun 1.4.5 (real entry point, default settings, see poc/ and exp/): one 8 MiB legit-shaped answer peaks at ~108 MiB (+71 MiB, 8.7×) and four concurrent ones at ~160 MiB (+124 MiB, matching the live-set estimate exactly); the dense shape (708k-property pad, wire-in-cap) drives a single request to ~157 MiB (+121 MiB) and four to ~234-269 MiB (263-269 MiB through the real documented nginx front); one single request whose in-cap get_info tip answer is also dense-padded (the route reads get_info first, fully parsed before readDaemonTip's named-field checks, extra fields unchecked) peaks at 203 MiB — 1.56× the documented budget from one request. Even the live set alone (4 × (graph + stringify string + write buffer)) exceeds the documented 128 MiB per-witness budget for the legit shape (measured +124 MiB net plus baseline), because the parsed graph is retained until after send() and cannot be collected while the answer is being relayed — the POC's stage attribution measured, per single dense answer, chunks +14.5 MiB, merge +8.2, decode +8.2 (buffering axis total 3.8× the wire), JSON.parse +65.8 (8.1×), JSON.stringify in send() +24.6. Against a 128 MiB cgroup limit the kernel OOM-kills the Bun process per burst — dynamically confirmed both directly (POC: SIGKILL with cgroup oom_kill=1 ~0.8 s into the default 4-slot burst, all routes dead) and through the documented nginx front with a single anonymous IP (EXP e5b: 2 requests admitted under the front's limit_conn 2, SIGKILL 966 ms into the burst), and with the documented restart: unless-stopped policy a sustained two-IP attack (all per-IP limits respected, zero 429s) holds /live at 11.8% availability — 9 kernel kills in 60 s with docker's doubling backoff (100 ms → 25.6 s), every route including the non-daemon /live, /health and /info dead with the process, self-recovery ~5 s after the attack stops. Against the ~1 GiB public container the process does not die at any measured load — a 60 s sustained attack (both through the documented front at front-respecting rates and directly at unlimited rate) plateaus the footprint at 317-335 MiB (8× idle) with zero cgroup memory-pressure events, while every route's latency inflates from ~1-6 ms to 400-596 ms average (max 1.9 s) for exactly as long as the attack runs, and the service fully self-recovers within <= 30 s (footprint back to ~52 MiB). The blast radius beyond the witness is contained by per-container limits (a sibling witness in its own ~1 GiB cgroup measured +2.8% peak with no latency change), but the documented compose.yaml sets no mem_limit at all, and the process carries no internal heap bound (witness-server.mjs sets no heap flags). The v0.3.2 fix's own reasoning — "The route keeps the answer in memory while it checks the daemon status and returns it, so a larger ceiling would exceed the test stand's 128 MiB per-witness container budget" (src/witnessSlice.mjs:23-25) — was applied only to the transactions route; the pool route kept 8 MiB, i.e. 4× the budget-fitting value for the same pipeline, and tools/check-witness-memory.mjs never exercises the pool route. Secondary effect: because extra fields are relayed whole, one ~1 KiB client request can be answered with an ~8 MiB body chosen by the hostile daemon — a client-facing response amplification through the proxy (mitigated by the documented per-client proxy rate limits; a real monerod pool answer is ~1 MiB, so the anonymous-client variant without a hostile daemon is not amplifying).

## Attack

Attacker: a hostile or compromised Monero daemon (the single configured WITNESS_XMR_DAEMON — e.g. a compromised monerod, a malicious stand-in, or an operator mistakenly pointed at a public node), or an on-path attacker between the witness and a remote plain-HTTP daemon (the daemon URL is http:// by default; daemonBaseUrl enforces neither TLS nor loopback). Entry: any anonymous client (or the attacker itself) sends concurrent POST /get_transaction_pool_hashes requests with body {} through the public reverse proxy; the route is on by default and takes up to 4 in-flight slots, and the documented nginx front does not gate the trigger (EXP, see exp/): limit_conn 2 caps one IP at 2 concurrent pool requests — which already exceeds the 128 MiB budget (169-222 MiB peak) — while two client addresses (or >=2 ordinary SDK clients polling the default-on route) drive all 4 shared slots with every per-IP limit respected and zero 429s. Prerequisites: control over daemon answers on the plain-HTTP hop; no authentication, no user interaction, default configuration. Observable impact (dynamically confirmed on the real entry point and, for the EXP, through the real documented nginx front, see poc/ and exp/): per burst, the witness's resident memory jumps from its ~39 MiB baseline to above the documented 128 MiB per-witness budget with a single in-cap dense answer (~157 MiB; ~203 MiB when the route's own in-cap get_info tip answer is dense-padded too) and further under concurrency (~160 MiB legit-shaped 4-way, ~234-269 MiB dense 4-way, ~317-335 MiB sustained plateau, an unauthenticated 2-byte request answered by an ~8 MiB attacker-chosen body). Under a 128 MiB container limit (the documented per-witness budget shape) the process is OOM-killed in ~1 s from a single IP through the documented front (all routes including /live and /health die with it), and with the documented restart: unless-stopped policy a sustained attack turns that into a crash loop that holds /live at 11.8% availability (9 kernel kills per 60 s, docker's doubling backoff), with self-recovery ~5 s after the attack stops. Under the ~1 GiB public container there is no kill at any measured load (sustained plateau 317-335 MiB, zero cgroup pressure events, including unlimited-rate direct exposure); the effect is sustained severe degradation — every route's latency inflates from ~1-6 ms to 400-596 ms average (max 1.9 s) for as long as the attack runs, and the service self-recovers within <= 30 s. The impact class is availability of arrival-evidence for the swap protocol — the same failure class the project's own issue #69 / PR #71 fixed for the transactions route, but shape-dependent in depth: total service loss under the documented budget, recoverable degradation under the public container. An attacker who already controls the daemon can also deny evidence by simply not answering; this defect adds process-level death of every route (not just daemon-backed 503s), crash-loop churn, latency starvation of the non-daemon routes, a ~330 MiB per-witness host draw (the documented compose.yaml sets no mem_limit; per-container limits otherwise contain the blast radius to the attacked witness), and breach of the service's own stated "stay bounded / last line of defense" contract under default settings.

### Payload

The malicious content is the daemon's HTTP answer to POST /get_transaction_pool_hashes (and, secondarily, to the get_info tip read), delivered as JSON under 8 MiB of wire bytes. Shape A (legit-shaped, at the cap): {"status":"OK","tx_hashes":["<64-hex>" × ~120k]} — passes all validation, ~1.5-2× parse expansion, ~56 MiB per request. Shape B (dense filler): {"status":"OK", "tx_hashes":[],"pad":{"k1":0,"k2":0,...}} filling the body to ~8 MiB with ~1M tiny properties — passes validation identically (pad is never checked), ~5-12× parse expansion, ~80-115 MiB per request, and the whole pad is relayed in the 200 response. The tip-read answer can carry the same dense filler behind the named get_info fields (height, top_block_hash, synchronized, status, nettype) and still pass readDaemonTip. The trigger side is 4+ concurrent POST /get_transaction_pool_hashes requests with body {} — unauthenticated, default-on, through the public proxy.

## Data flow

### Step 1 — `src/witnessServer.mjs:315-322`

An anonymous client POSTs /get_transaction_pool_hashes with body {}; the route is enabled by default (allowPool, :112) and the request body is checked to be exactly {}.

### Step 2 — `src/witnessServer.mjs:323`

takeSlot() admits the request into one of the WITNESS_MAX_INFLIGHT=4 daemon-work slots (default at :110); four such requests run concurrently in the same process.

### Step 3 — `src/witnessServer.mjs:324 → src/witnessSlice.mjs:161, 174-183, 185-206`

readDaemonTip issues get_info under the default json cap of 8 MiB; the attacker-controlled answer is fully buffered and JSON.parsed before the named-field state checks, so a dense 8 MiB get_info passes validation while its parse expansion is already resident.

### Step 4 — `src/witnessServer.mjs:325 → src/witnessSlice.mjs:95-142`

daemonDirect reads the pool answer under DAEMON_RESPONSE_LIMITS.pool = 8 MiB (src/witnessSlice.mjs:22); readBoundedBody enforces the wire cap but materializes the body three times — chunks array (:127), merged Uint8Array (:135), decoded string (:141).

### Step 5 — `src/witnessSlice.mjs:161`

request() runs JSON.parse on the whole decoded string: the attacker-chosen object graph is built (1.5-2× for a hex array, 5-12× for a dense object in the JSC heap) before any field validation exists.

### Step 6 — `src/witnessServer.mjs:328-337`

Validation inspects only untrusted, status and tx_hashes — every other daemon field (e.g. a dense pad object) passes unchecked; the parsed graph stays live across the whole handler.

### Step 7 — `src/witnessServer.mjs:338`

The response body is { ...answer, tx_hashes: poolHashes }: the daemon's extra fields are spread into the client response, so the attacker's parse-expansion shape is also the relay shape (secondary response amplification).

### Step 8 — `src/witnessServer.mjs:203-215`

send() runs JSON.stringify(body) (:215) and res.end() converts the string to socket bytes — two further full-size materializations while the object graph is still live; per-request live set ≈ 71 MiB (legit shape) to ~121 MiB (dense shape) above baseline (POC-measured), ×4 concurrent slots.

### Step 9 — `src/witnessServer.mjs:381 (finally)`

The slot is released only after the response is written, so four requests hold four amplified live sets simultaneously; no heap or total-memory bound exists anywhere in the process (witness-server.mjs sets no heap flags; compose.yaml sets no mem_limit).

### Step 10 — `deployment budget (README 0.3.2 changelog; tools/check-witness-memory.mjs BUDGET_KB; EXP through the documented nginx front)`

The aggregate (~160 MiB legit-shaped 4-way, ~234-269 MiB dense 4-way, ~157 MiB single dense, ~203 MiB single with a dense tip — POC/EXP-measured) exceeds the project's own documented 128 MiB per-witness budget with default settings: under the budget shape the kernel OOM-kills the process in ~1 s from a single IP through the documented front, and with the documented restart: unless-stopped policy a sustained attack holds /live at 11.8% availability (9 kills/60 s, backoff doubling, self-recovery ~5 s after the attack stops) — loss of the arrival-evidence service while attacked. Under the ~1 GiB public container there is no kill at any measured load: the footprint plateaus at 317-335 MiB and the damage is sustained all-route latency degradation (400-596 ms average, 1.9 s max vs 1-6 ms idle) with full self-recovery <= 30 s after the attack stops.

## Fix / patch notes

diff --git a/src/witnessSlice.mjs b/src/witnessSlice.mjs
--- a/src/witnessSlice.mjs
+++ b/src/witnessSlice.mjs
@@ -19,9 +19,11 @@
 export const DAEMON_RESPONSE_LIMITS = Object.freeze({
   json: 8 * 1024 * 1024,
-  // A busy mainnet pool can exceed 15k hashes (~1 MiB); 8 MiB leaves room for 120k.
-  pool: 8 * 1024 * 1024,
+  // A busy mainnet pool can exceed 15k hashes (~1 MiB); 2 MiB still leaves room for ~30k. The pool
+  // route buffers, parses and relays the whole answer (and reads a tip first), so a larger ceiling
+  // would exceed the test stand's 128 MiB per-witness budget under the default 4-way in-flight
+  // ceiling — the same rule the transactions cap follows.
+  pool: 2 * 1024 * 1024,
   // A 100-tx SDK batch with a 2 MiB answer is the supported transaction read. The route keeps the answer in
   // memory while it checks the daemon status and returns it, so a larger ceiling would exceed the test stand's
   // 128 MiB per-witness container budget. The SDK splits a larger block into batches of at most 100.
diff --git a/src/witnessServer.mjs b/src/witnessServer.mjs
--- a/src/witnessServer.mjs
+++ b/src/witnessServer.mjs
@@ -333,7 +333,9 @@ export function createWitnessServer({
         }
         const poolHashes = answer.tx_hashes === undefined ? [] : answer.tx_hashes;
         if (!Array.isArray(poolHashes) || poolHashes.some((txid) => !HEX64.test(String(txid || "").replace(/^0x/, "")))) {
           throw new WitnessSliceError("bad-daemon-answer", { why: "bad-pool-hashes" });
         }
-        return send(200, { ...answer, tx_hashes: poolHashes });
+        // ONLY THE FIELDS THE POOL ANSWER PROMISES. Extra daemon fields are attacker-chosen parse and
+        // relay amplification; a real monerod pool answer is {status, tx_hashes}.
+        return send(200, { status: String(answer.status), tx_hashes: poolHashes });
       }

Patch notes: the cap cut mirrors the rule the project itself adopted for the transactions route
(same pipeline, same 128 MiB budget) — an operator needing more than ~30k pool-hash headroom must
pair a higher cap with a lower WITNESS_MAX_INFLIGHT or a streaming/validated relay. The relay
allowlist keeps the documented contract (a real monerod pool answer is {status, tx_hashes}; the
project's interop and regtest checks assert only tx_hashes) and removes the extra-field parse and
response amplification. tools/check-witness-memory.mjs should additionally cover the pool route
(8 MiB answers, 4 overlapping requests) so the budget stays enforced for both proxy routes.

## References

- https://cwe.mitre.org/data/definitions/400.html
- https://cwe.mitre.org/data/definitions/770.html
- https://owasp.org/www-community/vulnerabilities/Uncontrolled_Resource_Consumption
- https://www.getmonero.org/resources/developer-guides/daemon-rpc.html#get_transaction_pool_hashes

---

_Rendered from original VulnHunter / VulnForge `report.yaml` by OpenVuln._


## [medium] Daemon tip-read path (readDaemonTip / request, src/witnessSlice.mjs) unbounded whole-answer JSON.parse of get_info responses causes memory-amplification denial of service
- key: `BUG-R2-S1-A1-H2`
- disclosure: owner_only
- cwe: CWE-400
- file: `src/witnessSlice.mjs`

# Daemon tip-read path (readDaemonTip / request, src/witnessSlice.mjs) unbounded whole-answer JSON.parse of get_info responses causes memory-amplification denial of service

- **Project:** Ninsei-Labs/witness-node
- **Finding key:** BUG-R2-S1-A1-H2
- **CWE:** CWE-400
- **CVSS:** 6.5 (`CVSS:3.1/AV:A/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H`)
- **EV priority:** P1
- **EV score:** 6
- **PoC status:** reproduced
- **EXP status:** confirmed
- **Affected versions:** v0.3.1..v0.3.2 (audited slice v0.3.2; the 8 MiB JSON answer cap dates to v0.3.1 and the v0.3.2 memory fix (#71) lowered only the transactions route; the whole-answer parse predates the caps, so earlier versions are likely affected too)

## Exploitability rationale

R:M — the attacker must hold the daemon server role (a hostile or compromised monerod) or an on-path position on the plain-HTTP witness→daemon hop; in the documented deployment the daemon is loopback or private-network, so this is an adjacent/role premise, not arbitrary internet reach. E:D — the vulnerable read is the mandatory prefix of every daemon-backed route (/json_rpc get_info, pool, slice) plus the default-on /health readiness probe; nothing must be enabled and the 8 MiB JSON cap is the shipped default. C:F — the per-read cost is deterministic (JSON.parse must materialize the whole attacker-chosen graph before any field is read, and the cost is paid even by answers that subsequently fail validation), but the aggregate peak depends on runtime GC behavior and on at least two overlapping requests, which ride on ordinary client traffic; conditions are attacker-controllable with no crafted memory layout. Dynamically reproduced on the pinned runtime (oven/bun:1.4.5-slim image built from the project Dockerfile, real witness-server.mjs entry point, local fake monerod for the hostile-upstream premise): one 8 MiB dense get_info answer peaks the witness at 157-160 MB (measured 14.7x whole-answer expansion; 19.9x with a nested tiny-object filler; flat/garbage fillers of the same byte size peak at 79.5/70.9 MB, isolating the parse-graph axis), 4 default-slot reads peak at 264-344 MB, 4 slots plus the slotless /health probe at 277-353 MB (246 MB under a 1 GiB cgroup), and 4 overlapping reads OOM-kill a 128 MiB container (exit 137, docker events "container oom"; restart: unless-stopped turns the kill into a crash loop, RestartCount 1 observed). The production-shape EXP confirmed the full chain in all three documented postures: 128 MiB → a sustained crash loop (11 OOM kills in a 150 s attack window under natural anonymous traffic, Docker backoff doubling to its 60 s cap, 0/1367 successful client requests, orchestrator-visible as unhealthy); compose-default no-limit and the 1 GiB public container → sustained ~1000×+ degradation of every daemon-backed route while every shipped operator signal stayed green (/health 200 "ready" on 70/70 and 71/71 scrapes, /metrics health_up 1 with normal gauges, Docker HEALTHCHECK healthy on 147/147 polls — the desensitization axis is real and by construction, since the dense answer's tip fields pass the readiness probe); attacker cost 2.8-11 MB/s; recovery 2.2-3.3 s (33 s in the crash-loop shape, dominated by Docker restart backoff). One secondary claim was refuted and corrected: the co-located second witness on a shared 1 GiB (and a tighter 512 MiB) parent cgroup measured no client-visible degradation (p95 3-4 ms, 1902/1902 OK, 0 parent oom events), so there is no demonstrated scope change beyond the attacked component (S:U). I:D — the impact is denial of service of the witness availability (OOM kill / crash loop / GC thrash), no execution or disclosure. EV 6 → P1.

## Code anchors

| File | Line | Function |
|---|---:|---|
| `src/witnessSlice.mjs` | 19 | `—` |
| `src/witnessSlice.mjs` | 95 | `readBoundedBody` |
| `src/witnessSlice.mjs` | 127 | `readBoundedBody` |
| `src/witnessSlice.mjs` | 135 | `readBoundedBody` |
| `src/witnessSlice.mjs` | 141 | `readBoundedBody` |
| `src/witnessSlice.mjs` | 161 | `request` |
| `src/witnessSlice.mjs` | 174 | `daemonJsonRpc` |
| `src/witnessSlice.mjs` | 186 | `readDaemonTip` |
| `src/witnessServer.mjs` | 110 | `—` |
| `src/witnessServer.mjs` | 140 | `checkHealth` |
| `src/witnessServer.mjs` | 242 | `—` |
| `src/witnessServer.mjs` | 303 | `takeSlot` |
| `src/witnessServer.mjs` | 304 | `—` |
| `src/witnessServer.mjs` | 324 | `—` |
| `src/witnessServer.mjs` | 368 | `—` |

## Background

@ninsei-labs/witness-node (v0.3.2) is a small read-only Monero "witness" service: swap clients ask it for fixed 20-block slices and two auxiliary daemon reads so they can decide whether a Monero payment arrived without telling a public node which exact height they care about. The service sits between two trust boundaries: anonymous HTTP clients on one side, and the operator's monerod on the other, reached over plain http:// by default (witness.env.example). Before answering almost anything — POST /json_rpc {"method":"get_info"}, the transaction-pool route, the slice route, and the /health and /metrics readiness probe — the witness performs a "tip read": a get_info JSON-RPC call whose answer is validated (height, top_block_hash, synchronized, busy, busy_syncing, untrusted, status, nettype) and reduced to 4 small fields. The project's own contract is that daemon answers are untrusted input that must stay bounded: answers are byte-capped (DAEMON_RESPONSE_LIMITS, 8 MiB for JSON), and the maintainers' history (issue #69 / PR #71, v0.3.2) treats memory amplification of daemon answers as a fix-worthy availability bug, with a documented 128 MiB per-witness budget used as the design bar ("a larger ceiling would exceed the test stand's 128 MiB per-witness container budget"). #71, however, bounded only the transactions route; the get_info read still parses the whole 8 MiB-capped answer to extract seven scalars.

## Description

request() (src/witnessSlice.mjs:144-172) implements a parse-then-validate contract for every daemon JSON read: JSON.parse(await readBoundedBody(response, limitBytes)) at :161 runs before any field check. readBoundedBody (:95-142) accepts any answer up to 8 MiB (declared content-length early check at :96-101; chunked answers counted only as they stream at :117-123) and materializes the full body at least three times: the chunks[] array of stream buffers (:127), the merged Uint8Array (:135), and the decoded JS string (:141). JSON.parse then builds a fourth, shape-dependent materialization. readDaemonTip (:185-206) passes no limitBytes override to daemonJsonRpc (:174), so the default json cap (8 MiB) applies, and only after the whole graph exists does it read seven scalar fields; all refusals (no-height, no-top-hash, not-synchronized, rpc-error, bad-json) fire after the buffering and parse cost is already paid. A hostile daemon controls the entire answer body, and a dense-object filler coexists with perfectly valid tip fields, so the parse-expansion shape is fully attacker-chosen even on answers the witness accepts: measured on the pinned runtime, ~9 wire bytes per tiny property ("k1":0,) packs 937,364 properties into an 8 MiB answer, and the parse adds ~80-86 MiB of JSC heap on top of the three ~8 MiB buffer copies (measured: 160.1 MB peak VmHWM vs 39.7 MB idle for one accepted 7.99 MiB dense answer; a flat-string filler of the same byte size peaks at 79.5 MB and a non-JSON body at 70.9 MB, so the dense-graph axis alone is ~77-86 MiB), i.e. a measured 14.7x whole-answer expansion (19.9x with nested tiny objects; the original 6-9x estimate was conservative). Per read, buffers+string+graph (~120 MiB of live delta) are unavoidably live during the parse. The same project measured ≈7.6x (31 → 456 MiB RSS) for a 60 MiB answer through this exact buffering pipeline on the same runtime (Bun 1.4.5 / JavaScriptCore), so the measured expansion sits above the calibrated reference, not below it. Concurrency: POST /json_rpc {"method":"get_info"} is the default-allowed, anonymous method with a 1 KiB body, and the default in-flight ceiling (WITNESS_MAX_INFLIGHT=4) admits 4 concurrent tip reads; the /health readiness probe (checkHealth, src/witnessServer.mjs:140-160) runs readDaemonTip outside the slot ceiling (single-flight + 5 s TTL bound it to one concurrent probe), adding a 5th concurrent 8 MiB parse triggerable by anonymous /health scrapes; the pool route (:323-324) and slice route (:366-368) pay the same tip-read prefix. Measured: a single dense read already crosses the project's documented 128 MiB per-witness budget on VmHWM (134-160 MB; two overlapping reads 155-217 MB), although a hard 128 MiB cgroup survives up to ~3 overlapping reads by reclaiming file pages — 4 overlapping reads OOM-kill it (exit 137, reproduced with the compose restart policy showing the crash loop); the 4-slot + /health wave peaks at 277-353 MB unlimited (246 MB under a 1 GiB cgroup) and sustained 3-wave pressure at 292 MB against the 1 GiB shared-host posture documented with #69 (two witnesses per host), with per-request latency degrading from 10 ms to 1.4-4.5 s. The relayed /json_rpc result is 4 fresh literals, so no legitimate traffic ever needs a get_info body above a few KiB (real monerod get_info answers are ~2-4 KiB): the amplified cost is pure loss. Failure mode: witness process OOM kill (restart: unless-stopped makes it a crash loop) or sustained GC thrash, i.e. loss of arrival-evidence availability — the exact impact class the project itself accepted for #69 ("If memory pressure takes either required witness offline, swaps wait for arrival evidence until it can answer again").

## Attack

Attacker: a hostile or compromised monerod, or an on-path attacker between the witness and its plain-HTTP daemon URL (both are the project's documented threat premise for daemon answers; the deployment notes say the daemon is the operator's own, loopback or private-network). Entry points: every daemon-backed route triggers the read — an anonymous client POSTing {"method":"get_info"} to /json_rpc (4 concurrent by default), normal pool/slice client traffic, and anonymous GET /health scrapes that start the probe outside the in-flight ceiling. Preconditions: the attacker controls daemon answer bytes (its position or the daemon's compromise provides that); at least two reads must overlap to cross the 128 MiB per-witness budget on VmHWM (measured: one read already reaches 134-160 MB, two reach 155-217 MB, and the hard cgroup kill was observed from 4 overlapping reads), which ordinary traffic plus routine health polls provide and which the attacker aligns by simply answering all pending requests with the dense body (it controls answer timing up to the 8 s per-read timeout). Observable impact (production-shape EXP, all three documented postures): the witness process's resident memory climbs from ~40-55 MiB idle to 233-425 MiB sustained (320 MiB under a 1 GiB cgroup). Under the documented 128 MiB per-witness budget the process is kernel-OOM-killed on the first overlapping wave and kept in a sustained crash loop (11 oom/die events in a 150 s window under restart: unless-stopped, Docker restart backoff doubling to its 60 s cap because every revival is killed within ~1-2 s, 0/1367 successful client requests; the orchestrator sees the container as unhealthy, 130/145 polls). Under the compose-default no-limit and the 1 GiB public-container postures the process survives in sustained GC thrash — every daemon-backed route degrades ~1000×+ (get_info p50 3 ms → 3.1 s, slice 20 ms → 9.6 s, ~10% 503 busy) while every shipped operator signal stays green: /health answers 200 "ready" on 70/70 and 71/71 scrapes (the dense answer's valid tip fields pass the readiness probe by construction), /metrics shows up 1 / health_up 1 with normal inflight gauges, and the Docker HEALTHCHECK (on /live) reports healthy on 147/147 polls — the degradation shape is invisible to the shipped monitoring. Recovery after the attacker stops is 2.2-3.3 s in the surviving shapes and 33 s in the crash-loop shape (dominated by Docker's restart backoff, not the service). Correction from the shared-host measurement: the co-located second witness on a shared 1 GiB host (and a deliberately tighter 512 MiB shared parent cgroup) measured no client-visible degradation during the entire attack on its neighbor (p95 3-4 ms across 1902/1902 requests, 0 parent-cgroup oom events) — the attack consumes up to ~40% of a 1 GiB shared host's budget (pressuring page cache and unrelated services) without measurably degrading the neighbor witness, so the earlier "spills onto the co-located second witness" wording is downgraded to that measured statement. Clients see slow or failed arrival evidence for the duration; the impact is availability, not confidentiality or integrity (the amplified content is never relayed: the get_info result is rebuilt from 4 fresh literals and refusals carry only error codes).

### Payload

The malicious input is a daemon HTTP answer, not a client request: the daemon (or an on-path attacker on the plain-HTTP witness→daemon hop) replies to the witness's get_info JSON-RPC call with a 200 OK body of the shape {"jsonrpc":"2.0","id":"witness","result":{"height":12345, "top_block_hash":"<64 hex>","synchronized":true,"busy":false,"status":"OK", "nettype":"stagenet","pad":{"k1":0,"k2":0,...}}} filled to just under 8 MiB with tiny properties (~1.2M entries). The tip fields are perfectly valid, so the witness's own validation passes; the dense "pad" object is never inspected (only 7 named fields are read). Variants that keep the amplification but guarantee refusal (bad height, rpc-error, or even a body that fails JSON.parse after full buffering) cost the same, since the parse precedes every check. Bun's fetch advertises Accept-Encoding and auto-decodes (measured: a gzip -6 delivery crosses the wire as 2.03 MiB for the 8 MiB body and the witness still buffers and parses the full answer — ~58x wire-to-memory), so the 8 MiB body can be delivered compressed on the wire if the attacker cares about its own bandwidth.

## Data flow

### Step 1 — `src/witnessServer.mjs:284-304`

Anonymous POST /json_rpc with {"method":"get_info"} (default-allowed method, 1 KiB body) passes readJson and takeSlot (:303) — up to WITNESS_MAX_INFLIGHT=4 concurrent — then calls readDaemonTip (:304); GET /health (:239-248) calls checkHealth's probe (:145) with no slot, adding a 5th concurrent tip read.

### Step 2 — `src/witnessSlice.mjs:186`

readDaemonTip calls daemonJsonRpc(daemonUrl, "get_info", ...) with no limitBytes argument, so the default DAEMON_RESPONSE_LIMITS.json cap of 8 MiB applies to the whole answer.

### Step 3 — `src/witnessSlice.mjs:95-142`

readBoundedBody accepts the attacker's answer up to 8 MiB (content-length early check :96-101; chunked byte counting :117-123) and materializes the entire body: chunks.push(value) (:127), merged new Uint8Array(total) (:135), decoded string via TextDecoder (:141).

### Step 4 — `src/witnessSlice.mjs:161`

request() runs JSON.parse on the entire decoded body before any field validation; a dense-object filler (937,364 tiny properties in a 7.99 MiB answer) was measured to expand the witness from 39.7 MB idle to 160.1 MB peak VmHWM (14.7x whole-answer expansion; the object-graph axis alone is ~77-86 MiB, isolated by flat-string and non-JSON fillers of the same size peaking at 79.5/70.9 MB).

### Step 5 — `src/witnessSlice.mjs:174-206`

Only after the parse does daemonJsonRpc check answer.result and readDaemonTip read the 7 needed scalars; every refusal (no-height :188-190, not-synchronized :196-203, rpc-error/bad-json :161-166) fires after the cost was already paid — parse-then-refuse.

### Step 6 — `src/witnessServer.mjs:310-312`

The relayed /json_rpc result is 4 fresh literals, so the parsed graph is pure garbage; with 4 slotted reads plus the health probe, up to 5 concurrent parses were measured peaking at 277-353 MiB (unlimited) against the documented 128 MiB per-witness budget (a single read reaches 134-160 MB; two reach 155-217 MB), causing GC thrash (10 ms -> 1.4-4.5 s per read) or, under a hard 128 MiB cgroup, OOM kill of the witness process (exit 137, reproduced; crash loop under restart: unless-stopped).

## Fix / patch notes

diff --git a/src/witnessSlice.mjs b/src/witnessSlice.mjs
--- a/src/witnessSlice.mjs
+++ b/src/witnessSlice.mjs
@@ -18,6 +18,11 @@
 // sends a huge pool or transaction answer: the bytes are buffered here before they are parsed or relayed.
 export const DAEMON_RESPONSE_LIMITS = Object.freeze({
   json: 8 * 1024 * 1024,
+  // A real `get_info` answer is a few KiB of scalars and the tip read consumes seven of them. The
+  // 8 MiB json ceiling stays for `get_block`; `get_info` gets its own cap so a hostile daemon
+  // cannot turn every tip read into an 8 MiB buffered body plus a parse-expanded object graph.
+  // The over-cap refusal is the same `response-too-large` answer as any other route.
+  tip: 64 * 1024,
   // A busy mainnet pool can exceed 15k hashes (~1 MiB); 8 MiB leaves room for 120k.
   pool: 8 * 1024 * 1024,
   // A 100-tx SDK batch with a 2 MiB answer is the supported transaction read. The route keeps the answer in
@@ -183,7 +188,7 @@
  * read. `height` is the next block monerod will mine; the reachable top is one lower.
  */
 export async function readDaemonTip({ daemonUrl, network, fetchImpl = globalThis.fetch, timeoutMs = 8000, signal = null } = {}) {
-  const info = await daemonJsonRpc(daemonUrl, "get_info", {}, fetchImpl, timeoutMs, signal);
+  const info = await daemonJsonRpc(daemonUrl, "get_info", {}, fetchImpl, timeoutMs, signal, DAEMON_RESPONSE_LIMITS.tip);
   const height = Number(info && info.height);
   if (!Number.isSafeInteger(height) || height < 0) {
     throw new WitnessSliceError("bad-daemon-answer", { why: "no-height" });
diff --git a/docs/RPC.md b/docs/RPC.md
--- a/docs/RPC.md
+++ b/docs/RPC.md
@@ -87,6 +87,7 @@
 | `/get_transactions` request body | 512 KiB |
 | `txs_hashes` entries | 100 |
 | daemon JSON, including `get_info` and `get_block` | 8 MiB |
+| daemon `get_info` (tip read) answer | 64 KiB |
 | daemon pool answer | 8 MiB |
 | daemon transactions answer | 2 MiB |

## References

- https://cwe.mitre.org/data/definitions/400.html
- https://cwe.mitre.org/data/definitions/770.html
- https://cheatsheetseries.owasp.org/cheatsheets/Denial_of_Service_Prevention_Cheat_Sheet.html

---

_Rendered from original VulnHunter / VulnForge `report.yaml` by OpenVuln._


## [medium] Witness client request-body reader (readBody, src/witnessServer.mjs) bounds only body bytes, not the number of delivered chunks — on the pinned runtime (Bun 1.4.5) the request side emits one `data` event per chunk frame at any delivery rate (measured: 500,000 one-byte frames in a single bulk write → 500,000 one-byte events; aggregate-measured ~130 MB of live heap per 512 KiB one-byte-framed body unclamped), so in the direct-exposure posture (mis-published port — one flag from the documented compose loopback publish — or the documented private-network publish) the N-socket aggregate is a metric-invisible OOM crash loop — POC-measured: 3 concurrent bodies kill the 128 MiB test-stand budget deterministically in ~2.8 s (9/9), and ~30 staggered bodies (4/4, 8–35 s) or ~22 bodies sustained ~2.4 min (16.9 Mbps, cgroup 100.01% of memory.max) cross the 1 GiB public-container budget — EXP-measured posture gate: the documented buffered front is a complete mitigation (the attack never reaches readBody in any shape; 16 concurrent completed bodies cost 38.7% of the smallest budget), and every request-body-streaming front measured (nginx proxy_request_buffering off, HAProxy 3.0.31 default HTTP mode) re-chunks or throttles the framing so no kill occurs at either budget (paced 1:1 survival at ≤7.7k frames/s self-throttles into a GC-saturation plateau at ~53% of the 128 MiB cgroup / 7% of 1 GiB with /live fully responsive; HAProxy re-chunks even paced delivery at ~2.7 KB) — mis-publish-conditional availability kill, EXP-downgraded P1→P2 (supersedes the risk-graded BUG-R2-S1-A5-H3, whose paced-dribble economics and indefinite-retention premise are corrected here)
- key: `BUG-R2-S1-A5-H4`
- disclosure: owner_only
- cwe: CWE-400
- file: `src/witnessServer.mjs`

# Witness client request-body reader (readBody, src/witnessServer.mjs) bounds only body bytes, not the number of delivered chunks — on the pinned runtime (Bun 1.4.5) the request side emits one `data` event per chunk frame at any delivery rate (measured: 500,000 one-byte frames in a single bulk write → 500,000 one-byte events; aggregate-measured ~130 MB of live heap per 512 KiB one-byte-framed body unclamped), so in the direct-exposure posture (mis-published port — one flag from the documented compose loopback publish — or the documented private-network publish) the N-socket aggregate is a metric-invisible OOM crash loop — POC-measured: 3 concurrent bodies kill the 128 MiB test-stand budget deterministically in ~2.8 s (9/9), and ~30 staggered bodies (4/4, 8–35 s) or ~22 bodies sustained ~2.4 min (16.9 Mbps, cgroup 100.01% of memory.max) cross the 1 GiB public-container budget — EXP-measured posture gate: the documented buffered front is a complete mitigation (the attack never reaches readBody in any shape; 16 concurrent completed bodies cost 38.7% of the smallest budget), and every request-body-streaming front measured (nginx proxy_request_buffering off, HAProxy 3.0.31 default HTTP mode) re-chunks or throttles the framing so no kill occurs at either budget (paced 1:1 survival at ≤7.7k frames/s self-throttles into a GC-saturation plateau at ~53% of the 128 MiB cgroup / 7% of 1 GiB with /live fully responsive; HAProxy re-chunks even paced delivery at ~2.7 KB) — mis-publish-conditional availability kill, EXP-downgraded P1→P2 (supersedes the risk-graded BUG-R2-S1-A5-H3, whose paced-dribble economics and indefinite-retention premise are corrected here)

- **Project:** Ninsei-Labs/witness-node
- **Finding key:** BUG-R2-S1-A5-H4
- **CWE:** CWE-400
- **CVSS:** 5.9 (`CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:N/A:H`)
- **EV priority:** P2
- **EV score:** 5
- **PoC status:** reproduced
- **EXP status:** downgraded
- **Affected versions:** v0.3.2 (audited main HEAD c6e528e, one docs-only commit after tag v0.3.2); the bytes-only body accounting in readBody is present throughout the audited tree and the retrieved release history records no change to the client-body reader, so earlier tags plausibly carry the same pattern (introduction tag unverified)

## Exploitability rationale

R:M — posture-conditional, now EXP-measured end-to-end (exp/, 2026-12-09, deployment-faithful
image behind the real documented reference front). The documented production shape is
`client → nginx :443 → witness 127.0.0.1:8796`, and nginx's default
`proxy_request_buffering on` (not disabled by the reference config) reads the whole client
body inside the proxy before connecting upstream: an unterminated body is never forwarded at
all (EXP: the 128 MiB ×3 and 1 GiB ×30 kill shapes sent through the front produced zero
upstream contacts — the wire tee between front and witness saw only the readiness probe; the
front cuts each attacker connection at client_body_timeout 10s and the witness stays at
≤4% of budget), a completed body is forwarded as one Content-Length request that the witness
coalesces into ~5 reads (EXP: 16 concurrent completed bodies → 38.7% of the 128 MiB budget,
all 400 bad-json), and the single-IP variant is additionally capped by limit_conn 2 (EXP:
147 × 429). The full path requires the directly-published listener (the image binds
0.0.0.0:8796 by default; a plain `docker run -p 8796:8796` is one flag from the documented
compose loopback publish; the project's own deployment notes name mis-publish as the
anonymous client's alternate reach; the documented "or a private network" publish hands the
same path to any network peer). The request-body-streaming front class is REFUTED as an
enabling posture for the kill (EXP): nginx with proxy_request_buffering off re-chunks the
bulk shape at ~1.4 KB (≈385 frames per body instead of 524,287) and the paced variant that
does survive 1:1 (up to 154k one-byte frames per 20 s window, ~145 B heap per frame) is
delivery-throttled by the witness's own GC into a bounded saturation plateau — no kill at
either budget (128 MiB × N=6/16 → cgroup 52–53%, /live 200 at p50 3.3 ms; 1 GiB × N=40 →
7% of cgroup, /live 200 at p50 8.4 ms); HAProxy 3.0.31 default HTTP mode normalizes both
shapes (re-chunks even paced delivery at ~2.7 KB — no 1:1 survival at any pacing).
E:C — real-scenario weighting (EXP-downgraded from E:D). The vulnerable loop is the single
code path for every POST route body (/json_rpc, /get_transaction_pool_hashes,
/get_transactions, /v1/witness/slice) and no option changes it, but the EXP measured the
default (documented, fronted) deployment to be fully protected — the attack-reachable
exposure is limited to deployment deviations from the documented shape: the mis-published
port (the single most common Docker publish mistake, one flag from the compose loopback
publish), the documented private-network publish (attacker = network peer), or a front that
streams request bodies without normalizing them — and both measured streaming fronts do
normalize. Common deviations, not the default: E:C, not E:D. The 512 KiB /get_transactions
cap is the only route with amplification headroom (the others cap at 1 KiB → ≤1,023 pieces).
C:F — measured directly on this sink on the pinned image, single-socket AND aggregate (POC
2026-12-09, deployment-faithful image, real entry point, fresh container per trial): a bulk
burst of 500,000 one-byte chunk frames surfaces as 500,000 one-byte data events in 355 ms
(1.41M events/s), and the N-socket aggregate retains ~130 MB of live heap per 512 KiB
one-byte-framed body unclamped (N=18 → 2.34 GiB, N=22 → 2.79 GiB peak; under a 1 GiB cgroup
the clamped equilibrium is ~44–48 MB per socket with GC throttling). Kill matrix at the
documented budgets: 128 MiB × 3 sockets = 9/9 kills in 2.78–2.98 s (peaks 115.8–124.2% of
the limit; identical through the mis-published docker-proxy port); 1 GiB × 18 sockets = 0/8 —
the pinned runtime's JSC sizes its heap to the cgroup limit and the process settles into a
GC-saturation plateau at 86–89% instead of dying (client fill backpressure 11–21 ms →
619–4,357 ms); 1 GiB × 22 = 1/8 in a 60 s window (knife-edge; oom=38 reclaim events before
the kill) but a sustained 180 s rotation kills at 145 s with the cgroup charge crossing
100.01% of memory.max; 1 GiB × 30 = 4/4 kills in 7.7–35.4 s (burst-fill kills in 7.7 s). The
hold is bounded by the absolute per-message request deadline (408 + destroy at 22.3–23.6 s,
guaranteed ≤ knob + 30 s sweep; the knob is effective on the body phase), so the attack is a
staggered rotation of one ~3.0 MB bulk write per socket per ~23–30 s window: ~0.8 Mbps per
socket — ~17 Mbps sustained at the 22-socket kill shape, ~5.5 Mbps for the 128 MiB loop. The
bulk-body control (same route, same bytes, ONE frame per body) at 349.72 Mbps — 21× the
attack's bandwidth — leaves the process at 4.21% of the budget with zero OOM events and a
healthy container, so the frame-count amplification is the only mechanism at this cost.
I:D — denial of service at most, but complete in the live (direct-exposure) posture —
POC-measured: 128 MiB × 3 sockets under `restart: unless-stopped` → 11 consecutive OOM kills
in 150 s (first kill 3.4 s, every death exit=137 oom=true, docker backoff gaps 2.2→62.4 s);
1 GiB × 30 sockets → 10 restarts in 150 s (first kill 29.9 s, ~49 Mbps including fast
post-restart refills). EXP re-confirmed in the business shapes (exp/): the 1 GiB direct kill
reproduces on the shared-host two-witness shape (b1: cgroup peak 99.93% of memory.max, OOM
kill) and the mis-publish scenario with the documented front in place (b2: 9 OOM
restarts in 150 s at 1 GiB, front clients' /live at 64.1% availability — 100× 200, 55× 502 —
while the attack runs; the daemon is never contacted). Blast radius is cgroup-contained
(b1: the idle sibling witness on the same shared host kept 100% availability, 82/82 /live
200 polls, 47 MB RSS). Both loops stop when the attack stops (the post-attack revival
survives at ~40 MB — bounded, not a persistent loop). While the aggregate is live the
operator's every signal stays green — POC: 43/43 pre-kill polls /health 200, /live 200,
inflight 0, zero /get_transactions counters, 22 attacker sockets ESTABLISHED server-side,
VmRSS 70 MB → 1,000,644 kB (95% of budget), re-observed in every EXP scenario (0 daemon
requests, log banners only); at the sub-kill 1 GiB direct shapes the same blindness covers
a GC-saturation plateau (92–98% of the budget, Docker HEALTHCHECK 3 s timeouts) that is
indistinguishable from idle on /metrics and /health — while the through-front (streaming)
plateau is client-harmless (EXP: /live p50 3.3 ms at 128 MiB, 8.4 ms at 1 GiB). No
confidentiality or integrity impact anywhere; the operator key file and all state stay local
and untouched.

## Code anchors

| File | Line | Function |
|---|---:|---|
| `src/witnessServer.mjs` | 57 | `readBody` |
| `src/witnessServer.mjs` | 71 | `readBody (bytes-only accounting)` |
| `src/witnessServer.mjs` | 76 | `readBody (chunks.push — count axis unbounded)` |
| `src/witnessServer.mjs` | 23 | `MAX_PROXY_BODY_BYTES` |
| `src/witnessServer.mjs` | 341 | `createWitnessServer (/get_transactions body read)` |
| `src/witnessServer.mjs` | 347 | `createWitnessServer (takeSlot after body)` |
| `src/witnessServer.mjs` | 204 | `createWitnessServer (note() only fires inside send — accumulation is metric-invisible)` |
| `src/witnessServer.mjs` | 386 | `createWitnessServer (requestTimeout wiring)` |
| `witness-server.mjs` | 60 | `WITNESS_REQUEST_TIMEOUT_MS (default 10000)` |
| `Dockerfile` | 42 | `image default bind (WITNESS_DEFAULT_HOST=0.0.0.0)` |

## Background

witness-node is a read-only HTTP "arrival witness" for a Monero atomic-swap protocol: swap
clients ask it for fixed 20-block slices of the Monero chain (plus pool/transaction reads) to
decide whether a payment arrived, without revealing the exact block height of an order. The
service deliberately trusts nothing on its two network boundaries: anonymous clients on the
public side (no authentication exists on any route) and the Monero daemon on the upstream side.
Every POST body crosses the client boundary through `readBody()` in `src/witnessServer.mjs`,
which bounds each body by bytes (1 KiB on three routes, 512 KiB on `/get_transactions`) before
it is parsed and any per-route validation or daemon in-flight slot is taken. Those caps exist
because memory safety of the witness process is an explicit design invariant (issue #69: a
60 MiB daemon answer once took the witness from 31 MiB to 456 MiB RSS and OOM'd its container;
the 0.3.2 changelog states the intent "keeping one admitted read inside the test stand's
128 MiB per-witness budget"), with documented budgets of 128 MiB per witness on the internal
test stand and 1 GiB per container in the public deployment (two public testnet witnesses on
one shared host). The documented production shape fronts the listener with an nginx reverse
proxy (TLS, per-IP `limit_req`/`limit_conn`, `client_max_body_size`, and nginx's default
request-body buffering); the image itself binds `0.0.0.0:8796` and is meant to be published
only on loopback or a private network. The service runs on Bun 1.4.5 (JavaScriptCore) as a
single process serving all routes.

## Description

`readBody(req, limit)` accumulates the request body through Node-style `data` events: each
delivered piece is checked against the byte cap (`size += chunk.length; if (size > limit) …
body-too-large`) and then pushed onto a `chunks` array that is closed over by the pending
promise and merged only on `end`. The bound is bytes-only: the number of pieces — and
therefore the number of runtime allocations the body causes — is never checked.

The delivery framing is the client's choice, and on the pinned runtime (Bun 1.4.5) the
request-side `data` emission is per *chunk frame*, at any delivery rate. This was measured
directly on this code path (2026-12-09, instrumented test copy on the deployment-faithful
image, hold semantics byte-identical): a single bulk write of 500,000 one-byte chunked frames
surfaces as **500,000 one-byte `data` events in 355 ms — 1.41M events/s, with no coalescing**;
a paced 20,000-frame stream tracks 1:1 (3,530 events/s at ~3.5k frames/s delivery); and a bulk
512 KiB single-frame body gives only ~5 events of ~105 KB. In other words the *frame count*,
not the socket read pattern, drives the event count: a body of one-byte frames materializes
one live runtime `Buffer` per frame no matter how the bytes arrive. Each such body holds
up to 524,287 pieces (one byte under the 512 KiB cap) ≈ **+~50 MB of live JavaScriptCore heap
per request single-socket** (measured: VmRSS 44,670 → 98,420 kB hold-max, VmHWM 112,032 kB
for 500,000 one-byte chunks — ~107–135 B of heap per piece, i.e. JSC cell + backing store +
array slot), **~130 MB per socket in the unclamped N-socket aggregate** (POC: N=18 →
2.34 GiB, N=22 → 2.79 GiB peak — GC leaves prior cycles' garbage resident longer, so the
aggregate per-socket cost is ~2.5× the single-socket delta; under a 1 GiB cgroup the
equilibrium is ~44–48 MB per socket with GC throttling),
from ~3.0 MB of wire — a **~43× wire-to-live amplification** (aggregate, unclamped) that
costs the witness ≤ ~0.4 s of event-loop time per socket at the measured dispatch ceiling.

The accumulation is pre-slot on every POST route (`takeSlot()` comes after the body read), so
it consumes no daemon in-flight slot and moves no operator metric (`note()` fires only when a
response is sent; `ninsei_witness_inflight_requests` stays 0 and `/health` stays 200 while the
heap grows — measured). No connection ceiling exists in code (`server.maxConnections` is never
set; keep-alive/rotation is unlimited; the fd limit is two orders of magnitude above what the
impact math needs), so N concurrent connections multiply the per-request retention.

Each hold is bounded, not indefinite: the runtime enforces `server.requestTimeout` (default
10,000 ms, wired from `WITNESS_REQUEST_TIMEOUT_MS`) as an *absolute per-message* deadline
checked by a 30 s sweep — an unfinished body is cut with `HTTP/1.1 408` at the first sweep tick
after messageStart + the knob (measured 22.3–23.6 s at defaults across nine shapes; the knob is
effective: a 25 s knob kills at 53.6 s). The 408 destroy settles the pending promise through
its `error` listener in ~3 ms and the chunk array becomes reclaimable garbage — there is no
leak or ratchet. The deadline therefore bounds the *duration* of each hold, but not the peak
reachable within one window: the OOM end state is a peak event, and a rotation of one bulk
write per socket per ~23 s window keeps the aggregate live set continuously populated.

Aggregate worst case in the direct-exposure posture (POC-measured, fresh container per trial):
unclamped, the aggregate retains **~130 MB of live heap per simultaneously filled socket**
(idle ~40 MB + N × ~130 MB: N=18 → 2.34 GiB, N=22 → 2.79 GiB peak), and the documented
budgets are crossed at **N = 3 for the 128 MiB internal test-stand budget (9/9 kills in
2.78–2.98 s, VmHWM 115.8–124.2% of the limit, also through the mis-published docker-proxy
port)** and **N ≈ 30 staggered (4/4 kills in 7.7–35.4 s) or N = 22 sustained for ~145 s at
16.9 Mbps (cgroup memory.current crossing 100.01% of memory.max) for the 1 GiB
public-container budget**. At N = 18 under a 1 GiB cgroup the pinned runtime's JSC sizes its
heap to the limit and the process instead settles into a GC-saturation plateau at 86–89% of
the budget — 0/8 kills, dispatch backpressured (client 3.0 MB fill time 11–21 ms →
619–4,357 ms), Docker HEALTHCHECK 3 s timeouts, every operator signal green; the same shape
at N = 22 rides a 96–99% knife-edge (1/8 in 60 s windows, oom=38 reclaim events before a
kill). Sustaining the rotation costs one ~3.0 MB bulk write per socket per ~23–30 s cycle
(~0.8 Mbps per socket): ~17 Mbps at the 22-socket kill shape, ~5.5 Mbps for the 128 MiB
loop. Decisively, this bandwidth does not buy the same kill by any generic mechanism (POC
control): a plain flood of the same route with ordinary bulk bodies — same bytes, one frame
per body — at **349.72 Mbps (21× the attack's bandwidth)** leaves the process at 4.21% of
the budget with zero OOM events (bulk bodies coalesce to ~5 chunks and each request resolves
in milliseconds and releases), so the allocation-count amplification is the only mechanism
at this cost that converts it into a process kill. The end state is a cgroup OOM kill of the
witness process (POC: 11 consecutive kills in 150 s at 128 MiB / 10 restarts in 150 s at
1 GiB under `restart: unless-stopped`);
`restart: unless-stopped` restarts it and the rotation repeats — a crash loop with full
availability loss for that witness, while the operator's only load signals (inflight gauge,
request counters, `/health`) stay green until the kernel OOM event itself.

The documented default deployment neutralizes all of this at the witness: nginx's default
`proxy_request_buffering on` (not disabled by the reference production config) reads the
entire client body inside the proxy before it ever connects to the witness, so an unterminated
body is absorbed by the front (the memory/connection victim is the proxy — the generic
fronted-service slow-hold, bounded by `limit_conn 2` per IP and `worker_connections`) and a
completed body is forwarded as one bulk stream that the witness coalesces. The vulnerability
is therefore conditional on the deployment posture: the directly-published listener (the image
binds 0.0.0.0:8796, one publish flag away from the documented compose loopback publish) or any
request-body-streaming front (HAProxy in default HTTP mode without `option
http-buffer-request`; nginx with `proxy_request_buffering off`) — in the latter case a
re-chunking front's read granularity decides whether the burst shape survives (a paced
one-frame-per-read stream survives any byte-streaming front), and per-IP `limit_conn` caps
only the single-IP variant. This is the same posture gate the whole client-boundary slow-hold
family carries; the witness's own contract (its caps are the last line of defense, so proxy
absence must not create unbounded amplification — a design statement of the project) is what
the bytes-only cap violates: one admitted 512 KiB body read can retain ~100× the byte cap in
allocations, and the aggregate over concurrent body reads has no ceiling in code. The
amplification is also runtime-dependent (an emission change in the HTTP server layer could
coalesce per-frame reads the way the runtime's fetch body reader does) — a property the tree
does not enforce and its own memory check does not cover, which is precisely why the
one-growing-buffer fix below is warranted.

## Attack

Attacker: any anonymous network client (no authentication exists on any route; CORS is
irrelevant to non-browser clients). Entry: the witness HTTP listener. Preconditions: the
listener is directly reachable — the mis-published-port posture (the image binds
0.0.0.0:8796; the documented compose publishes loopback; a plain `docker run -p 8796:8796` is
one flag away) or a private-network exposure, or a request-body-streaming reverse proxy in
front; default route caps, default runtime (Bun 1.4.5), default `WITNESS_REQUEST_TIMEOUT_MS`
(10 s). Execution: open the kill-shape's connections (POC: 3 for the 128 MiB budget, ~30
staggered — or 22 sustained — for the 1 GiB budget), send each a ~3.0 MB one-byte-framed
chunked body
as one write, never terminate it, and rotate each socket on its 408. During the whole attack
nothing observable moves on the operator side: no daemon slot is taken,
`ninsei_witness_inflight_requests` stays 0, `requests_total` does not count the pending
requests, `/health` stays 200 — the heap grows toward the container budget invisibly. End
state: cgroup OOM kill of the witness process; `restart: unless-stopped` restarts it and the
rotation repeats — a bounded crash loop with full availability loss for that witness (POC:
11 kills / 150 s at 128 MiB for ~5.5 Mbps, 10 restarts / 150 s at 1 GiB; the loop stops when
the attack stops) at a sustained ~17 Mbps from one host at the 1 GiB kill shape (a rate at
which ordinary flooding does not kill the process — POC control: 349.72 Mbps of bulk bodies
leaves the process at 4.21% of the budget).
Behind the documented buffered proxy the same traffic produces no witness-side effect at all
(the proxy buffers or re-frames it; the victim would be the proxy's own connection budgets).

### Payload

`POST /get_transactions` with `Transfer-Encoding: chunked` and a body of 524,287 one-byte
chunk frames (`1\r\nx\r\n` = 6 wire bytes each, ≈ 3.0 MB of wire including the head and
bulk-segment headers), sent as a single bulk write — no pacing, no terminal 0-chunk. The body
never needs to be valid JSON: the JSON parse only runs on `end`, which never fires. The
payload byte count stays one under the 512 KiB cap, so every per-chunk byte check passes; the
4 framing bytes per frame are not counted by the cap at all. The attack opens its sockets
staggered ~1.3 s apart (POC kill shapes: N=3 for the 128 MiB budget; N≈30 for the 1 GiB
budget, or a 100 ms burst-fill stagger which kills fastest at 7.7 s) and re-opens each one
immediately after its 408 teardown (reconnect + one bulk write, ~23–30 s per socket cycle).

## Data flow

### Step 1 — `src/witnessServer.mjs:194 (dispatcher) / Dockerfile:42`

The anonymous client's POST crosses the Internet→listener trust boundary with the body unread. In the direct-exposure posture (the image binds 0.0.0.0:8796 by default; the documented compose publishes 127.0.0.1:8796:8796, so the posture is one Docker publish flag away) nothing between the socket and readBody normalizes the delivery framing — the chunked-frame boundaries are the client's choice alone. The documented nginx front, with its default proxy_request_buffering on, is the mediator that does normalize them (and never forwards an unterminated body at all).

### Step 2 — `src/witnessServer.mjs:340-341`

/get_transactions awaits the full body with MAX_PROXY_BODY_BYTES (512 KiB, :23) before any validation; the other three POST routes read with the 1 KiB default. The takeSlot() calls (:303, :323, :347, :366) all come after, so the buffering phase consumes no in-flight slot.

### Step 3 — `src/witnessServer.mjs:70-77`

The data handler accounts payload bytes only (:71-72, `size += chunk.length; if (size > limit)`) and pushes every delivered piece onto `chunks` (:76); `chunks.length` is never checked anywhere in the module. On the pinned runtime the request-side emission is one data event per chunk frame at any delivery rate — measured: a single bulk write of 500,000 one-byte frames surfaces as 500,000 one-byte events in 355 ms (1.41M events/s) — so the client's choice of frame count directly becomes the number of live heap objects, with no coalescing defense on this hop (only the attacker's own large frames coalesce: a bulk single-frame 512 KiB body gives ~5 events).

### Step 4 — `src/witnessServer.mjs:61, :78`

Each piece is an independent Buffer object referenced by the closure-held `chunks` array; with no terminal 0-chunk, `end` never fires (:78) and the promise stays pending, so the whole array stays live for the request's lifetime — up to 524,287 objects ≈ +~50 MB per request single-socket (measured: +53.7 MB VmRSS / +67.3 MB peak for 500,000 one-byte chunks, ~107–135 B per piece; ~130 MB per socket in the unclamped aggregate — POC: N=22 → 2.79 GiB).

### Step 5 — `src/witnessServer.mjs:131/:204`

The accumulation is metric-invisible: note(route, status) fires only inside send(), so `ninsei_witness_requests_total` does not move and `ninsei_witness_inflight_requests` stays 0 while the heap grows; /health keeps answering 200 from its 5 s-TTL daemon probe (measured).

### Step 6 — `src/witnessServer.mjs:386-387 (witness-server.mjs:60)`

No aggregate ceiling exists in code: requestTimeout/headersTimeout are the only knobs (server.maxConnections is never set — grep-verified — and keep-alive/rotation is unlimited), so N parallel one-byte-framed bodies each hold up to ~524k pieces simultaneously; the fd limit is the only implicit bound, two orders of magnitude above the ~3–30 sockets the kill shapes need.

### Step 7 — `src/witnessServer.mjs:67/:73-75, :83`

Each hold is bounded by the runtime's absolute per-message deadline: the 10 s requestTimeout (default; WITNESS_REQUEST_TIMEOUT_MS is effective on the body phase) is enforced by a 30 s sweep that answers 408 and destroys the socket (measured 22.3–23.6 s at defaults, ≤ knob + 30 s guaranteed); the destroy settles the pending promise via the error listener (:83) in ~3 ms and the chunk array becomes reclaimable garbage. Rotation is therefore mandatory — and cheap: one reconnect + one ~3.0 MB bulk write per socket per ~23–30 s cycle, each socket's fill within its own 10 s deadline (≥ ~1 Mbps per socket sustained).

### Step 8 — `compose.yaml (restart: unless-stopped) / README (1 GiB public container budget per issue #69; 128 MiB test stand)`

Impact boundary (POC-measured): in the direct-listener posture the unclamped aggregate holds ~130 MB live per filled socket (N=22 → 2.79 GiB), 3 sockets deterministically kill the 128 MiB internal test-stand budget in ~2.8 s (9/9), and ~30 staggered sockets (4/4, 8–35 s) or 22 sustained ~145 s at ~17 Mbps cross the 1 GiB public-container budget → cgroup OOM kill and a bounded restart-loop crash cycle (10–11 kills per 150 s under restart: unless-stopped, both budgets; the loop stops when the attack stops). In the documented production shape the reverse proxy's default request buffering absorbs the unterminated body (never forwarded) or re-frames a completed body as one bulk stream that the witness coalesces into ~5 reads — the witness-side amplification does not exist behind the documented front; a request-body-streaming front (HAProxy default HTTP mode, nginx with buffering off) re-opens a front-granularity-dependent variant.

## Fix / patch notes

diff --git a/src/witnessServer.mjs b/src/witnessServer.mjs
--- a/src/witnessServer.mjs
+++ b/src/witnessServer.mjs
@@ -58,7 +58,12 @@ function readBody(req, limit) {
   return new Promise((resolve, reject) => {
     let size = 0;
     let settled = false;
-    const chunks = [];
+    // ONE GROWING BUFFER, NOT ONE LIVE OBJECT PER DELIVERED PIECE. The client owns the body's
+    // delivery framing: a chunked body of one-byte frames emits one `data` event — and one live
+    // Buffer — per frame at any delivery rate on the pinned runtime, so a bytes-only bound lets
+    // a 512 KiB body retain ~524k heap objects while every byte check passes. Copying each piece
+    // into one doubling buffer makes the piece count cost only the copy, bounded by `limit`.
+    let buffer = Buffer.alloc(0);
     const fail = (error) => {
       if (settled) return;
       settled = true;
@@ -67,16 +72,24 @@ function readBody(req, limit) {
       req.pause();
       reject(error);
     };
     req.on("data", (chunk) => {
-      size += chunk.length;
-      if (size > limit) {
+      const next = size + chunk.length;
+      if (next > limit) {
         fail(new WitnessSliceError("bad-request", { why: "body-too-large" }));
         return;
       }
-      chunks.push(chunk);
+      if (next > buffer.length) {
+        let capacity = Math.max(buffer.length, Math.min(4096, limit));
+        while (capacity < next) capacity = Math.min(capacity * 2, limit);
+        const grown = Buffer.alloc(capacity);
+        buffer.copy(grown, 0, 0, size);
+        buffer = grown;
+      }
+      chunk.copy(buffer, size);
+      size = next;
     });
     req.on("end", () => {
       if (settled) return;
       settled = true;
-      resolve(Buffer.concat(chunks).toString("utf8"));
+      resolve(buffer.subarray(0, size).toString("utf8"));
     });

## References

- https://cwe.mitre.org/data/definitions/400.html
- https://datatracker.ietf.org/doc/html/rfc9112#section-7.1
- https://nodejs.org/api/stream.html#event_data (one emitted Buffer per readable data event)
- https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_request_buffering
- https://owasp.org/www-community/attacks/Resource_consumption

---

_Rendered from original VulnHunter / VulnForge `report.yaml` by OpenVuln._


## [medium] Witness signed-slice route (/v1/witness/slice, src/witnessServer.mjs:371 → src/witnessCheckpoint.mjs): every field of the operator-signed checkpoint originates from an unauthenticated plain-HTTP daemon channel whose checks are shape-completeness only, turning the witness into a signing oracle — an on-path attacker on the witness→daemon hop (honest daemon) manufactures arbitrary, chain-consistent, pin-verified "payment absent/arrived" evidence, defeats the checkpoint's anti-equivocation purpose, and keeps /health green while the real daemon is down
- key: `BUG-R2-S2-A4-H1`
- disclosure: owner_only
- cwe: CWE-345
- file: `src/witnessSlice.mjs`

# Witness signed-slice route (/v1/witness/slice, src/witnessServer.mjs:371 → src/witnessCheckpoint.mjs): every field of the operator-signed checkpoint originates from an unauthenticated plain-HTTP daemon channel whose checks are shape-completeness only, turning the witness into a signing oracle — an on-path attacker on the witness→daemon hop (honest daemon) manufactures arbitrary, chain-consistent, pin-verified "payment absent/arrived" evidence, defeats the checkpoint's anti-equivocation purpose, and keeps /health green while the real daemon is down

- **Project:** Ninsei-Labs/witness-node
- **Finding key:** BUG-R2-S2-A4-H1
- **CWE:** CWE-345
- **CVSS:** 6.4 (`CVSS:3.1/AV:A/AC:L/PR:N/UI:N/S:U/C:N/I:H/A:N`)
- **EV priority:** P1
- **EV score:** 7
- **PoC status:** reproduced
- **EXP status:** confirmed
- **Affected versions:** v0.3.2..current (main HEAD c6e528e). The signature consequence requires the checkpoint signing added in v0.3.2 (commit 885a71d, PR #66, issue #65); the unauthenticated daemon channel and shape-only validation date to v0.1.0, but before v0.3.2 the same on-path attacker could only produce an unsigned wrong answer, not an operator-attested artifact.

## Exploitability rationale

R:M — the attacker needs an on-path position on the witness→daemon hop, not arbitrary internet reach; EXP-confirmed (findings/BUG-R2-S2-A4-H1/exp/): the cheapest local premise is an UNPRIVILEGED account on the operator's host (uid 65534) binding the unprivileged daemon port 38081 during any monerod crash/restart window — proven for both the documented local run (bun witness-server.mjs, loopback daemon, host-process witness as the service user) and the README's own container example (host.docker.internal, monerod on the host), where the takeover is self-sustaining: the real monerod cannot rebind while the witness keeps serving and /health keeps answering 200 ready. The other documented shapes need no local foothold: README.md:103 "private Docker network" = a shared L2 segment where any sibling container is on-path via ARP/NDP spoofing (the EXP models the answer-source position); a remote own daemon over plain http:// is silently accepted (no scheme/host check, no TLS option exists anywhere), exposing the hop to transit/DNS positions; a shared/public remote node makes the node operator the answer source with no on-path requirement at all; Monero RPC authenticates nothing. E:C — the signing sink is the documented mainnet arrival-quorum posture (issue #17/#65: the checkpoint exists for the quorum), the slice route is the default core route, and the forgery passes every check by construction (EXP: 27/27 consolidated assertions; R12 POC: 20/20); however WITNESS_OPERATOR_KEY_FILE is optional and the live stagenet flagship runs signed: false, so the artifact consequence is one documented-but-not-yet-live configuration away — the signing mode ships in the current release as the documented mainnet target posture. C:D — deterministic given the position: no race, no heap layout; the surgical variant (relay genuine blocks, omit the payment txid, decrement num_txes) signs genuine (height, hash) leaves while the lie rides the unsigned txids/num_txes fields, and the EXP proved the equivocation form per-client from one never-restarted witness: two swap counterparties consulting the same operator in the same window received pin-verified arrived/absent artifacts that share one root and one signature (the verdict-bearing txid lists are unsigned, so the dispute cannot be settled by the artifacts), plus a third fabricated-chain artifact with a different root and signature under the same pin (durable operator-framing evidence the operator cannot repudiate) — with /health green throughout and the witness's own log showing only its startup banner. I:D — asset 1 (operator signing authority) by the threat model's own definition: the attacker co-signs fake slices that pinning clients trust, with the key file never touched — in function the asset-1 compromise via a strictly weaker premise; asset 2 (arrival-evidence integrity) fully compromised for the affected witness's clients — their chain view IS the pinned witness; the money path (fake absence → early refund of the escrow) additionally needs the correlated channel-control row across the arrival quorum (quorum channels sharing a node/host/segment — silently allowed, unobservable in the code, and two public testnet witnesses already run on one shared host), which is the premise the threat model itself documents for single-position money-path impact and is graded here as a stated condition of the maximum impact, not a delivered result (the quorum-collapse composition is out of this finding's scope). Bounded directions: fake arrival is bounded by client tx-body crypto; a single forged row alone yields disagreement/stall, not a verdict (a sustained row can stall an arrival verdict to the timeout path — an SDK-side behavior outside this service).

## Code anchors

| File | Line | Function |
|---|---:|---|
| `src/witnessSlice.mjs` | 70 | `daemonBaseUrl` |
| `src/witnessSlice.mjs` | 144 | `request (channel checks: response.ok / JSON parse / answer.error only — no authentication)` |
| `src/witnessSlice.mjs` | 185 | `readDaemonTip (synchronized/busy_syncing/untrusted/status/nettype — all answer-source claims)` |
| `src/witnessSlice.mjs` | 296 | `readWitnessSlice (per-block format checks on attacker-supplied values)` |
| `src/witnessSlice.mjs` | 312 | `readWitnessSlice (reorg anchor comparing two same-source values)` |
| `src/witnessServer.mjs` | 312 | `createWitnessServer (get_info relay — hardcoded synchronized: true)` |
| `src/witnessServer.mjs` | 323 | `createWitnessServer (pool route — answer-source-gated relay)` |
| `src/witnessServer.mjs` | 347 | `createWitnessServer (transactions route — no tip gate, send(200, answer))` |
| `src/witnessServer.mjs` | 371 | `createWitnessServer (slice route sink — send(200, signWitnessSlice(slice, signingKey)))` |
| `src/witnessCheckpoint.mjs` | 61 | `signWitnessSlice (operator Ed25519 over daemon-derived data)` |
| `src/witnessCheckpoint.mjs` | 17 | `blockLeaf (root covers (height, hash) only — txids/num_txes unsigned)` |
| `witness-server.mjs` | 85 | `startup (WITNESS_OPERATOR_KEY_FILE load)` |
| `spec/witness-v1.md` | 52 | `spec (higher tip accepted; absence counted only up to it)` |
| `witness.env.example` | 8 | `env example (plain http:// daemon default; honesty-scoped advisory)` |
| `README.md` | 103 | `README (documented non-loopback daemon shapes)` |

## Background

witness-node (@ninsei-labs/witness-node, image ghcr.io/ninsei-labs/witness-node) is a read-only Monero block oracle for the Ninsei atomic-swap protocol. A swap client must prove a Monero payment arrived (or prove absence to authorize an early refund) without revealing which exact block height the order cares about, so the client asks the witness for fixed 20-block slices (POST /v1/witness/slice with only {version, network, grid, slice}) and the witness assembles each slice from per-height get_block reads against its configured monerod over a plain-HTTP channel. Since v0.3.2, a witness configured with WITNESS_OPERATOR_KEY_FILE attaches an Ed25519 "checkpoint" to every slice: a signature over the network/slice scope and a Merkle root of (height, block-hash) leaves. The checkpoint's stated purpose (issue #65, src/witnessCheckpoint.mjs:3) is to make the operator's answer durable evidence against equivocation — "a single operator can serve different slices to different clients" — and clients pin the operatorKey published in /info and verify the signature before counting any transaction. The client runs no Monero node of its own: the pinned witness IS its chain view (that is the protocol's privacy design). Slice answers, the pool-hashes answer and the transaction bodies are the financial inputs swap clients decide refunds and claims from; arrival/absence verdicts are made against a quorum of 2 (stagenet/testnet) / 3 (mainnet) "independent" operators.

## Description

The signing mode turns the witness into a signing oracle over a channel it never authenticates. Every field of the signed artifact originates from a daemon HTTP answer, and every check on the path is a shape-completeness check against answer-source claims: request() (src/witnessSlice.mjs:144-172) checks only response.ok, JSON parse and answer.error — no TLS options, no auth, no pinning, no identity expectation (daemonBaseUrl at :70-74 passes any scheme/host verbatim; the fetch init at :148-153 carries only method/headers/body/signal). readDaemonTip (:185-206) gates on synchronized/busy_syncing/untrusted/status/nettype — all statements the answer source makes about itself. readWitnessSlice (:276-317) validates per-block 64-hex hash/prev_hash, safe-int num_txes and txid-count — attacker values the attacker keeps self-consistent; the reorg anchor at :312 compares two values taken from the same answer source and does not fire for complete slices. The slice route then ends in the sink send(200, signingKey ? signWitnessSlice(slice, signingKey) : slice) (src/witnessServer.mjs:371), and signWitnessSlice (src/witnessCheckpoint.mjs:61-76) applies the operator's genuine Ed25519 key to the channel data — signing network/grid/slice/from/to/complete/ root/tip with the root a Merkle tree over (height, hash) leaves (:17-33). A self-consistent forgery therefore passes everything by construction: the witness's checks (shape), the SDK verifier (pin — the carried operatorKey is genuinely derived from the operator's key; root — recomputed over the same blocks; signature — genuine; linkage — the attacker's chain links; tip rules — a higher tip is accepted, spec/witness-v1.md:52), and even post-hoc audit in the surgical variant: the on-path attacker relays the real daemon's answers except the target fields — omit the payment txid from one block's tx_hashes, decrement num_txes, omit it from the pool answer — so the checkpoint signs genuine (height, hash) pairs while the fabricated absence rides the txids/num_txes fields, which the root does not cover (blockLeaf hashes height+hash only). Nothing in the witness or the client checks the Monero block-hash↔txid-set commitment; only a full node recomputing the block hash could. The message carries no nonce or timestamp, so the artifact is also replayable indefinitely. The attacker premise is in the threat model as attacker 2's on-path row (explicitly weaker than daemon compromise — the daemon stays honest), with a premise matrix spanning documented shapes: a remote own daemon over plain http:// (silently accepted; the "use the operator's own daemon" advisory is honesty-scoped, not interceptability-scoped), a private Docker network (a shared L2 segment — any sibling container is on-path via ARP/NDP spoofing; README.md:103), the README's own container example (host.docker.internal, README.md:76), a shared/public remote node (also collapsing quorum independence), and even the loopback default via the port-hijack race: 38081 is an unprivileged port with no auth and no TLS, so an unprivileged same-host process that binds it during a monerod restart/crash becomes the answer source while the forged synchronized:true keeps /health 200-ready (the /json_rpc get_info relay at src/witnessServer.mjs:312 publishes synchronized:true hardcoded from the gated claim). Concrete outputs under the operator pin: (1) fake absence — the money-critical direction, one lying quorum row per attacked channel, a full quorum under the correlated-channel-control row (several operators sharing a node/host/segment, silently allowed; two public testnet witnesses already run on one shared host per research 05) reaching the absent verdict and the early-refund money path; (2) walk-target manipulation via any forged consistent tip (a higher one is accepted); (3) per-client equivocation with individually valid signatures — the checkpoint's anti-equivocation purpose is defeated and the durable evidence frames the operator for equivocation the operator never performed; (4) fake-arrival attempts through the unsigned /get_transactions relay (bounded by client tx-body crypto — a fabricated body the victim's wallet accepts is a real spend); (5) readiness masking while the real daemon is down or behind. The compensating controls that bound impact — the arrival quorum (absent requires 2/3 operators; a single forged row yields disagreement, not a verdict), the loopback default, client tx-body crypto, and the flagship running signed:false today — are protocol- or posture-level constraints, none of them a control of this path: no code check authenticates the answer source, no configuration can (no TLS/pinning/scheme option exists anywhere), and no consumer can detect a self-consistent forgery because the client has no independent chain view.

## Attack

Attacker: an on-path position on the witness→daemon hop (transit/DNS control toward a remote own daemon; a sibling container on the shared Docker bridge toward monerod; the remote node operator when the daemon URL points at a shared node; or an unprivileged same-host process that port-hijacks 127.0.0.1:38081 during a monerod restart). The daemon itself stays honest — strictly weaker than daemon compromise, and explicitly attacker 2's in-model row. Precondition: WITNESS_OPERATOR_KEY_FILE configured (the documented mainnet arrival-quorum posture). Trigger: any POST /v1/witness/slice {version:1, network, grid:20, slice:S} — the attacker can issue it himself through the public endpoint. Observable effect: HTTP 200 with a checkpoint whose operatorKey matches the pinned key, whose signature verifies, and whose root recomputes over the attacker's (or genuine-minus-payment) blocks — accepted by every pinning client as the operator's attested chain observation, durable and replayable forever. For the money path (fake absence → early refund of the counterparty's escrow), the same forgery must cover every quorum row — the correlated-channel-control premise (shared daemon URL/host/segment across operators), which the code neither prevents nor observes.

### Payload

Daemon-shaped, not client-shaped. The on-path attacker answers the witness's daemon RPCs: POST /json_rpc get_info → {jsonrpc, id, result: {height: H+1, top_block_hash: <64-hex>, synchronized: true, busy_syncing: false, untrusted: false, status: "OK", nettype: <configured network>}}; each POST /json_rpc get_block {height} → {result: {block_header: {hash, prev_hash (chaining to the previous answer's hash), num_txes: k}, tx_hashes: [k 64-hex txids]}}; POST /get_transaction_pool_hashes → {status: "OK", tx_hashes: [...]}; POST /get_transactions → {status: "OK", txs: [...], missed_tx: [...]}. Surgical fake-absence variant: relay the real daemon's answers verbatim except the payment txid — remove it from the containing block's tx_hashes, decrement num_txes, remove it from the pool answer — leaving all hashes, linkage and the tip genuine so the signed root commits to real chain data while the unsigned txid lists carry the lie.

## Data flow

### Step 1 — `src/witnessSlice.mjs:148-153`

request() issues the daemon POST via fetchImpl with only method/headers/body/signal — no TLS options, no auth, no pinning; the answer's origin is never bound to the configured daemon. The only answer checks are response.ok (:157), JSON parse (:161) and answer.error (:166).

### Step 2 — `src/witnessSlice.mjs:185-206`

readDaemonTip() gates the tip on synchronized/busy_syncing/untrusted/status/nettype — every gate is a claim the answer source makes about itself; the attacker sets the passing values and chooses height/top_block_hash (safe int / 64-hex).

### Step 3 — `src/witnessSlice.mjs:293-309`

readWitnessSlice() assembly loop: per-block 64-hex hash (:296), 64-hex prev_hash (:298), safe-int num_txes (:300-302), txid count (:304-307) — format checks on attacker-supplied values the attacker keeps self-consistent; the height label is the loop variable, not a daemon echo. The surgical variant removes one txid and decrements num_txes.

### Step 4 — `src/witnessSlice.mjs:312`

The reorg anchor compares the last block's hash with top_block_hash — two values from the same answer source, both genuine in the surgical variant; it does not fire for complete slices (to < tipHeight) at all.

### Step 5 — `src/witnessServer.mjs:363-371`

Slice route sink: parseWitnessSliceRequest validates the closed client request; readDaemonTip + readWitnessSlice consume the attacker's answers; send(200, signingKey ? signWitnessSlice(slice, signingKey) : slice) relays the artifact and, with the operator key loaded (witness-server.mjs:85-92), signs it.

### Step 6 — `src/witnessCheckpoint.mjs:17-33,61-76`

signWitnessSlice() signs the message over network/grid/slice/from/to/complete/root/tip with the root a Merkle tree over (height, hash) leaves — every field attacker-chosen, no nonce or timestamp (indefinite replay), and the surgical variant's txids/num_txes lies are outside the signed message entirely. The client's pin/root/signature/linkage checks all pass by construction: the client has no independent chain view.

### Step 7 — `src/witnessServer.mjs:312,323-338,347-359`

Supporting relays: the get_info relay publishes synchronized:true hardcoded from the gated claim; the pool route is gated only by the tip read and answer-source status/untrusted claims; the transactions route has no tip gate and relays the whole answer object after status/untrusted checks — forged readiness and unsigned body/omission data follow the same channel.

## Fix / patch notes

diff --git a/witness-server.mjs b/witness-server.mjs
--- a/witness-server.mjs
+++ b/witness-server.mjs
@@ -91,6 +91,21 @@ if (keyFile) {
 }

 +// THE SIGNING MODE IS AN ATTESTATION, NOT A RELAY. With the operator key loaded, every field of the
 +// signed checkpoint originates from the daemon channel; until the channel can be authenticated
 +// (TLS + pinning support), the signing mode must not run against a daemon URL that is neither
 +// loopback nor https://, because an on-path position then becomes a signing oracle under the pin.
 +// WITNESS_DAEMON_ALLOW_REMOTE_SIGNING=1 is the explicit, documented acknowledgment of that exposure.
 +if (signingKey) {
+  let hop;
+  try { hop = new URL(daemonUrl); } catch { hop = null; }
+  const authenticated = hop && (hop.protocol === "https:"
+    || ["127.0.0.1", "localhost", "[::1]", "::1"].includes(hop.hostname));
+  if (!authenticated && !String(envValue("WITNESS_DAEMON_ALLOW_REMOTE_SIGNING") || "").trim()) {
+    console.error("witness: WITNESS_OPERATOR_KEY_FILE needs a loopback or https:// WITNESS_XMR_DAEMON; "
+      + "an unauthenticated remote hop turns the operator key into a signing oracle "
+      + "(set WITNESS_DAEMON_ALLOW_REMOTE_SIGNING=1 to acknowledge and continue)");
+    process.exit(1);
+  }
+}
+
 const server = createWitnessServer({
   network, daemonUrl, allowOrigin, operator, contact, metricsPublished, healthTtlMs, maxInflight, timeoutMs,
   requestTimeoutMs, headersTimeoutMs: requestTimeoutMs, allowGetBlock, allowPool, sliceDeadlineMs, signingKey,

## References

- https://cwe.mitre.org/data/definitions/345.html
- https://cwe.mitre.org/data/definitions/290.html
- https://github.com/Ninsei-Labs/witness-node/blob/main/spec/witness-v1.md
- https://github.com/Ninsei-Labs/witness-node/issues/65

---

_Rendered from original VulnHunter / VulnForge `report.yaml` by OpenVuln._

