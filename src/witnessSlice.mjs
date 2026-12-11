// WITNESS-V1: A FIXED SLICE OF MONERO BLOCKS, WITHOUT AN ORDER.
//
// The arrival check must not tell a public Monero node which order a visitor is checking. An exact `get_block`
// height is exactly that: the order's start and the payout block. This module serves one grid slice instead:
// a fixed number of consecutive blocks, aligned to a multiple of the grid, with no caller-provided height inside
// the slice.
//
// It reads only: no wallet, no keys, no transactions are signed, and no order id is accepted or logged.
//
// The slice is one HTTP request to the caller, but the daemon still has `get_block` per height. That is why the
// endpoint exists: the caller sends one slice number; the daemon sees a complete fixed slice, not the one height
// that belongs to an order.

export const WITNESS_VERSION = 1;
export const WITNESS_SLICE_BLOCKS = 20;

// ROUTE-SPECIFIC CAPS ON DAEMON ANSWERS. The client body limits do not protect the witness from a daemon that
// sends a huge pool or transaction answer: the bytes are buffered here before they are parsed or relayed.
export const DAEMON_RESPONSE_LIMITS = Object.freeze({
  json: 8 * 1024 * 1024,
  // A real get_info answer is a few KiB of scalars. The tip read happens on every readiness and proxy
  // request; a separate ceiling keeps a hostile daemon from turning each one into an 8 MiB parse graph.
  tip: 64 * 1024,
  // A busy mainnet pool can exceed 15k hashes (~1 MiB); 2 MiB still leaves room for ~30k. The pool
  // route buffers, parses and relays the whole answer, so a larger ceiling would exceed the test
  // stand's 128 MiB per-witness budget under the default in-flight ceiling.
  pool: 2 * 1024 * 1024,
  // A 100-tx SDK batch with a 2 MiB answer is the supported transaction read. The route keeps the answer in
  // memory while it checks the daemon status and returns it, so a larger ceiling would exceed the test stand's
  // 128 MiB per-witness container budget. The SDK splits a larger block into batches of at most 100.
  transactions: 2 * 1024 * 1024,
});

// A PER-BLOCK TRANSACTION-COUNT CEILING. The slice walk retains every block's txids until the whole slice is
// serialized, so the per-answer byte caps alone do not bound one request's memory. 4096 is far above the largest
// real Monero block and keeps a 20-block slice well inside the per-witness memory budget.
export const MAX_BLOCK_TXES = 4096;

const HEX64 = /^[0-9a-f]{64}$/i;

export class WitnessSliceError extends Error {
  constructor(code, params = {}) {
    super(code);
    this.name = "WitnessSliceError";
    this.code = code;
    this.params = params;
  }
}

export function witnessSliceBounds(slice, { grid = WITNESS_SLICE_BLOCKS } = {}) {
  const size = Number(grid);
  const index = Number(slice);
  if (!Number.isSafeInteger(size) || size <= 0) throw new WitnessSliceError("bad-grid", { grid });
  if (!Number.isSafeInteger(index) || index < 0) throw new WitnessSliceError("bad-slice", { slice });
  const from = index * size;
  if (!Number.isSafeInteger(from)) throw new WitnessSliceError("bad-slice", { slice });
  return { grid: size, slice: index, from, to: from + size - 1 };
}

/**
 * THE REQUEST IS CLOSED. The only fields are the protocol version, the network, the fixed grid and the slice.
 * A client that sends a height, a txid, an order id or a block hash is refused: adding such a field later
 * would silently restore the leak this endpoint exists to remove.
 */
export function parseWitnessSliceRequest(body, { network, grid = WITNESS_SLICE_BLOCKS } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new WitnessSliceError("bad-request");
  const keys = Object.keys(body).sort();
  const allowed = ["grid", "network", "slice", "version"];
  if (keys.length !== allowed.length || keys.some((key, i) => key !== allowed[i])) {
    throw new WitnessSliceError("bad-request", { unexpected: keys.filter((key) => !allowed.includes(key)) });
  }
  if (body.version !== WITNESS_VERSION) throw new WitnessSliceError("bad-version", { want: WITNESS_VERSION });
  if (body.network !== String(network)) throw new WitnessSliceError("wrong-network", { want: String(network) });
  if (body.grid !== Number(grid)) throw new WitnessSliceError("bad-grid", { want: Number(grid) });
  if (typeof body.slice !== "number") throw new WitnessSliceError("bad-slice", { slice: body.slice });
  const bounds = witnessSliceBounds(body.slice, { grid });
  return { version: WITNESS_VERSION, network: String(network), ...bounds };
}

