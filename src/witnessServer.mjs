// THE WITNESS-V1 HTTP SURFACE. One read-only service: fixed block slices, plus the two daemon reads the SDK needs.
//
// This server is deliberately separate from the maker API: it has no token, no wallet, no order journal and no
// maker routes. It can run beside any Monero daemon, including the Ninsei stagenet node. A public deployment puts it
// behind a read-only reverse proxy; the listener itself stays private.
//
// CORS is required because the SDK runs in a page. The route accepts no cookies and no credentials; the allow
// origin is a deployment setting (`*` on a public witness, a site origin when the operator wants to narrow it).
//
// THE STANDARD SURFACE: `/live` is liveness, `/health` is readiness, `/metrics` is Prometheus text and `/info` names
// the protocol and optional operator metadata. `/metrics` is loopback-only unless the operator explicitly publishes
// it. `/health` probes the daemon but never prints its URL.
import { createServer } from "node:http";
import {
  DAEMON_RESPONSE_LIMITS, WITNESS_SLICE_BLOCKS, WITNESS_VERSION, WitnessSliceError,
  boundSignal, daemonDirect, parseWitnessSliceRequest, readDaemonBlockTime, readDaemonTip, readGetBlockCompat, readWitnessSlice,
} from "./witnessSlice.mjs";
import { signWitnessSlice, rawPublicKeyHex } from "./witnessCheckpoint.mjs";

const SERVICE = "Ninsei-Witness";
const PROTOCOL = "witness-v1";
const MAX_BODY_BYTES = 1024;
const MAX_PROXY_BODY_BYTES = 512 * 1024;
const MAX_BODY_CHUNKS = 4096;
const MAX_TXIDS = 100;
const HEX64 = /^[0-9a-f]{64}$/i;
const LOOPBACK = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/;

const STATUS = new Map([
  ["bad-request", 400], ["bad-version", 400], ["wrong-network", 400], ["bad-grid", 400], ["bad-slice", 400],
  ["daemon-unavailable", 503], ["not-synchronized", 503], ["busy", 503], ["bad-daemon-answer", 502],
]);

const ROUTE_METHODS = Object.freeze({
  "/live": "GET",
  "/health": "GET",
  "/metrics": "GET",
  "/info": "GET",
  "/json_rpc": "POST",
  "/get_transactions": "POST",
  "/get_transaction_pool_hashes": "POST",
  "/v1/witness/slice": "POST",
});
export const ROUTES = Object.freeze(Object.keys(ROUTE_METHODS));

export function isLoopbackAddress(address) {
  return LOOPBACK.test(String(address || ""));
}

function escapeLabel(value) {
  return String(value || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function routeKey(url) {
  return ROUTES.includes(url) ? url : "other";
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    let pieces = 0;
    // ONE GROWING BUFFER, NOT ONE LIVE OBJECT PER DELIVERED PIECE. The client owns the body's delivery
    // framing: a chunked body can emit one data event — and one live Buffer — per frame at any rate, so a
    // bytes-only bound lets a small body retain a large number of heap objects while every byte check passes.
    let buffer = Buffer.alloc(0);
    const fail = (error) => {
      if (settled) return;
      settled = true;
      // Stop pulling a body that is already over the limit. The caller answers 400 and closes the socket
      // after the response; without the pause a streaming client can hold the connection open.
      req.pause();
      reject(error);
    };
    req.on("data", (chunk) => {
      pieces += 1;
      if (pieces > MAX_BODY_CHUNKS) {
        fail(new WitnessSliceError("bad-request", { why: "body-too-many-parts" }));
        return;
      }
      const next = size + chunk.length;
      if (next > limit) {
        fail(new WitnessSliceError("bad-request", { why: "body-too-large" }));
        return;
      }
      if (next > buffer.length) {
        let capacity = Math.max(buffer.length, Math.min(4096, limit));
        if (capacity <= 0) {
          fail(new WitnessSliceError("bad-request", { why: "body-limit" }));
          return;
        }
        while (capacity < next) capacity = Math.min(capacity * 2, limit);
        const grown = Buffer.alloc(capacity);
        buffer.copy(grown, 0, 0, size);
        buffer = grown;
      }
      chunk.copy(buffer, size);
      size = next;
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(buffer.subarray(0, size).toString("utf8"));
    });
    req.on("error", () => fail(new WitnessSliceError("bad-request", { why: "body-read" })));
  });
}

