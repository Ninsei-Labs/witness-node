// SIGNED CHECKPOINTS FOR A FIXED SLICE.
//
// The slice is already complete and chain-linked; the checkpoint makes the operator's answer durable. The client
// pins the operator's raw Ed25519 public key and verifies this signature before it counts any transaction. The
// signed message is a newline-delimited canonical string, so the SDK can rebuild the exact bytes without JSON
// serialization differences.
//
// The Merkle root covers `(height, block hash, num_txes, txids)` for every block in the slice. An odd node is
// promoted unchanged, which is the usual tree rule and must stay identical in the SDK verifier.
import { createHash, createPublicKey, sign } from "node:crypto";

export const WITNESS_CHECKPOINT_VERSION = 2;
export const WITNESS_CHECKPOINT_DOMAIN = "ninsei-witness-checkpoint-v2";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest();

function blockLeaf(height, hash, numTxes, txids) {
  const list = Array.isArray(txids) ? txids.map((txid) => String(txid).replace(/^0x/, "").toLowerCase()) : [];
  const count = numTxes === undefined || numTxes === null ? list.length : Number(numTxes);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("witness checkpoint: bad transaction count");
  return sha256(Buffer.from(WITNESS_CHECKPOINT_DOMAIN + ":leaf\n" + Number(height) + "\n" +
    String(hash).toLowerCase() + "\n" + count + "\n" + list.join("\n"), "utf8"));
}

export function witnessSliceRoot(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) throw new Error("witness checkpoint: no blocks");
  let level = blocks.map((block) => blockLeaf(block.height, block.hash, block.num_txes, block.txids));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(i + 1 < level.length ? sha256(Buffer.concat([level[i], level[i + 1]])) : level[i]);
    }
    level = next;
  }
  return level[0].toString("hex");
}

export function witnessCheckpointMessage(slice) {
  const tip = slice.tip === null || slice.tip === undefined ? "none" : Number(slice.tip.height) + ":" + String(slice.tip.hash).toLowerCase();
  return [
    WITNESS_CHECKPOINT_DOMAIN,
    String(slice.network),
    String(slice.grid),
    String(slice.slice),
    String(slice.from),
    String(slice.to),
    slice.complete === true ? "1" : "0",
    witnessSliceRoot(slice.blocks),
    tip,
  ].join("\n");
}

export function rawPublicKeyHex(privateKey) {
  const publicKey = createPublicKey(privateKey);
  if (publicKey.asymmetricKeyType !== "ed25519") {
    throw new Error("witness checkpoint: the operator key must be Ed25519");
  }
  const der = publicKey.export({ type: "spki", format: "der" });
  if (der.length < 32) throw new Error("witness checkpoint: public key is too short");
  return Buffer.from(der.subarray(der.length - 32)).toString("hex");
}

/** Attach the signed checkpoint to a slice. The caller owns the private key and never logs it. */
export function signWitnessSlice(slice, privateKey) {
  if (!privateKey) throw new Error("witness checkpoint: signing key is required");
  const operatorKey = rawPublicKeyHex(privateKey);
  const root = witnessSliceRoot(slice.blocks);
  const checkpoint = {
    version: WITNESS_CHECKPOINT_VERSION,
    network: String(slice.network),
    grid: Number(slice.grid),
    slice: Number(slice.slice),
    root,
    tip: slice.tip === null || slice.tip === undefined ? null : { height: Number(slice.tip.height), hash: String(slice.tip.hash).toLowerCase() },
    operatorKey,
    signature: sign(null, Buffer.from(witnessCheckpointMessage({ ...slice, tip: slice.tip }), "utf8"), privateKey).toString("hex"),
  };
  return { ...slice, checkpoint };
}