export function daemonBaseUrl(daemonUrl) {
  const text = String(daemonUrl || "").trim();
  if (!text) throw new WitnessSliceError("daemon-unavailable", { why: "no-daemon" });
  return text.replace(/\/json_rpc\/?$/i, "").replace(/\/+$/, "");
}

export function boundSignal(timeoutMs, parent = null) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!parent) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([parent, timeout]);
  const controller = new AbortController();
  const abort = (signal) => {
    if (!controller.signal.aborted) controller.abort(signal.reason);
  };
  for (const signal of [parent, timeout]) {
    if (signal.aborted) abort(signal);
    else signal.addEventListener("abort", () => abort(signal), { once: true });
  }
  return controller.signal;
}

function tooLarge(limit) {
  return new WitnessSliceError("bad-daemon-answer", { why: "response-too-large", limit });
}

async function readBoundedBody(response, limit) {
  const declared = Number(response && response.headers && response.headers.get
    ? response.headers.get("content-length") : NaN);
  if (Number.isFinite(declared) && declared > limit) {
    try { await response.body?.cancel?.(); } catch { /* the refusal is the answer */ }
    throw tooLarge(limit);
  }
  // A FETCH BODY IS A STREAM, NOT A TRUSTED LENGTH. Read it in pieces and stop before the buffer grows past the
  // cap; Content-Length is only an early hint, and a chunked answer has none.
  if (!response.body || typeof response.body.getReader !== "function") {
    // A REAL FETCH HAS A STREAM. Test doubles and older clients may only expose text()/json(); keep the cap after
    // the read instead of turning a small answer into a body-read failure.
    let text;
    if (typeof response.text === "function") text = await response.text();
    else if (typeof response.json === "function") text = JSON.stringify(await response.json());
    else throw new WitnessSliceError("bad-daemon-answer", { why: "no-body" });
    if (new TextEncoder().encode(text).byteLength > limit) throw tooLarge(limit);
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength === undefined ? value.length : value.byteLength;
      if (total > limit) {
        try { await reader.cancel(); } catch { /* the refusal is the answer */ }
        throw tooLarge(limit);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof WitnessSliceError) throw error;
    throw new WitnessSliceError("daemon-unavailable", { why: String((error && error.name) || "body-read").slice(0, 40) });
  } finally {
    try { reader.releaseLock(); } catch { /* the stream is already closed */ }
  }
  const merged = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    merged.set(chunk, at);
    at += chunk.byteLength === undefined ? chunk.length : chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function request(daemonUrl, path, body, fetchImpl, timeoutMs, signal = null,
  limitBytes = DAEMON_RESPONSE_LIMITS.json) {
  let response;
  try {
    response = await fetchImpl(daemonBaseUrl(daemonUrl) + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: boundSignal(timeoutMs, signal),
    });
  } catch (error) {
    throw new WitnessSliceError("daemon-unavailable", { why: String((error && error.name) || "network").slice(0, 40) });
  }
  if (!response || response.ok !== true) {
    throw new WitnessSliceError("daemon-unavailable", { status: response ? Number(response.status) || null : null });
  }
  let answer;
  try { answer = JSON.parse(await readBoundedBody(response, limitBytes)); }
  catch (error) {
    if (error instanceof WitnessSliceError) throw error;
    throw new WitnessSliceError("bad-daemon-answer", { why: "bad-json" });
  }
  if (answer && answer.error) throw new WitnessSliceError("bad-daemon-answer", { why: "rpc-error" });
  return answer;
}

/**
 * A JSON-RPC read. Only the method the caller names is sent; the witness server exposes this for `get_info`
 * and refuses every other method, so the proxy does not become an arbitrary daemon client.
 */
export async function daemonJsonRpc(daemonUrl, method, params = {}, fetchImpl = globalThis.fetch, timeoutMs = 8000, signal = null, limitBytes = DAEMON_RESPONSE_LIMITS.json) {
  const answer = await request(daemonUrl, "/json_rpc", { jsonrpc: "2.0", id: "witness", method, params }, fetchImpl, timeoutMs, signal, limitBytes);
  if (!answer || !answer.result) throw new WitnessSliceError("bad-daemon-answer", { why: "no-result" });
  return answer.result;
}

