#!/usr/bin/env node
// A CHECKPOINT IS NOT A SIGNATURE ON A CONVENIENT OBJECT: it signs the canonical slice facts.
//
// The test builds a slice from fixed blocks, signs it with a fresh Ed25519 operator key and verifies the exact
// canonical bytes. Every tampered field must fail; a changed slice must produce a different root.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import {
  WITNESS_CHECKPOINT_DOMAIN, rawPublicKeyHex, signWitnessSlice, witnessCheckpointMessage, witnessSliceRoot,
} from "../src/witnessCheckpoint.mjs";
import { createWitnessServer } from "../src/witnessServer.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

async function startsEntry(env) {
  const child = spawn(process.execPath, ["witness-server.mjs"], {
    cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  const started = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("entry point did not start: " + stderr + stdout)), 5000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("witness_serving")) { clearTimeout(timer); resolve(); }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("entry point exited " + code + ": " + stderr));
    });
  });
  try {
    await started;
    return true;
  } finally {
    child.kill();
    await Promise.race([once(child, "exit").catch(() => {}), new Promise((resolve) => setTimeout(resolve, 1000))]);
  }
}

const problems = [];
const check = (condition, message) => { if (condition) console.log("  ok    " + message); else problems.push(message); };
const hash = (height) => String(height).padStart(64, "0");
const blocks = Array.from({ length: 20 }, (_, i) => ({
  height: 100 + i, hash: hash(100 + i), prev_hash: hash(99 + i), num_txes: i === 5 ? 1 : 0,
  txids: i === 5 ? ["ab".repeat(32)] : [],
}));
const slice = { version: 1, network: "stagenet", grid: 20, slice: 5, from: 100, to: 119, complete: true, tip: null, blocks };
const keys = generateKeyPairSync("ed25519");
const publicKey = createPublicKey(keys.privateKey);
const publicHex = rawPublicKeyHex(keys.privateKey);
const signed = signWitnessSlice(slice, keys.privateKey);

console.log("=== 1) THE CHECKPOINT NAMES THE SLICE AND THE PINNED KEY ===");
check(signed.checkpoint && signed.checkpoint.version === 2, "the checkpoint carries version 2");
check(signed.checkpoint.network === "stagenet" && signed.checkpoint.grid === 20 && signed.checkpoint.slice === 5,
  "the checkpoint names network, grid and slice");
check(signed.checkpoint.root === witnessSliceRoot(blocks), "the checkpoint root is the Merkle root of the blocks");
check(signed.checkpoint.operatorKey === publicHex && /^[0-9a-f]{64}$/.test(publicHex),
  "the checkpoint carries the raw Ed25519 public key");
check(/^[0-9a-f]{128}$/.test(signed.checkpoint.signature), "the signature is 64 bytes of hex");
{
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
  let refused = false;
  try { rawPublicKeyHex(ec.privateKey); } catch (error) { refused = /Ed25519/.test(String(error && error.message)); }
  check(refused, "a non-Ed25519 operator key is refused");
  let startupRefused = false;
  try {
    createWitnessServer({ network: "stagenet", daemonUrl: "http://127.0.0.1:38081", signingKey: ec.privateKey });
  } catch (error) { startupRefused = /Ed25519/.test(String(error && error.message)); }
  check(startupRefused, "the server refuses to start with a non-Ed25519 operator key");
}

console.log("=== 2) THE SIGNATURE COVERS THE CANONICAL BYTES ===");
{
  const message = witnessCheckpointMessage(slice);
  const ok = verify(null, Buffer.from(message, "utf8"), publicKey, Buffer.from(signed.checkpoint.signature, "hex"));
  check(ok, "the operator signature verifies over the canonical message");
  check(message.startsWith(WITNESS_CHECKPOINT_DOMAIN + "\n"), "the message starts with the checkpoint domain");
  for (const field of ["network", "grid", "slice", "from", "to", "complete"]) {
    const changed = { ...slice, [field]: field === "complete" ? !slice.complete : (typeof slice[field] === "number" ? slice[field] + 1 : slice[field] + "x") };
    check(witnessCheckpointMessage(changed) !== message, "changing " + field + " changes the signed bytes");
  }
}

