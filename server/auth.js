/**
 * Multi-user authentication & signed HttpOnly cookie session manager.
 * Stores user credentials securely (scrypt + random salt) in DATA_DIR/users.json.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

function getRootDataDir() {
  const dir = process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : path.join(__dirname, "..", "data");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const ROOT_DATA_DIR = getRootDataDir();
const USERS_FILE = path.join(ROOT_DATA_DIR, "users.json");
const IDENTITY_INDEX_FILE = path.join(ROOT_DATA_DIR, "identity_index.json");
const SECRET_FILE = path.join(ROOT_DATA_DIR, ".session_secret");
const COOKIE_NAME = "zt_sid";

function getSessionSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16) {
    return process.env.SESSION_SECRET.trim();
  }
  try {
    if (fs.existsSync(SECRET_FILE)) {
      const s = fs.readFileSync(SECRET_FILE, "utf8").trim();
      if (s.length >= 16) return s;
    }
  } catch (_) {}
  const generated = crypto.randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(SECRET_FILE, generated, { mode: 0o600 });
  } catch (_) {}
  return generated;
}

const SESSION_SECRET = getSessionSecret();

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, key] = String(stored || "").split(":");
  if (!salt || !key) return false;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const keyBuf = Buffer.from(key, "hex");
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function signToken(payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (data.exp && Date.now() > data.exp) return null;
    return data;
  } catch (_) {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const map = {};
  if (!cookieHeader) return map;
  for (const part of String(cookieHeader).split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      map[k] = decodeURIComponent(v);
    } catch (_) {
      map[k] = v;
    }
  }
  return map;
}

class AuthStore {
  constructor() {
    this.users = this._load();
    this.identityIndex = this._loadIdentityIndex(); // { "zalo:<uid>": workspaceId, "telegram:<uid>": workspaceId }
    this.pairCodes = new Map(); // code (6 digits) -> { workspaceId, createdAt, expiresAt }
  }

  _loadIdentityIndex() {
    try {
      if (fs.existsSync(IDENTITY_INDEX_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(IDENTITY_INDEX_FILE, "utf8"));
        if (parsed && typeof parsed === "object") return parsed;
      }
    } catch (_) {}
    return {};
  }

  _saveIdentityIndex() {
    try {
      const tmp = `${IDENTITY_INDEX_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.identityIndex, null, 2), "utf8");
      fs.renameSync(tmp, IDENTITY_INDEX_FILE);
    } catch (_) {}
  }

  getWorkspaceForPlatformUid(platform, platformUid) {
    if (!platform || !platformUid) return null;
    return this.identityIndex[`${platform}:${String(platformUid)}`] || null;
  }

  bindPlatformUidToWorkspace(platform, platformUid, workspaceId) {
    if (!platform || !platformUid || !workspaceId) return;
    const key = `${platform}:${String(platformUid)}`;
    if (this.identityIndex[key] !== workspaceId) {
      this.identityIndex[key] = workspaceId;
      this._saveIdentityIndex();
    }
  }

  getIdentityObjectByWorkspaceId(workspaceId) {
    const reg = this.getById(workspaceId);
    if (reg) return reg;
    return {
      id: workspaceId,
      username: "",
      displayName: "Không gian dùng chung thiết bị",
      isGuest: true
    };
  }

  createPairCode(workspaceId) {
    // Cleanup expired codes
    const now = Date.now();
    for (const [k, v] of this.pairCodes.entries()) {
      if (v.expiresAt <= now) this.pairCodes.delete(k);
    }
    let code = "";
    for (let i = 0; i < 10; i++) {
      const c = String(crypto.randomInt(100000, 999999));
      if (!this.pairCodes.has(c)) {
        code = c;
        break;
      }
    }
    const expiresAt = now + 3 * 60 * 1000; // 3 minutes
    this.pairCodes.set(code, { workspaceId, createdAt: now, expiresAt });
    return { code, expiresAt };
  }

  consumePairCode(code) {
    const clean = String(code || "").replace(/\s+/g, "");
    const entry = this.pairCodes.get(clean);
    if (!entry) throw new Error("Mã liên kết không hợp lệ hoặc đã được sử dụng.");
    this.pairCodes.delete(clean);
    if (Date.now() > entry.expiresAt) {
      throw new Error("Mã liên kết đã hết hạn (quá 3 phút). Hãy tạo mã mới trên máy đã đăng nhập.");
    }
    return this.getIdentityObjectByWorkspaceId(entry.workspaceId);
  }

  createWorkspaceSwitchToken(targetWorkspaceId) {
    return signToken({
      switchTo: targetWorkspaceId,
      exp: Date.now() + 2 * 60 * 1000 // valid 2 minutes
    });
  }

  verifyWorkspaceSwitchToken(token) {
    const data = verifyToken(token);
    if (!data || !data.switchTo) return null;
    return this.getIdentityObjectByWorkspaceId(data.switchTo);
  }

  _load() {
    try {
      if (fs.existsSync(USERS_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (err) {
      console.warn("[Auth] Failed reading users.json:", err.message);
    }
    return [];
  }

  _save() {
    const tmp = `${USERS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.users, null, 2), "utf8");
    fs.renameSync(tmp, USERS_FILE);
  }

  requiresInviteCode() {
    return Boolean((process.env.INVITE_CODE || "").trim());
  }

  getById(userId) {
    const u = this.users.find((x) => x.id === userId);
    return u ? this._publicUser(u) : null;
  }

  _publicUser(u) {
    return {
      id: u.id,
      username: u.username,
      displayName: u.displayName || u.username,
      isGuest: false,
      createdAt: u.createdAt
    };
  }

  createGuestIdentity() {
    const id = `g_${crypto.randomBytes(8).toString("hex")}`;
    return {
      id,
      username: "",
      displayName: "Không gian trên thiết bị này",
      isGuest: true,
      createdAt: Date.now()
    };
  }

  /**
   * Claim/link an existing guest workspace with a username & password so the user can sync across devices
   * without losing their Zalo/Telegram sessions, chat history, or labels.
   */
  register({ username, password, displayName, inviteCode, existingWorkspaceId }) {
    const requiredInvite = (process.env.INVITE_CODE || "").trim();
    if (requiredInvite && String(inviteCode || "").trim() !== requiredInvite) {
      throw new Error("Mã mời không đúng.");
    }

    const cleanUser = String(username || "").trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,32}$/.test(cleanUser)) {
      throw new Error("Tên đăng nhập phải dài 3–32 ký tự (chữ thường, số, ., _, -).");
    }
    if (String(password || "").length < 4) {
      throw new Error("Mật khẩu phải có ít nhất 4 ký tự.");
    }
    if (this.users.some((u) => u.username === cleanUser)) {
      throw new Error("Tên đăng nhập này đã có người sử dụng.");
    }

    // Reuse the current guest workspace ID if provided and not yet claimed
    let workspaceId = `u_${crypto.randomBytes(8).toString("hex")}`;
    if (
      existingWorkspaceId &&
      /^g_[a-f0-9]{16}$/.test(String(existingWorkspaceId)) &&
      !this.users.some((u) => u.id === existingWorkspaceId)
    ) {
      workspaceId = String(existingWorkspaceId);
    }

    const user = {
      id: workspaceId,
      username: cleanUser,
      displayName: String(displayName || "").trim() || cleanUser,
      passwordHash: hashPassword(password),
      createdAt: Date.now()
    };
    this.users.push(user);
    this._save();
    return this._publicUser(user);
  }

  login({ username, password }) {
    const cleanUser = String(username || "").trim().toLowerCase();
    const user = this.users.find((u) => u.username === cleanUser);
    if (!user || !verifyPassword(password, user.passwordHash)) {
      throw new Error("Sai tên đăng nhập hoặc mật khẩu.");
    }
    return this._publicUser(user);
  }

  issueCookie(res, user, req) {
    const token = signToken({
      uid: user.id,
      username: user.username || "",
      isGuest: Boolean(user.isGuest),
      exp: Date.now() + 365 * 24 * 3600 * 1000 // 1 year persistent device workspace
    });
    const isSecure = Boolean(req?.secure || req?.headers?.["x-forwarded-proto"] === "https");
    const attrs = [
      `${COOKIE_NAME}=${encodeURIComponent(token)}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${365 * 24 * 3600}`
    ];
    if (isSecure) attrs.push("Secure");
    res.setHeader("Set-Cookie", attrs.join("; "));
    return token;
  }

  clearCookie(res) {
    res.setHeader("Set-Cookie", `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  }

  resolveUserFromRequest(req) {
    const cookies = parseCookies(req?.headers?.cookie || "");
    const token = cookies[COOKIE_NAME];
    const decoded = verifyToken(token);
    if (!decoded?.uid) return null;

    // Check if registered/claimed user first
    const registered = this.getById(decoded.uid);
    if (registered) return registered;

    // Otherwise valid signed guest workspace cookie
    if (decoded.isGuest && /^g_[a-f0-9]{16}$/.test(String(decoded.uid))) {
      return {
        id: decoded.uid,
        username: "",
        displayName: "Không gian trên thiết bị này",
        isGuest: true
      };
    }
    return null;
  }

  ensureUserForRequest(req, res) {
    let user = this.resolveUserFromRequest(req);
    if (!user) {
      user = this.createGuestIdentity();
      if (res) this.issueCookie(res, user, req);
    }
    return user;
  }
}

module.exports = {
  AuthStore,
  ROOT_DATA_DIR,
  COOKIE_NAME
};
