/**
 * Per-user workspace pool.
 * Each registered web user gets a completely isolated LocalStore, ZaloManager, TelegramManager,
 * upload folder, media cache, and WebSocket broadcast channel.
 * Includes idle eviction to keep RAM usage low on Render.
 */

const fs = require("fs");
const path = require("path");
const { ROOT_DATA_DIR } = require("./auth");
const { LocalStore } = require("./store");
const { ZaloManager } = require("./zaloManager");
const { TelegramManager } = require("./telegramManager");

const USERS_ROOT = path.join(ROOT_DATA_DIR, "users");
if (!fs.existsSync(USERS_ROOT)) fs.mkdirSync(USERS_ROOT, { recursive: true });

const IDLE_MINUTES = Math.max(5, parseInt(process.env.IDLE_TIMEOUT_MINUTES || "45", 10));

class UserWorkspace {
  constructor(userId) {
    this.userId = userId;
    this.userDir = path.join(USERS_ROOT, userId);
    if (!fs.existsSync(this.userDir)) fs.mkdirSync(this.userDir, { recursive: true });

    this.store = new LocalStore(this.userDir);
    this.zalo = new ZaloManager(this.store, this.userDir);
    this.telegram = new TelegramManager(this.store, this.userDir);
    this.wsClients = new Set();
    this.lastActive = Date.now();
    this.bootstrapped = false;

    for (const mgr of [this.zalo, this.telegram]) {
      mgr.on("status", (st) => this.broadcast("status", st));
      mgr.on("message", (msg) => this.broadcast("message", msg));
      mgr.on("reaction", (evt) => this.broadcast("reaction", evt));
      mgr.on("undo", (evt) => this.broadcast("undo", evt));
      mgr.on("delete", (evt) => this.broadcast("delete", evt));
      mgr.on("typing", (evt) => this.broadcast("typing", evt));
      mgr.on("seen", (evt) => this.broadcast("seen", evt));
      mgr.on("directory_updated", (evt) => this.broadcast("directory_updated", evt));
      mgr.on("history_synced", (evt) => this.broadcast("history_synced", evt));
    }
  }

  touch() {
    this.lastActive = Date.now();
  }

  broadcast(type, payload) {
    const frame = JSON.stringify({ type, payload, ts: Date.now() });
    for (const client of this.wsClients) {
      if (client.readyState === 1) {
        try {
          client.send(frame);
        } catch (_) {}
      }
    }
  }

  ensureBootstrapped() {
    if (this.bootstrapped) return;
    this.bootstrapped = true;

    if (this.zalo.getStatus().hasSavedSession && !this.zalo.getStatus().connected) {
      this.zalo.reconnectFromSavedSession().catch(() => {});
    }
    if (
      this.telegram.getStatus().hasSavedSession &&
      this.telegram.getStatus().hasCredentials &&
      !this.telegram.getStatus().connected
    ) {
      this.telegram.reconnectFromSavedSession().catch(() => {});
    }
  }

  async dispose() {
    try {
      this.store.flushNow();
    } catch (_) {}
    try {
      this.zalo.stopApi();
    } catch (_) {}
    try {
      await this.telegram.disconnectOnly();
    } catch (_) {}
    for (const ws of this.wsClients) {
      try {
        ws.close();
      } catch (_) {}
    }
    this.wsClients.clear();
  }
}

class WorkspacePool {
  constructor() {
    this.workspaces = new Map();
    this._gcTimer = setInterval(() => this._evictIdle(), 5 * 60 * 1000);
    if (this._gcTimer.unref) this._gcTimer.unref();
  }

  get(userId) {
    let ws = this.workspaces.get(userId);
    if (!ws) {
      ws = new UserWorkspace(userId);
      this.workspaces.set(userId, ws);
      ws.ensureBootstrapped();
    }
    ws.touch();
    return ws;
  }

  async _evictIdle() {
    const now = Date.now();
    const maxIdleMs = IDLE_MINUTES * 60 * 1000;
    for (const [uid, space] of this.workspaces.entries()) {
      if (space.wsClients.size === 0 && now - space.lastActive > maxIdleMs) {
        console.log(`[Pool] Đưa workspace không hoạt động vào ngủ đông để tiết kiệm RAM: ${uid}`);
        this.workspaces.delete(uid);
        await space.dispose();
      }
    }
  }

  flushAll() {
    for (const space of this.workspaces.values()) {
      space.store.flushNow();
    }
  }

  stats() {
    return {
      activeWorkspaces: this.workspaces.size,
      idleTimeoutMinutes: IDLE_MINUTES
    };
  }
}

module.exports = { WorkspacePool, USERS_ROOT };