/**
 * READ THE DAEMON TIP AND ITS STATE. A daemon that is behind, busy, untrusted or on another network is not a
 * witness: its height is not evidence that a payment is absent. `/health`, `/json_rpc` and the slice route use this
 * read. `height` is the next block monerod will mine; the reachable top is one lower.
 */
export async function readDaemonTip({ daemonUrl, network, fetchImpl = globalThis.fetch, timeoutMs = 8000, signal = null } = {}) {
  const info = await daemonJsonRpc(daemonUrl, "get_info", {}, fetchImpl, timeoutMs, signal, DAEMON_RESPONSE_LIMITS.tip);
  const height = Number(info && info.height);
  if (!Number.isSafeInteger(height) || height < 0) {
    throw new WitnessSliceError("bad-daemon-answer", { why: "no-height" });
  }
  const topBlockHash = height > 0 ? hashOf(info && info.top_block_hash) : null;
  if (height > 0 && !topBlockHash) {
    throw new WitnessSliceError("bad-daemon-answer", { why: "no-top-hash" });
  }
  const why =
    info.synchronized !== true ? "not-synchronized" :
    info.busy === true || info.busy_syncing === true ? "busy" :
    info.untrusted === true ? "untrusted" :
    String(info.status || "") !== "OK" ? "status" :
    String(info.nettype || "").toLowerCase() !== String(network || "").toLowerCase() ? "wrong-network" : null;
  if (why) throw new WitnessSliceError("not-synchronized", { why });
  return { height, top: Math.max(0, height - 1), topBlockHash, nettype: String(info.nettype) };
}

/**
 * READ THE TOP BLOCK TIME. `get_info` has no timestamp, so readiness asks for the last block header. The
 * timestamp is the chain's own clock: a daemon can stay `synchronized: true` after it stops receiving blocks,
 * and a readiness answer without this field cannot tell a frozen tip from a current one.
 */
export async function readDaemonBlockTime({ daemonUrl, fetchImpl = globalThis.fetch, timeoutMs = 8000, signal = null } = {}) {
  const answer = await daemonJsonRpc(daemonUrl, "get_last_block_header", {}, fetchImpl, timeoutMs, signal, DAEMON_RESPONSE_LIMITS.tip);
  const header = answer && answer.block_header;
  const height = Number(header && header.height);
  const blockTime = Number(header && header.timestamp);
  const hash = hashOf(header && header.hash);
  if (!Number.isSafeInteger(height) || height < 0) {
    throw new WitnessSliceError("bad-daemon-answer", { why: "no-block-height" });
  }
  if (!Number.isSafeInteger(blockTime) || blockTime <= 0) {
    throw new WitnessSliceError("bad-daemon-answer", { why: "no-block-time" });
  }
  if (!hash) throw new WitnessSliceError("bad-daemon-answer", { why: "no-block-hash" });
  return { height, hash, blockTime };
}

/**
 * A direct daemon route. The witness uses it for `/get_transactions`, whose request is the whole slice's txids.
 */
export async function daemonDirect(daemonUrl, path, body, fetchImpl = globalThis.fetch, timeoutMs = 8000, signal = null, limitBytes = DAEMON_RESPONSE_LIMITS.json) {
  return request(daemonUrl, path, body, fetchImpl, timeoutMs, signal, limitBytes);
}

/**
 * THE COMPATIBILITY READ. Only when an operator explicitly enables it, the witness answers `get_block` with the
 * fields the recovery reader checks, not the daemon's blob or unrestricted body. This keeps the exact-height mode
 * narrow and makes turning it on a visible deployment choice.
 */
