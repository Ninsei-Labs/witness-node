#!/usr/bin/env node
// THE TRANSACTION ROUTE MUST FIT THE TEST STAND'S 128 MiB CONTAINER.
//
// This check runs the real witness entry point as a child, so the number it reads is the process that serves
// traffic rather than the test runner. A stand-in daemon answers the SDK's full 100-transaction batch with
// exactly 2 MiB and with one byte over that published limit. On Linux the child's VmRSS is sampled while two
// requests overlap; another child with one daemon slot proves that capacity is refused by name and that the
// admitted request still finishes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const LIMIT = 2 * 1024 * 1024;
const BUDGET_KB = 128 * 1024;
const TXIDS = Array.from({ length: 100 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
const problems = [];
const check = (condition, message) => {
  if (condition) console.log("  ok    " + message);
  else problems.push(message);
};

function readRequest(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch (error) { reject(error); }
    });
    req.on("error", reject);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function answerFor(txids, { bytes = LIMIT, missEvery = 0, status = "OK", untrusted = false } = {}) {
  const known = missEvery ? txids.filter((_, i) => (i + 1) % missEvery !== 0) : txids;
  const missed = missEvery ? txids.filter((_, i) => (i + 1) % missEvery === 0) : [];
  const shape = {
    txs_as_json: known.map((txid) => JSON.stringify({ txid, version: 2 })),
    txs: known.map((txid) => ({ tx_hash: txid, block_height: 105, confirmations: 16, in_pool: false })),
    status,
    untrusted,
    ...(missed.length ? { missed_txs: missed } : {}),
  };
  const withPad = (length) => JSON.stringify({ ...shape, pad: "x".repeat(length) });
  const padding = bytes - Buffer.byteLength(withPad(0));
  if (padding < 0) throw new Error("the transaction fixture is smaller than " + bytes + " bytes");
  const answer = withPad(padding);
  if (Buffer.byteLength(answer) !== bytes) throw new Error("the transaction fixture is not exactly " + bytes + " bytes");
  return answer;
}

async function startDaemon() {
  const state = { bytes: LIMIT, missEvery: 0, status: "OK", untrusted: false, declared: true, delayMs: 0 };
  let seen = 0;
  const waiters = [];
  const server = createServer(async (req, res) => {
    try {
      if (req.url !== "/get_transactions") {
        res.statusCode = 404;
        return res.end("{}");
      }
      const body = await readRequest(req);
      seen += 1;
      for (const wake of waiters.splice(0)) wake();
      const text = answerFor(Array.isArray(body.txs_hashes) ? body.txs_hashes : [],
        { bytes: state.bytes, missEvery: state.missEvery, status: state.status, untrusted: state.untrusted });
      if (state.delayMs) await sleep(state.delayMs);
      res.setHeader("content-type", "application/json");
      if (state.declared) {
        res.setHeader("content-length", String(Buffer.byteLength(text)));
        return res.end(text);
      }
      // A chunked answer has no Content-Length; the witness must still cap it while reading.
      for (let at = 0; at < text.length; at += 8192) {
        res.write(text.slice(at, at + 8192));
        if (state.delayMs) await sleep(1);
      }
      return res.end();
    } catch {
      // THIS IS A TEST FIXTURE, NOT A SERVICE. A failed fixture must make the request fail without copying
      // its internal error into the HTTP answer a security scan sees as information exposure.
      res.statusCode = 500;
      res.end(JSON.stringify({ error: "fixture-failed" }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    url: "http://127.0.0.1:" + address.port,
    state,
    get seen() { return seen; },
    nextRequest() {
      return new Promise((resolve) => {
        if (seen > 0 && waiters.length === 0) return resolve();
        waiters.push(resolve);
      });
    },
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function startWitness(env) {
  const port = await freePort();
  const child = spawn(process.execPath, ["witness-server.mjs"], {
    cwd: ROOT,
    env: { ...process.env, ...env, WITNESS_DEFAULT_HOST: "127.0.0.1", WITNESS_DEFAULT_PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const line = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("witness did not start: " + stderr)), 10_000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const first = buffer.slice(0, newline).trim();
      try {
        const event = JSON.parse(first);
        if (event.event === "witness_serving") {
          clearTimeout(timer);
          resolve(event);
          return;
        }
      } catch { /* a non-JSON line is not the startup line */ }
      if (first) {
        clearTimeout(timer);
        reject(new Error("unexpected witness output: " + first + " " + stderr));
      }
    });
  });
  const base = "http://127.0.0.1:" + line.port;
  for (let i = 0; i < 100; i += 1) {
    try {
      const live = await fetch(base + "/live");
      if (live.status === 200) break;
    } catch { /* the listener may not be accepting yet */ }
    await sleep(10);
  }
  return {
    child,
    base,
    stop: async () => {
      child.kill("SIGTERM");
      await once(child, "exit");
    },
  };
}

function rssKb(pid) {
  if (process.platform !== "linux") return null;
  try {
    const status = readFileSync("/proc/" + pid + "/status", "utf8");
    const match = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

async function call(base, txids) {
  const response = await fetch(base + "/get_transactions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ txs_hashes: txids, decode_as_json: true }),
  });
  let body = null;
  try { body = await response.json(); } catch { /* the status is asserted by the caller */ }
  return { status: response.status, body };
}

function assertFullAnswer(answer, txids) {
  check(answer.status === 200, "the full batch is served");
  check(answer.body && Array.isArray(answer.body.txs_as_json) && answer.body.txs_as_json.length === txids.length,
    "the full batch carries one body per hash");
  if (!answer.body || !Array.isArray(answer.body.txs_as_json) || !Array.isArray(answer.body.txs)) return;
  check(answer.body.txs_as_json.every((text, i) => {
    try { return JSON.parse(text).txid === txids[i]; } catch { return false; }
  }), "each body stays paired with its own hash");
  check(answer.body.txs.every((tx, i) => tx.tx_hash === txids[i]), "each metadata row stays paired with its own hash");
}

const daemon = await startDaemon();
const witness = await startWitness({ WITNESS_XMR_DAEMON: daemon.url, WITNESS_NETWORK: "stagenet", WITNESS_MAX_INFLIGHT: "4" });
let capDaemon = null;
let capWitness = null;
try {
  const idle = rssKb(witness.child.pid);
  if (idle === null) console.log("  skip  the container memory budget (Linux /proc is not available)");
  else check(idle <= BUDGET_KB, "the idle witness is already inside the 128 MiB budget");

  daemon.state.delayMs = 60;
  const monitor = { max: idle || 0 };
  const timer = idle === null ? null : setInterval(() => {
    const current = rssKb(witness.child.pid);
    if (current !== null && current > monitor.max) monitor.max = current;
  }, 5);
  const [first, second] = await Promise.all([call(witness.base, TXIDS), call(witness.base, TXIDS)]);
  if (timer) clearInterval(timer);
  assertFullAnswer(first, TXIDS);
  assertFullAnswer(second, TXIDS);
  if (idle !== null) check(monitor.max <= BUDGET_KB,
    "two overlapping 2 MiB reads stay inside the 128 MiB budget (peak " + monitor.max + " kB)");

  daemon.state.delayMs = 0;
  daemon.state.missEvery = 2;
  const mixedAnswer = await call(witness.base, TXIDS);
  check(mixedAnswer.status === 200 && mixedAnswer.body && Array.isArray(mixedAnswer.body.missed_txs)
    && mixedAnswer.body.missed_txs.length === 50,
    "a mixed hit/miss answer names the missing hashes");
  if (mixedAnswer.body && Array.isArray(mixedAnswer.body.txs_as_json) && Array.isArray(mixedAnswer.body.missed_txs)) {
    const returned = mixedAnswer.body.txs_as_json.map((text) => JSON.parse(text).txid);
    const missed = mixedAnswer.body.missed_txs;
    check(returned.length === 50 && missed.length === 50
      && returned.every((txid) => TXIDS.includes(txid))
      && missed.every((txid) => TXIDS.includes(txid))
      && returned.every((txid) => !missed.includes(txid))
      && returned.concat(missed).length === TXIDS.length,
    "each mixed body and each missing hash is accounted for exactly once");
  }

  for (const declared of [true, false]) {
    daemon.state.missEvery = 0;
    daemon.state.declared = declared;
    daemon.state.bytes = LIMIT + 1;
    const over = await call(witness.base, TXIDS);
    check(over.status === 502 && over.body && over.body.code === "bad-daemon-answer"
      && over.body.params && over.body.params.why === "response-too-large",
    "one byte over the answer cap is refused" + (declared ? " (declared)" : " (chunked)"));
  }
  daemon.state.bytes = LIMIT;
  daemon.state.declared = true;
  const afterRefusal = await call(witness.base, TXIDS);
  assertFullAnswer(afterRefusal, TXIDS);

  const tooMany = Array.from({ length: 101 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
  const overCount = await call(witness.base, tooMany);
  check(overCount.status === 400, "one hash over the published count is refused");

  const capDaemonLocal = await startDaemon();
  capDaemon = capDaemonLocal;
  capDaemonLocal.state.delayMs = 100;
  capWitness = await startWitness({ WITNESS_XMR_DAEMON: capDaemonLocal.url, WITNESS_NETWORK: "stagenet", WITNESS_MAX_INFLIGHT: "1" });
  const admitted = call(capWitness.base, TXIDS);
  await capDaemonLocal.nextRequest();
  const refused = await call(capWitness.base, TXIDS);
  check(refused.status === 503 && refused.body && refused.body.code === "busy",
    "a second read over the in-flight ceiling is refused by name");
  assertFullAnswer(await admitted, TXIDS);
  assertFullAnswer(await call(capWitness.base, TXIDS), TXIDS);
  await capDaemonLocal.close();
  capDaemon = null;
} finally {
  await witness.stop();
  if (capWitness) await capWitness.stop();
  if (capDaemon) await capDaemon.close();
  await daemon.close();
}

if (problems.length) {
  console.error("\n" + problems.length + " transaction budget problem(s):");
  for (const problem of problems) console.error("  - " + problem);
  process.exit(1);
}
console.log("\ntransaction memory budget: ok");
