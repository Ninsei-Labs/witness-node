// A SMALL STAND-IN MONEROD FOR THE CONTAINER SMOKE.
//
// It is deliberately deterministic: block 100..119 have hashes derived from their heights, so the smoke can pin
// exact hashes and catch a witness that returns the wrong range or a partial slice. It is not a real chain and it
// must never be used as an integration stand.
import { createServer } from "node:http";

export const TXID = "ab".repeat(32);
export const SLICE_FIRST = 100;
export const SLICE_LAST = 119;

export function blockHash(height) {
  return String(height).padStart(64, "0");
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch { reject(new Error("bad-json")); }
    });
    req.on("error", reject);
  });
}

export function startFakeDaemon({ host = "0.0.0.0", port = 0, network = "stagenet", state = {}, payout = true, txJson = null } = {}) {
  const calls = [];
  const blockTime = () => Number.isFinite(Number(state.blockTime))
    ? Number(state.blockTime) : Math.floor(Date.now() / 1000);
  const topHeight = () => Math.max(0, Number(state.height ?? 120) - 1);
  const headerHeight = () => Number.isInteger(Number(state.headerHeight)) ? Number(state.headerHeight) : topHeight();
  const info = () => ({
    height: 120, synchronized: true, nettype: network, busy: false, busy_syncing: false, untrusted: false,
    status: "OK", ...state,
    top_block_hash: state.top_block_hash ?? blockHash(Math.max(0, Number(state.height ?? 120) - 1)),
  });
  const server = createServer(async (req, res) => {
    try {
      const body = await readBody(req);
      calls.push({ path: req.url, method: body && body.method ? body.method : null });
      res.setHeader("content-type", "application/json");
      if (req.url === "/json_rpc") {
        if (body.method === "get_info") {
          return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: info() }));
        }
        if (body.method === "get_last_block_header") {
          const height = headerHeight();
          return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {
            block_header: { height, hash: blockHash(height), prev_hash: blockHash(Math.max(0, height - 1)),
              timestamp: blockTime() },
          } }));
        }
        if (body.method === "get_block") {
          const height = Number(body.params && body.params.height);
          if (!Number.isInteger(height) || height < SLICE_FIRST || height > SLICE_LAST) {
            res.statusCode = 400;
            return res.end(JSON.stringify({ error: { message: "height outside fixture" } }));
          }
          const hasTx = payout && height === 105;
          return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {
            block_header: { height, hash: blockHash(height), prev_hash: blockHash(Math.max(0, height - 1)), num_txes: hasTx ? 1 : 0 },
            ...(hasTx ? { tx_hashes: [TXID] } : {}),
          } }));
        }
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: { message: "method not proxied" } }));
      }
      if (req.url === "/get_transactions") {
        const txids = Array.isArray(body.txs_hashes) ? body.txs_hashes : [];
        const pool = new Set(Array.isArray(state.poolHashes) ? state.poolHashes : []);
        const known = txids.filter((txid) => payout || pool.has(txid));
        if (!known.length) return res.end(JSON.stringify({ txs_as_json: [], txs: [], status: state.status || "OK",
          untrusted: state.untrusted === true }));
        const bodyJson = txJson === null ? { txid: TXID } : txJson;
        const inPool = !payout;
        return res.end(JSON.stringify({ txs_as_json: known.map(() => JSON.stringify(bodyJson)),
          txs: known.map((txid) => ({ tx_hash: txid, block_height: inPool ? null : 105,
            confirmations: inPool ? 0 : 16, in_pool: inPool })),
          status: state.status || "OK", untrusted: state.untrusted === true }));
      }
      if (req.url === "/get_transaction_pool_hashes") {
        // THE SDK READS THE WHOLE POOL BEFORE IT CAN DECLARE ABSENCE. A fixture daemon that omits this route makes
        // the SDK correctly answer "unknown", so the interop check must model a synced node with an empty mempool.
        // A real monerod omits `tx_hashes` when the pool is empty, so the fixture does the same.
        const hashes = state.poolHashes ?? [];
        return res.end(JSON.stringify(hashes.length ? { tx_hashes: hashes, status: "OK", untrusted: false }
          : { credits: 0, status: "OK", top_hash: "", untrusted: false }));
      }
      res.statusCode = 404;
      res.end("{}");
    } catch {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: "bad request" } }));
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const actualPort = server.address().port;
      resolve({
        server,
        port: actualPort,
        url: "http://127.0.0.1:" + actualPort,
        state,
        calls,
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }),
      });
    });
  });
}