function refusal(error) {
  const code = error && error.code ? String(error.code) : "bad-request";
  const status = STATUS.get(code) || 500;
  const params = error && error.params ? error.params : undefined;
  return { status, body: { ok: false, code, error: code.replace(/-/g, " "), params,
    ...(params && params.retryAfterSec ? { retryAfterSec: params.retryAfterSec } : {}) } };
}

async function readJson(req, limit) {
  const raw = await readBody(req, limit);
  try { return JSON.parse(raw); }
  catch { throw new WitnessSliceError("bad-request", { why: "bad-json" }); }
}

/**
 * CREATE, DO NOT START. The caller owns the port and can close the server in a check.
 * @param {{network: string, daemonUrl: string, allowOrigin?: string, operator?: string|null,
 *   contact?: string|null, metricsPublished?: boolean, healthTtlMs?: number, maxInflight?: number,
 *   maxTipAgeSec?: number, now?: () => number,
 *   fetchImpl?: Function, timeoutMs?: number, maxBodyBytes?: number, allowGetBlock?: boolean,
 *   allowPool?: boolean, sliceDeadlineMs?: number, signingKey?: import("node:crypto").KeyObject|null}} config
 */
export function createWitnessServer({
  network, daemonUrl, allowOrigin = "*", operator = null, contact = null, metricsPublished = false,
  healthTtlMs = 5000, maxInflight = 4, fetchImpl = globalThis.fetch, timeoutMs = 8000,
  maxBodyBytes = MAX_BODY_BYTES, requestTimeoutMs = 10000, headersTimeoutMs = 10000,
  maxTipAgeSec = 900, now = () => Date.now(),
  allowGetBlock = false, allowPool = true, sliceDeadlineMs = 55000, signingKey = null,
} = {}) {
  if (!network) throw new Error("witness server: network is required");
  if (!daemonUrl) throw new Error("witness server: daemon URL is required");
  if (!Number.isInteger(maxTipAgeSec) || maxTipAgeSec < 1) throw new Error("witness server: maxTipAgeSec must be a positive integer");
  let operatorKey = null;
  if (signingKey) {
    try { operatorKey = rawPublicKeyHex(signingKey); }
    catch (error) { throw new Error("witness server: invalid signing key: " + String((error && error.message) || error)); }
  }
  if (!Number.isInteger(maxInflight) || maxInflight < 1) throw new Error("witness server: maxInflight must be a positive integer");
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1) throw new Error("witness server: requestTimeoutMs must be a positive integer");
  if (!Number.isInteger(headersTimeoutMs) || headersTimeoutMs < 1) throw new Error("witness server: headersTimeoutMs must be a positive integer");
  if (!Number.isInteger(sliceDeadlineMs) || sliceDeadlineMs < 1) throw new Error("witness server: sliceDeadlineMs must be a positive integer");
  const cors = String(allowOrigin || "*");
  const startedAt = Date.now();
  const requests = new Map();
  let inflight = 0;
  let health = { at: 0, ok: false, daemon: "not-probed", network: "not-probed", tip: "not-probed" };

  const note = (route, status) => {
    const key = route + "|" + status;
    requests.set(key, (requests.get(key) || 0) + 1);
  };

  // ONE SHARED PROBE, NOT ONE PER SCRAPE. `/health` and `/metrics` are not client-owned work; while a probe is in
  // flight every caller awaits the same promise, and only the finished result enters the TTL cache. The probe is
  // one daemon read, so a scrape storm cannot amplify into a daemon storm.
  let healthProbe = null;
  async function checkHealth() {
    if (now() - health.at < healthTtlMs) return health;
    if (healthProbe) return healthProbe;
    healthProbe = (async () => {
      let tip = null;
      try {
        tip = await readDaemonTip({ daemonUrl, network, fetchImpl, timeoutMs });
        let block = await readDaemonBlockTime({ daemonUrl, fetchImpl, timeoutMs });
        // THE CHAIN CAN GROW BETWEEN THE TWO READS. If the header is exactly one block above the tip named by
        // `get_info`, read the tip once more and accept only when that fresh answer names the header's block.
        // A different height or hash is a reorg or an inconsistent daemon, not a readiness result.
        if (block.height === tip.top + 1) {
          const fresh = await readDaemonTip({ daemonUrl, network, fetchImpl, timeoutMs });
          if (fresh.top !== block.height || (fresh.topBlockHash && fresh.topBlockHash !== block.hash)) {
            throw new WitnessSliceError("bad-daemon-answer", { why: "tip-header-mismatch", got: block.hash, want: fresh.topBlockHash });
          }
          tip = fresh;
        } else if (block.height !== tip.top || (tip.topBlockHash && block.hash !== tip.topBlockHash)) {
          throw new WitnessSliceError("bad-daemon-answer", { why: "tip-header-mismatch", got: block.hash, want: tip.topBlockHash });
        }
        const tipAgeSec = Math.max(0, Math.floor(now() / 1000) - block.blockTime);
        const stale = tipAgeSec > maxTipAgeSec;
        health = {
          at: now(), ok: !stale, daemon: "ok", network: "ok", tip: stale ? "stale" : "ok",
          height: tip.height, tipHeight: block.height, blockTime: block.blockTime, tipAgeSec,
        };
      } catch (error) {
        const why = error && error.params && error.params.why;
        const networkMismatch = why === "wrong-network";
        health = { at: now(), ok: false,
          daemon: tip ? "ok" : (error && error.code === "daemon-unavailable" ? "unavailable" : (networkMismatch ? "ok" : "not-ready")),
          network: tip ? "ok" : (networkMismatch ? "mismatch" : "unknown"), tip: "unknown",
          blockTime: null, tipAgeSec: null, height: null, tipHeight: null };
      }
      return health;
    })().finally(() => { healthProbe = null; });
    return healthProbe;
  }

  function metricsText(currentHealth) {
    const lines = [
      "# HELP ninsei_witness_up Process is answering (1: yes)",
      "# TYPE ninsei_witness_up gauge",
      "ninsei_witness_up 1",
      "# HELP ninsei_witness_info Witness identity and protocol",
      "# TYPE ninsei_witness_info gauge",
      'ninsei_witness_info{network="' + escapeLabel(network) + '",operator="' + escapeLabel(operator || "")
        + '",protocol="' + PROTOCOL + '",grid="' + WITNESS_SLICE_BLOCKS + '"} 1',
      "# HELP ninsei_witness_uptime_seconds Process uptime",
      "# TYPE ninsei_witness_uptime_seconds counter",
      "ninsei_witness_uptime_seconds " + Math.round((Date.now() - startedAt) / 1000),
      "# HELP ninsei_witness_inflight_requests Requests currently holding a daemon slot",
      "# TYPE ninsei_witness_inflight_requests gauge",
      "ninsei_witness_inflight_requests " + inflight,
      "# HELP ninsei_witness_max_inflight_requests Configured daemon concurrency ceiling",
      "# TYPE ninsei_witness_max_inflight_requests gauge",
      "ninsei_witness_max_inflight_requests " + maxInflight,
      "# HELP ninsei_witness_health_up Last readiness probe (1: ready, 0: not ready)",
      "# TYPE ninsei_witness_health_up gauge",
      "ninsei_witness_health_up " + (currentHealth.ok ? 1 : 0),
      "# HELP ninsei_witness_health_last_probe_timestamp_seconds Time of the last readiness probe, unix seconds",
      "# TYPE ninsei_witness_health_last_probe_timestamp_seconds gauge",
      "ninsei_witness_health_last_probe_timestamp_seconds " + (currentHealth.at ? Math.floor(currentHealth.at / 1000) : 0),
      "# HELP ninsei_witness_tip_age_seconds Age of the daemon tip block; -1 when unknown",
      "# TYPE ninsei_witness_tip_age_seconds gauge",
      "ninsei_witness_tip_age_seconds " + (Number.isFinite(currentHealth.tipAgeSec) ? currentHealth.tipAgeSec : -1),
      "# HELP ninsei_witness_block_time_seconds Timestamp of the daemon tip block, unix seconds; 0 when unknown",
      "# TYPE ninsei_witness_block_time_seconds gauge",
      "ninsei_witness_block_time_seconds " + (Number.isFinite(currentHealth.blockTime) ? currentHealth.blockTime : 0),
      "# HELP ninsei_witness_max_tip_age_seconds Configured readiness limit for the daemon tip age",
      "# TYPE ninsei_witness_max_tip_age_seconds gauge",
      "ninsei_witness_max_tip_age_seconds " + maxTipAgeSec,
      "# HELP ninsei_witness_requests_total Requests handled, by route and status",
      "# TYPE ninsei_witness_requests_total counter",
      ...[...requests.entries()].sort().map(([key, count]) => {
        const [route, status] = key.split("|");
        return 'ninsei_witness_requests_total{route="' + escapeLabel(route) + '",status="' + escapeLabel(status) + '"} ' + count;
      }),
      "",
    ];
    return lines.join("\n");
  }

  const server = createServer(async (req, res) => {
    const route = routeKey(req.url);
    // THE CLIENT OWNS THE WORK. A response that closes before it is finished cancels every daemon read started for
    // this request; the timeout signal alone cannot know that nobody is waiting.
    const clientAbort = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) clientAbort.abort(new Error("client-disconnected"));
    });
    const requestSignal = clientAbort.signal;
    const send = (code, body, contentType, corsHeaders = true) => {
      note(route, code);
      res.writeHead(code, {
        "content-type": contentType || "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...(corsHeaders ? {
          "access-control-allow-origin": cors,
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type",
        } : {}),
        "x-service": SERVICE,
      });
      res.end(contentType ? String(body) : JSON.stringify(body));
    };

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": cors,
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "600",
      });
      return res.end();
    }

    // THE ROUTE REGISTRY ALSO OWNS THE METHOD. One list names the path; a request with the wrong method cannot
    // fall through to another handler or to the catch-all 404.
    const expectedMethod = ROUTE_METHODS[req.url];
    if (expectedMethod && req.method !== expectedMethod) {
      res.setHeader("allow", expectedMethod);
      return send(405, { ok: false, code: "method-not-allowed", allow: expectedMethod });
    }

    if (req.method === "GET" && req.url === "/live") {
      return send(200, { ok: true, service: SERVICE, version: WITNESS_VERSION, network, grid: WITNESS_SLICE_BLOCKS,
        features: { getBlock: allowGetBlock, pool: allowPool, signed: operatorKey !== null }, routes: ROUTES });
    }

    if (req.method === "GET" && req.url === "/health") {
      const current = await checkHealth();
      return send(current.ok ? 200 : 503, {
        ok: current.ok, service: SERVICE, status: current.ok ? "ready" : "not-ready", network,
        checks: { daemon: current.daemon, network: current.network, tip: current.tip },
        tipHeight: current.tipHeight ?? null,
        blockTime: current.blockTime ?? null,
        tipAgeSec: current.tipAgeSec ?? null,
        maxTipAgeSec,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      });
    }

    if (req.method === "GET" && req.url === "/info") {
      return send(200, {
        ok: true, service: SERVICE, protocol: PROTOCOL, version: WITNESS_VERSION, network,
        grid: WITNESS_SLICE_BLOCKS, operator: operator || null, contact: contact || null,
        operatorKey, features: { getBlock: allowGetBlock, pool: allowPool, signed: operatorKey !== null },
        uptimeSec: Math.round((Date.now() - startedAt) / 1000), startedAt: new Date(startedAt).toISOString(),
      });
    }

    if (req.method === "GET" && req.url === "/metrics") {
      if (!metricsPublished && !isLoopbackAddress(req.socket.remoteAddress)) {
        return send(403, { ok: false, code: "metrics-loopback-only",
          error: "metrics answer loopback callers only; set WITNESS_METRICS_PUBLISH=1 to publish them" });
      }
      const current = await checkHealth();
      return send(200, metricsText(current), "text/plain; version=0.0.4; charset=utf-8");
    }

    // ONE SLICE COSTS UP TO 20 BLOCK READS PLUS A TIP READ. Cap the number of work requests in flight so a public
    // caller cannot turn one witness into an unbounded amplifier against the operator's monerod. The reverse proxy
    // still needs its own per-client rate limit; this is the last line of defense for the daemon.
    //
    // THE SLOT IS TAKEN AFTER THE BODY IS READ. A caller that sends headers and no body holds no daemon slot;
    // otherwise four idle sockets stop the service for the whole request timeout.
    let slot = false;
    const takeSlot = () => {
      if (inflight >= maxInflight) throw new WitnessSliceError("busy", { retryAfterSec: 1 });
      inflight += 1;
      slot = true;
    };

    try {
      // The SDK must ask the same witness for its tip and for the slice's transactions. `get_info` names no
      // order; `get_transactions` is asked for the whole slice's txids, which the slice answer already disclosed.
      if (req.method === "POST" && req.url === "/json_rpc") {
        const body = await readJson(req, maxBodyBytes);
        const method = body && typeof body === "object" ? body.method : null;
        const getBlock = method === "get_block" && allowGetBlock;
        if (method !== "get_info" && !getBlock) {
          throw new WitnessSliceError("bad-request", { why: "method-not-proxied" });
        }
        let height = null;
        if (getBlock) {
          const params = body.params;
          const keys = params && typeof params === "object" && !Array.isArray(params) ? Object.keys(params) : [];
          if (keys.length !== 1 || keys[0] !== "height") {
            throw new WitnessSliceError("bad-request", { why: "bad-block-params" });
          }
          height = params.height;
          if (!Number.isSafeInteger(height) || height < 0) {
            throw new WitnessSliceError("bad-request", { why: "bad-height" });
          }
        }
        takeSlot();
        const tip = await readDaemonTip({ daemonUrl, network, fetchImpl, timeoutMs, signal: requestSignal });
        if (getBlock && height > tip.top) {
          throw new WitnessSliceError("not-synchronized", { why: "beyond-tip", height, top: tip.top });
        }
        // ONLY THE FIELDS THE CLIENT CHECKS. The daemon's version, peers, disk space and bootstrap address are
        // not the witness's to publish.
        const result = getBlock
          ? await readGetBlockCompat({ daemonUrl, height, fetchImpl, timeoutMs, signal: requestSignal })
          : { height: tip.height, synchronized: true, nettype: tip.nettype, status: "OK" };
        return send(200, { jsonrpc: "2.0", id: body.id === undefined ? "witness" : body.id, result });
      }
      if (req.method === "POST" && req.url === "/get_transaction_pool_hashes") {
        // THE POOL IS A GLOBAL LIST, NOT AN ORDER-SPECIFIC READ. It is on by default, but an operator can turn it off
        // with WITNESS_ALLOW_POOL=0; it does not share a switch with exact-height get_block.
        if (!allowPool) throw new WitnessSliceError("bad-request", { why: "method-not-proxied" });
        const body = await readJson(req, maxBodyBytes);
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 0) {
          throw new WitnessSliceError("bad-request", { why: "bad-pool-params" });
        }
        takeSlot();
        await readDaemonTip({ daemonUrl, network, fetchImpl, timeoutMs, signal: requestSignal });
        const answer = await daemonDirect(daemonUrl, "/get_transaction_pool_hashes", {}, fetchImpl, timeoutMs, requestSignal, DAEMON_RESPONSE_LIMITS.pool);
        // AN EMPTY POOL IS NOT A BAD ANSWER. monerod omits `tx_hashes` when the pool is empty; the rest of the answer
        // still names a synchronized, trusted daemon. Only a non-OK, untrusted or malformed answer is a refusal.
        if (answer && answer.untrusted === true) {
          throw new WitnessSliceError("bad-daemon-answer", { why: "untrusted-pool" });
        }
        if (String((answer && answer.status) || "") !== "OK") {
          throw new WitnessSliceError("bad-daemon-answer", { why: "pool-status" });
        }
        const poolHashes = answer.tx_hashes === undefined ? [] : answer.tx_hashes;
        if (!Array.isArray(poolHashes) || poolHashes.some((txid) => !HEX64.test(String(txid || "").replace(/^0x/, "")))) {
          throw new WitnessSliceError("bad-daemon-answer", { why: "bad-pool-hashes" });
        }
        // ONLY THE FIELDS THE POOL ANSWER PROMISES. Extra daemon fields are attacker-chosen parse and
        // relay amplification; a real monerod pool answer is {status, tx_hashes}.
        return send(200, { status: String(answer.status), tx_hashes: poolHashes });
      }
      if (req.method === "POST" && req.url === "/get_transactions") {
        const body = await readJson(req, MAX_PROXY_BODY_BYTES);
        const txids = body && Array.isArray(body.txs_hashes) ? body.txs_hashes : null;
        if (!txids || txids.length === 0 || txids.length > MAX_TXIDS
          || txids.some((txid) => !HEX64.test(String(txid || "").replace(/^0x/, "")))) {
          throw new WitnessSliceError("bad-request", { why: "bad-txids" });
        }
        takeSlot();
        const answer = await daemonDirect(daemonUrl, "/get_transactions",
          { txs_hashes: txids.map((txid) => String(txid).replace(/^0x/, "")), decode_as_json: true }, fetchImpl, timeoutMs, requestSignal, DAEMON_RESPONSE_LIMITS.transactions);
        // THE SAME READINESS RULE AS THE SLICE. `/get_transactions` is the second daemon-backed route the SDK
        // needs, and its answer carries `status` and `untrusted`; a bootstrap or restricted daemon must not relay
        // transaction bodies with 200. No extra get_info call is needed.
        const answerStatus = String((answer && answer.status) || "");
        if (answer && answer.untrusted === true) {
          throw new WitnessSliceError("not-synchronized", { why: "untrusted" });
        }
        if (answerStatus === "BUSY") throw new WitnessSliceError("busy", { retryAfterSec: 1 });
        if (answerStatus !== "OK") throw new WitnessSliceError("bad-daemon-answer", { why: "status" });
        return send(200, answer);
      }
      if (req.method !== "POST" || req.url !== "/v1/witness/slice") {
        return send(404, { ok: false, error: "unknown path", known: ROUTES });
      }
      const body = await readJson(req, maxBodyBytes);
      const sliceRequest = parseWitnessSliceRequest(body, { network, grid: WITNESS_SLICE_BLOCKS });
      takeSlot();
      const sliceSignal = boundSignal(sliceDeadlineMs, requestSignal);
      const tip = await readDaemonTip({ daemonUrl, network, fetchImpl, timeoutMs, signal: sliceSignal });
      const slice = await readWitnessSlice({ daemonUrl, network, ...sliceRequest, top: tip.top,
        topHash: tip.topBlockHash, fetchImpl, timeoutMs, signal: sliceSignal });
      return send(200, signingKey ? signWitnessSlice(slice, signingKey) : slice);
    } catch (error) {
      const answer = refusal(error);
      if (error && error.params && ["body-too-large", "body-too-many-parts"].includes(error.params.why)) {
        // The request body is paused; answer first, then close instead of draining an unbounded stream.
        res.once("finish", () => req.destroy());
      }
      if (res.destroyed || res.writableEnded) return;
      return send(answer.status, answer.body);
    } finally {
      if (slot) inflight -= 1;
    }
  });
  // A REQUEST THAT NEVER FINISHES IS NOT A CUSTOMER. Node's default is 300 s; four idle sockets would hold every
  // daemon slot for that long. The body is small, so a request that needs longer is not a witness request.
  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = headersTimeoutMs;
  return server;
}

export function listenHostFromEnv(env = process.env) {
  // THE BIND IS THE DEFAULT NAME. There is no separate WITNESS_HOST setting; the image supplies
  // WITNESS_DEFAULT_HOST=0.0.0.0 and a local run falls back to loopback.
  const raw = env.WITNESS_DEFAULT_HOST;
  return String(raw || "127.0.0.1").trim();
}

export function listenPortFromEnv(env = process.env) {
  const raw = String(env.WITNESS_DEFAULT_PORT || "8796").trim();
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("WITNESS_DEFAULT_PORT is not a port: " + JSON.stringify(raw));
  return port;
}

const ENV_TRUE = new Set(["1", "true", "yes", "on"]);
const ENV_FALSE = new Set(["0", "false", "no", "off"]);

export function envBoolean(name, value) {
  if (value === undefined) return undefined;
  const text = String(value).trim().toLowerCase();
  if (ENV_TRUE.has(text)) return true;
  if (ENV_FALSE.has(text)) return false;
  throw new Error(name + " must be one of 1/true/yes/on or 0/false/no/off; got " + JSON.stringify(value));
}

export function envText(value, max) {
  const text = String(value === undefined || value === null ? "" : value).trim();
  return text ? text.slice(0, max) : null;
}