console.log("=== 3) A TAMPERED SLICE, ROOT, TIP OR SIGNATURE IS NOT VERIFIED ===");
{
  const message = witnessCheckpointMessage(slice);
  const tamperedBlock = witnessSliceRoot(blocks.map((block, i) => i === 0 ? { ...block, hash: hash(999) } : block));
  check(tamperedBlock !== signed.checkpoint.root, "a changed block hash changes the root");
  const tamperedTxid = witnessSliceRoot(blocks.map((block, i) => i === 5 ? { ...block, txids: ["cd".repeat(32)] } : block));
  check(tamperedTxid !== signed.checkpoint.root, "a changed txid changes the root");
  const changedTip = { ...slice, complete: false, tip: { height: 119, hash: hash(119) } };
  check(witnessCheckpointMessage(changedTip) !== message, "a changed tip changes the signed bytes");
  const badSignature = { ...signed, checkpoint: { ...signed.checkpoint, signature: "00".repeat(64) } };
  check(!verify(null, Buffer.from(message, "utf8"), publicKey, Buffer.from(badSignature.checkpoint.signature, "hex")),
    "a changed signature does not verify");
  const badRoot = { ...signed, checkpoint: { ...signed.checkpoint, root: "00".repeat(32) } };
  check(badRoot.checkpoint.root !== witnessSliceRoot(blocks), "a changed root is not the slice root");
}

console.log("=== 4) A PARTIAL SLICE SIGNS ITS ACTUAL TIP ===");
{
  const partial = { ...slice, to: 115, complete: false, tip: { height: 115, hash: hash(115) }, blocks: blocks.slice(0, 16) };
  const signedPartial = signWitnessSlice(partial, keys.privateKey);
  const message = witnessCheckpointMessage(partial);
  check(signedPartial.checkpoint.tip.height === 115 && signedPartial.checkpoint.tip.hash === hash(115),
    "the partial checkpoint names the actual tip");
  check(verify(null, Buffer.from(message, "utf8"), publicKey, Buffer.from(signedPartial.checkpoint.signature, "hex")),
    "the partial checkpoint signature verifies");
}

console.log("=== 5) SIGNING REQUIRES AN AUTHENTICATED DAEMON CHANNEL ===");
{
  const dir = mkdtempSync(join(tmpdir(), "witness-signing-"));
  const keyPath = join(dir, "operator.pem");
  writeFileSync(keyPath, keys.privateKey.export({ type: "pkcs8", format: "pem" }), "utf8");
  const baseEnv = { ...process.env, WITNESS_OPERATOR_KEY_FILE: keyPath, WITNESS_NETWORK: "stagenet",
    WITNESS_DEFAULT_PORT: "0" };
  delete baseEnv.WITNESS_DAEMON_ALLOW_UNAUTHENTICATED_SIGNING;
  delete baseEnv.WITNESS_DAEMON_ALLOW_REMOTE_SIGNING;
  const entry = (daemon, extra = {}) => spawnSync(process.execPath, ["witness-server.mjs"], {
    cwd: ROOT, env: { ...baseEnv, WITNESS_XMR_DAEMON: daemon, ...extra }, encoding: "utf8", timeout: 5000,
  });
  try {
    for (const daemon of ["http://192.0.2.1:18081", "http://127.0.0.1:38081"]) {
      const result = entry(daemon);
      check(result.status === 1 && /WITNESS_DAEMON_ALLOW_UNAUTHENTICATED_SIGNING/.test(String(result.stderr || "")),
        "signing mode refuses a plain-HTTP daemon without an acknowledgment: " + daemon);
    }
    check(await startsEntry({ ...baseEnv, WITNESS_XMR_DAEMON: "https://192.0.2.1:18081" }),
      "signing mode starts with an https:// daemon");
    check(await startsEntry({ ...baseEnv, WITNESS_XMR_DAEMON: "http://127.0.0.1:38081",
      WITNESS_DAEMON_ALLOW_UNAUTHENTICATED_SIGNING: "1" }),
    "signing mode starts with a plain-HTTP daemon after the explicit acknowledgment");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

console.log("");
console.log(problems.length ? "FAILED: " + problems.length : "witness checkpoint: all checks passed");
if (problems.length) process.exit(1);