export async function readGetBlockCompat({ daemonUrl, height, fetchImpl = globalThis.fetch, timeoutMs = 8000, signal = null }) {
  const block = await daemonJsonRpc(daemonUrl, "get_block", { height }, fetchImpl, timeoutMs, signal);
  const header = block && block.block_header;
  const hash = hashOf(header && header.hash);
  if (!hash) throw new WitnessSliceError("bad-daemon-answer", { why: "no-block-hash", height });
  const prevHash = hashOf(header && header.prev_hash);
  if (!prevHash) throw new WitnessSliceError("bad-daemon-answer", { why: "no-prev-hash", height });
  const numTxes = header && Number(header.num_txes);
  if (!Number.isSafeInteger(numTxes) || numTxes < 0) {
    throw new WitnessSliceError("bad-daemon-answer", { why: "no-num-txes", height });
  }
  if (numTxes > MAX_BLOCK_TXES) {
    throw new WitnessSliceError("bad-daemon-answer", { why: "too-many-txes", height,
      got: numTxes, limit: MAX_BLOCK_TXES });
  }
  let txHashes = Array.isArray(block.tx_hashes) ? block.tx_hashes : null;
  if (!txHashes) {
    let json = block.json;
    if (typeof json === "string") {
      try { json = JSON.parse(json); }
      catch { throw new WitnessSliceError("bad-daemon-answer", { why: "bad-json", height }); }
    }
    txHashes = json && Array.isArray(json.tx_hashes) ? json.tx_hashes : null;
  }
  if (!Array.isArray(txHashes)) throw new WitnessSliceError("bad-daemon-answer", { why: "no-tx-hashes", height });
  const normalized = txHashes.map(hashOf);
  if (normalized.some((txid) => !txid)) throw new WitnessSliceError("bad-daemon-answer", { why: "bad-txid", height });
  if (normalized.length !== numTxes) {
    throw new WitnessSliceError("bad-daemon-answer", { why: "txid-count", height,
      want: numTxes, got: normalized.length });
  }
  return {
    block_header: { height, hash, prev_hash: prevHash, num_txes: numTxes,
      timestamp: Number.isSafeInteger(Number(header.timestamp)) ? Number(header.timestamp) : null },
    tx_hashes: normalized,
  };
}

function hashOf(value) {
  const hash = String(value || "").replace(/^0x/, "").toLowerCase();
  return HEX64.test(hash) ? hash : null;
}

function txidsOf(block) {
  const list = Array.isArray(block && block.tx_hashes) ? block.tx_hashes : null;
  if (!list) {
    // monerod omits tx_hashes when the block has no transactions besides the coinbase. That is an empty
    // block, not a broken answer: the header says num_txes = 0. Any other missing field is still refused.
    const numTxes = block && block.block_header && block.block_header.num_txes;
    if (numTxes === 0) return [];
    throw new WitnessSliceError("bad-daemon-answer", { why: "no-tx-hashes" });
  }
  return list.map((value) => {
    const txid = hashOf(value);
    if (!txid) throw new WitnessSliceError("bad-daemon-answer", { why: "bad-txid" });
    return txid;
  });
}

/**
 * READ ONE SLICE from the daemon. Every block in the slice is read, including empty ones, so the caller can
 * prove the whole slice was covered rather than only the block where a payment happened to be.
 */
export async function readWitnessSlice({
  daemonUrl, network, slice, grid = WITNESS_SLICE_BLOCKS, fetchImpl = globalThis.fetch, timeoutMs = 8000,
  top = null, topHash = null, signal = null,
} = {}) {
  if (typeof fetchImpl !== "function") throw new WitnessSliceError("bad-request", { field: "fetch" });
  const bounds = witnessSliceBounds(slice, { grid });
  const tipHeight = top === null ? (await readDaemonTip({ daemonUrl, network, fetchImpl, timeoutMs, signal })).top : Number(top);
  if (!Number.isSafeInteger(tipHeight) || tipHeight < 0) {
    throw new WitnessSliceError("bad-slice", { why: "bad-tip", top });
  }
  if (bounds.from > tipHeight) {
    throw new WitnessSliceError("not-synchronized", { why: "beyond-tip", from: bounds.from, top: tipHeight });
  }
  // THE TIP SLICE IS PARTIAL. monerod refuses a height above its top, and the client asks for the slice that
  // contains the tip on every walk. Stop at the top and name it, rather than turning a normal tip into a 502.
  const to = Math.min(bounds.to, tipHeight);
  const blocks = [];
  for (let height = bounds.from; height <= to; height++) {
    const block = await daemonJsonRpc(daemonUrl, "get_block", { height }, fetchImpl, timeoutMs, signal);
    const header = block && block.block_header;
    const hash = hashOf(header && header.hash);
    if (!hash) throw new WitnessSliceError("bad-daemon-answer", { why: "no-block-hash", height });
    const prevHash = hashOf(header && header.prev_hash);
    if (!prevHash) throw new WitnessSliceError("bad-daemon-answer", { why: "no-prev-hash", height });
    const numTxes = header && Number(header.num_txes);
    if (!Number.isSafeInteger(numTxes) || numTxes < 0) {
      throw new WitnessSliceError("bad-daemon-answer", { why: "no-num-txes", height });
    }
    if (numTxes > MAX_BLOCK_TXES) {
      throw new WitnessSliceError("bad-daemon-answer", { why: "too-many-txes", height,
        got: numTxes, limit: MAX_BLOCK_TXES });
    }
    const txids = txidsOf(block);
    if (txids.length !== numTxes) {
      throw new WitnessSliceError("bad-daemon-answer", { why: "txid-count", height,
        want: numTxes, got: txids.length });
    }
    blocks.push({ height, hash, prev_hash: prevHash, num_txes: numTxes, txids });
  }
  const complete = to === bounds.to;
  if (topHash && to === tipHeight && blocks[blocks.length - 1].hash !== hashOf(topHash)) {
    throw new WitnessSliceError("bad-daemon-answer", { why: "top-hash" });
  }
  return { version: WITNESS_VERSION, network: String(network), ...bounds, to, complete,
    blocks, tip: complete ? null : { height: to, hash: blocks[blocks.length - 1].hash } };
}

