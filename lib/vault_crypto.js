"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
}

function resolveVaultKey(dataDir) {
  ensureDir(dataDir);
  const envKey = (process.env.FSFX_VAULT_KEY || "").trim();
  if (envKey) {
    if (/^[0-9a-fA-F]{64}$/.test(envKey)) {
      return Buffer.from(envKey, "hex");
    }
    return crypto.createHash("sha256").update(envKey, "utf8").digest();
  }
  const keyFile = path.join(dataDir, ".vault_key");
  if (fs.existsSync(keyFile)) {
    const raw = fs.readFileSync(keyFile, "utf8").trim();
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      return Buffer.from(raw, "hex");
    }
    return crypto.createHash("sha256").update(raw, "utf8").digest();
  }
  const generated = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, generated.toString("hex") + "\n", { mode: 0o600 });
  try { fs.chmodSync(keyFile, 0o600); } catch (_) {}
  return generated;
}

function buildAad(ownerUserId, accountId) {
  return `flowstatefx:${String(ownerUserId || "").trim()}:${String(accountId || "").trim()}`;
}

function encryptJson(plainObj, keyBuf, aadString) {
  if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== 32) {
    throw new Error("VAULT_KEY_INVALID_LENGTH");
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", keyBuf, iv);
  if (aadString) {
    cipher.setAAD(Buffer.from(String(aadString), "utf8"));
  }
  const plaintext = Buffer.from(JSON.stringify(plainObj || {}), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    aad: String(aadString || ""),
    ciphertext: encrypted.toString("base64"),
  };
}

function decryptJson(envelope, keyBuf, expectedAad) {
  if (!envelope || envelope.alg !== "aes-256-gcm") {
    throw new Error("VAULT_ENVELOPE_INVALID");
  }
  if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== 32) {
    throw new Error("VAULT_KEY_INVALID_LENGTH");
  }
  const aad = expectedAad != null ? String(expectedAad) : String(envelope.aad || "");
  if (expectedAad != null && envelope.aad && envelope.aad !== aad) {
    throw new Error("VAULT_AAD_MISMATCH");
  }
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", keyBuf, iv);
  if (aad) {
    decipher.setAAD(Buffer.from(aad, "utf8"));
  }
  decipher.setAuthTag(tag);
  const plainBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plainBuf.toString("utf8"));
}

function atomicWriteJson(filePath, dataObj, mode = 0o600) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const payload = JSON.stringify(dataObj, null, 2) + "\n";
  const fd = fs.openSync(tmpPath, "w", mode);
  try {
    fs.writeSync(fd, payload, 0, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
  try { fs.chmodSync(filePath, mode); } catch (_) {}
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (_) {
    return fallback;
  }
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input || "", "utf8").digest("hex");
}

function hmacSha256Hex(secret, message) {
  return crypto.createHmac("sha256", String(secret || "")).update(String(message || ""), "utf8").digest("hex");
}

function timingSafeEqualHex(a, b) {
  const s1 = String(a || "").trim().toLowerCase();
  const s2 = String(b || "").trim().toLowerCase();
  if (!s1 || s1.length !== s2.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(s1, "utf8"), Buffer.from(s2, "utf8"));
  } catch (_) {
    return false;
  }
}

function maskSecret(val) {
  const s = String(val || "");
  if (!s) return "";
  if (s.length <= 6) return "******";
  return `${s.slice(0, 3)}***${s.slice(-3)}`;
}

module.exports = {
  ensureDir,
  resolveVaultKey,
  buildAad,
  encryptJson,
  decryptJson,
  atomicWriteJson,
  readJsonSafe,
  sha256Hex,
  hmacSha256Hex,
  timingSafeEqualHex,
  maskSecret,
};
