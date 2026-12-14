"use strict";

const crypto = require("crypto");
const path = require("path");
const { atomicWriteJson, readJsonSafe, timingSafeEqualHex } = require("./vault_crypto");

const ALL_STRATEGIES = [
  "first_engulfing",
  "half_prev_close",
  "magic_levels",
  "macd_hist_color",
  "scalper_pro",
];
const DEFAULT_TRADER_STRATEGIES = ["first_engulfing", "half_prev_close"];

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let output = "";
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str) {
  const clean = String(str || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function computeTotpCode(base32Secret, timestampMs = Date.now(), stepSec = 30) {
  const key = base32Decode(base32Secret);
  if (!key.length) return "";
  const counter = Math.floor(timestampMs / 1000 / stepSec);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac("sha1", key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, "0");
}

function verifyTotpCode(base32Secret, code, timestampMs = Date.now(), windowSteps = 1) {
  const normalized = String(code || "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(normalized)) return false;
  for (let w = -windowSteps; w <= windowSteps; w++) {
    const expected = computeTotpCode(base32Secret, timestampMs + w * 30000);
    if (expected && timingSafeEqualHex(expected, normalized)) {
      return true;
    }
  }
  return false;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !String(storedHash).startsWith("scrypt:")) return false;
  const parts = String(storedHash).split(":");
  if (parts.length !== 3) return false;
  const derived = crypto.scryptSync(String(password), parts[1], 64).toString("hex");
  return timingSafeEqualHex(derived, parts[2]);
}

class AuthStore {
  constructor(dataDir, opts = {}) {
    this.dataDir = dataDir;
    this.usersFile = path.join(dataDir, "fsfx_users.json");
    this.permsFile = path.join(dataDir, "fsfx_permissions.json");
    this.sessionSecret =
      opts.sessionSecret ||
      process.env.FSFX_SESSION_SECRET ||
      crypto.randomBytes(32).toString("hex");
    this.pushChallenges = new Map(); // username -> { code, expiresAt, lastSentAt }
    this._ensureBootstrap();
  }

  _loadUsers() {
    const doc = readJsonSafe(this.usersFile, { schemaVersion: 1, users: [] });
    return Array.isArray(doc.users) ? doc.users : [];
  }

  _saveUsers(users) {
    atomicWriteJson(this.usersFile, {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      users,
    });
  }

  _loadPerms() {
    return readJsonSafe(this.permsFile, { schemaVersion: 1, byUserId: {} });
  }

  _savePerms(doc) {
    atomicWriteJson(this.permsFile, {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      byUserId: doc.byUserId || {},
    });
  }

  _ensureBootstrap() {
    const users = this._loadUsers();
    if (users.length === 0) {
      const adminUser = (process.env.FSFX_ADMIN_USER || "admin").trim();
      const adminPass = (process.env.FSFX_ADMIN_PASSWORD || "FlowStateFx!2026").trim();
      const totpSecret = (process.env.FSFX_ADMIN_TOTP_SECRET || generateTotpSecret()).trim();
      const owner = {
        id: "usr_owner",
        username: adminUser,
        displayName: "Desk Administrator",
        role: "admin",
        passwordHash: hashPassword(adminPass),
        totpSecret,
        totpRequired: process.env.FSFX_DISABLE_TOTP === "true" ? false : true,
        telegramChatId: (process.env.FSFX_TELEGRAM_CHAT_ID || "").trim(),
        createdAt: new Date().toISOString(),
      };
      this._saveUsers([owner]);
      const perms = this._loadPerms();
      perms.byUserId[owner.id] = {
        allowPropHub: true,
        allowedStrategies: [...ALL_STRATEGIES],
      };
      this._savePerms(perms);
    }
  }

  listUsers() {
    return this._loadUsers().map((u) => ({
      id: u.id,
      username: u.username,
      displayName: u.displayName || u.username,
      role: u.role,
      totpRequired: Boolean(u.totpRequired),
      hasTelegramPush: Boolean(u.telegramChatId),
      permissions: this.getPermissions(u.id, u.role),
      createdAt: u.createdAt,
    }));
  }

  findByUsername(username) {
    const target = String(username || "").trim().toLowerCase();
    return this._loadUsers().find((u) => u.username.toLowerCase() === target) || null;
  }

  findById(userId) {
    return this._loadUsers().find((u) => u.id === userId) || null;
  }

  createUser({ username, password, displayName, role = "trader", allowPropHub = false, allowedStrategies = null, telegramChatId = "" }) {
    const cleanUser = String(username || "").trim();
    if (!/^[a-zA-Z0-9._-]{3,32}$/.test(cleanUser)) {
      throw new Error("INVALID_USERNAME");
    }
    if (!password || String(password).length < 8) {
      throw new Error("PASSWORD_TOO_SHORT");
    }
    const users = this._loadUsers();
    if (users.some((u) => u.username.toLowerCase() === cleanUser.toLowerCase())) {
      throw new Error("USERNAME_EXISTS");
    }
    const id = `usr_${crypto.randomBytes(6).toString("hex")}`;
    const totpSecret = generateTotpSecret();
    const record = {
      id,
      username: cleanUser,
      displayName: String(displayName || cleanUser).trim().slice(0, 48),
      role: role === "admin" ? "admin" : "trader",
      passwordHash: hashPassword(password),
      totpSecret,
      totpRequired: true,
      telegramChatId: String(telegramChatId || "").trim(),
      createdAt: new Date().toISOString(),
    };
    users.push(record);
    this._saveUsers(users);
    this.setPermissions(id, {
      allowPropHub: record.role === "admin" ? true : Boolean(allowPropHub),
      allowedStrategies:
        record.role === "admin"
          ? [...ALL_STRATEGIES]
          : Array.isArray(allowedStrategies)
          ? allowedStrategies.filter((s) => ALL_STRATEGIES.includes(s))
          : [...DEFAULT_TRADER_STRATEGIES],
    });
    return {
      id: record.id,
      username: record.username,
      role: record.role,
      totpSecret,
      otpauthUri: `otpauth://totp/FlowStateFx:${encodeURIComponent(record.username)}?secret=${totpSecret}&issuer=FlowStateFx`,
    };
  }

  getPermissions(userId, role = "trader") {
    if (role === "admin") {
      return { allowPropHub: true, allowedStrategies: [...ALL_STRATEGIES] };
    }
    const doc = this._loadPerms();
    const entry = doc.byUserId && doc.byUserId[userId];
    if (!entry) {
      return { allowPropHub: false, allowedStrategies: [...DEFAULT_TRADER_STRATEGIES] };
    }
    return {
      allowPropHub: Boolean(entry.allowPropHub),
      allowedStrategies: Array.isArray(entry.allowedStrategies)
        ? entry.allowedStrategies.filter((s) => ALL_STRATEGIES.includes(s))
        : [...DEFAULT_TRADER_STRATEGIES],
    };
  }

  setPermissions(userId, { allowPropHub, allowedStrategies }) {
    const doc = this._loadPerms();
    doc.byUserId = doc.byUserId || {};
    const prev = doc.byUserId[userId] || {
      allowPropHub: false,
      allowedStrategies: [...DEFAULT_TRADER_STRATEGIES],
    };
    doc.byUserId[userId] = {
      allowPropHub: allowPropHub !== undefined ? Boolean(allowPropHub) : Boolean(prev.allowPropHub),
      allowedStrategies: Array.isArray(allowedStrategies)
        ? allowedStrategies.filter((s) => ALL_STRATEGIES.includes(s))
        : prev.allowedStrategies,
    };
    this._savePerms(doc);
    return doc.byUserId[userId];
  }

  issuePushCode(username, password) {
    const user = this.findByUsername(username);
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return { ok: false, error: "INVALID_CREDENTIALS" };
    }
    const now = Date.now();
    const prev = this.pushChallenges.get(user.username.toLowerCase());
    if (prev && now - prev.lastSentAt < 30000) {
      return {
        ok: false,
        error: "PUSH_COOLDOWN",
        retryAfterSec: Math.ceil((30000 - (now - prev.lastSentAt)) / 1000),
      };
    }
    const code = String(crypto.randomInt(100000, 999999));
    this.pushChallenges.set(user.username.toLowerCase(), {
      code,
      expiresAt: now + 90000,
      lastSentAt: now,
    });
    return {
      ok: true,
      code,
      ttlSec: 90,
      telegramChatId: user.telegramChatId || (process.env.FSFX_TELEGRAM_CHAT_ID || "").trim(),
      username: user.username,
    };
  }

  authenticate(username, password, totpCode) {
    const user = this.findByUsername(username);
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return { ok: false, error: "INVALID_CREDENTIALS" };
    }
    if (user.totpRequired && process.env.FSFX_DISABLE_TOTP !== "true") {
      const code = String(totpCode || "").trim();
      let valid2fa = verifyTotpCode(user.totpSecret, code);
      if (!valid2fa) {
        const ch = this.pushChallenges.get(user.username.toLowerCase());
        if (ch && Date.now() <= ch.expiresAt && timingSafeEqualHex(ch.code, code)) {
          valid2fa = true;
          this.pushChallenges.delete(user.username.toLowerCase());
        }
      }
      if (!valid2fa) {
        return { ok: false, error: "INVALID_TOTP" };
      }
    }
    const token = this.signSessionToken(user);
    return {
      ok: true,
      token,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        permissions: this.getPermissions(user.id, user.role),
      },
    };
  }

  signSessionToken(user) {
    const payload = {
      uid: user.id,
      usr: user.username,
      role: user.role,
      exp: Date.now() + 12 * 3600 * 1000,
    };
    const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = crypto.createHmac("sha256", this.sessionSecret).update(b64).digest("base64url");
    return `${b64}.${sig}`;
  }

  verifySessionToken(token) {
    if (!token || typeof token !== "string" || !token.includes(".")) return null;
    const [b64, sig] = token.split(".");
    const expected = crypto.createHmac("sha256", this.sessionSecret).update(b64).digest("base64url");
    if (!timingSafeEqualHex(sig, expected)) return null;
    try {
      const payload = JSON.parse(Buffer.from(b64, "base64url").toString("utf8"));
      if (!payload || !payload.uid || Date.now() > Number(payload.exp || 0)) return null;
      const user = this.findById(payload.uid);
      if (!user) return null;
      return {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        permissions: this.getPermissions(user.id, user.role),
      };
    } catch (_) {
      return null;
    }
  }
}

module.exports = {
  AuthStore,
  ALL_STRATEGIES,
  DEFAULT_TRADER_STRATEGIES,
  generateTotpSecret,
  computeTotpCode,
  verifyTotpCode,
  hashPassword,
  verifyPassword,
};