/**
 * THE SHAPE A CLIENT NEEDS TO CHECK. A slice whose blocks are not consecutive, whose hash is missing, or whose
 * count differs from the grid is not a slice: the caller must refuse it, not scan a partial answer.
 */
export function assertWitnessSliceShape(slice, { network, grid = WITNESS_SLICE_BLOCKS } = {}) {
  if (!slice || typeof slice !== "object") throw new WitnessSliceError("bad-daemon-answer", { why: "no-slice" });
  if (Number(slice.version) !== WITNESS_VERSION) throw new WitnessSliceError("bad-daemon-answer", { why: "version" });
  if (String(slice.network) !== String(network)) throw new WitnessSliceError("bad-daemon-answer", { why: "network" });
  const bounds = witnessSliceBounds(slice.slice, { grid });
  const from = Number(slice.from);
  const to = Number(slice.to);
  if (Number(slice.grid) !== bounds.grid || from !== bounds.from || !Number.isSafeInteger(to) || to < bounds.from || to > bounds.to) {
    throw new WitnessSliceError("bad-daemon-answer", { why: "bounds" });
  }
  if (typeof slice.complete !== "boolean" || slice.complete !== (to === bounds.to)) {
    throw new WitnessSliceError("bad-daemon-answer", { why: "complete" });
  }
  const count = to - bounds.from + 1;
  if (!Array.isArray(slice.blocks) || slice.blocks.length !== count) {
    throw new WitnessSliceError("bad-daemon-answer", { why: "block-count" });
  }
  for (let i = 0; i < count; i++) {
    const block = slice.blocks[i];
    if (!block || Number(block.height) !== bounds.from + i) throw new WitnessSliceError("bad-daemon-answer", { why: "height" });
    if (!hashOf(block.hash)) throw new WitnessSliceError("bad-daemon-answer", { why: "hash" });
    if (!hashOf(block.prev_hash)) throw new WitnessSliceError("bad-daemon-answer", { why: "prev-hash" });
    const numTxes = Number(block.num_txes);
    if (!Number.isSafeInteger(numTxes) || numTxes < 0) throw new WitnessSliceError("bad-daemon-answer", { why: "num-txes" });
    if (!Array.isArray(block.txids) || block.txids.some((txid) => !hashOf(txid))) {
      throw new WitnessSliceError("bad-daemon-answer", { why: "txids" });
    }
    if (block.txids.length !== numTxes) throw new WitnessSliceError("bad-daemon-answer", { why: "txid-count" });
    if (i > 0 && String(block.prev_hash).toLowerCase() !== String(slice.blocks[i - 1].hash).toLowerCase()) {
      throw new WitnessSliceError("bad-daemon-answer", { why: "chain" });
    }
  }
  if (slice.complete) {
    if (slice.tip !== null && slice.tip !== undefined) throw new WitnessSliceError("bad-daemon-answer", { why: "tip" });
  } else {
    const tip = slice.tip;
    if (!tip || typeof tip !== "object" || Number(tip.height) !== to || !hashOf(tip.hash)
      || String(tip.hash).toLowerCase() !== String(slice.blocks[count - 1].hash).toLowerCase()) {
      throw new WitnessSliceError("bad-daemon-answer", { why: "tip" });
    }
  }
  return slice;
}
