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
  constructor(userId, pool) {
    this.userId = userId;
    this.pool = pool;
    this.userDir = path.join(USERS_ROOT, userId);
    if (!fs.existsSync(this.userDir)) fs.mkdirSync(this.userDir, { recursive: true });

    this.store = new LocalStore(this.userDir);
    this.zalo = new ZaloManager(this.store, this.userDir);
    this.telegram = new TelegramManager(this.store, this.userDir);
    this.wsClients = new Set();
    this.lastActive = Date.now();
    this.bootstrapped = false;
    this._merging = false;

    for (const mgr of [this.zalo, this.telegram]) {
      mgr.on("status", (st) => {
        this.broadcast("status", st);
        if (st?.connected && st?.selfUid && this.pool) {
          this.pool.handlePlatformAuthenticated(this, st.platform, st.selfUid).catch((err) => {
            console.warn("[Pool] Auto-merge warn:", err.message);
          });
        }
      });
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
  constructor(authStore) {
    this.authStore = authStore;
    this.workspaces = new Map();
    this._gcTimer = setInterval(() => this._evictIdle(), 5 * 60 * 1000);
    if (this._gcTimer.unref) this._gcTimer.unref();
  }

  get(userId) {
    let ws = this.workspaces.get(userId);
    if (!ws) {
      ws = new UserWorkspace(userId, this);
      this.workspaces.set(userId, ws);
      ws.ensureBootstrapped();
    }
    ws.touch();
    return ws;
  }

  /**
   * Automatically merges multiple devices logging into the same Zalo or Telegram UID
   * onto one shared server workspace so Zalo Web sessions never kick each other!
   */
  async handlePlatformAuthenticated(sourceSpace, platform, selfUid) {
    if (!this.authStore || !selfUid || sourceSpace._merging) return;
    const existingWsId = this.authStore.getWorkspaceForPlatformUid(platform, selfUid);

    if (!existingWsId) {
      this.authStore.bindPlatformUidToWorkspace(platform, selfUid, sourceSpace.userId);
      return;
    }

    if (existingWsId === sourceSpace.userId) return;

    // Verify target workspace directory still exists
    const targetDir = path.join(USERS_ROOT, existingWsId);
    if (!fs.existsSync(targetDir)) {
      this.authStore.bindPlatformUidToWorkspace(platform, selfUid, sourceSpace.userId);
      return;
    }

    sourceSpace._merging = true;
    try {
      console.log(
        `[Pool] Tự động gộp thiết bị mới (${sourceSpace.userId}) vào không gian chung (${existingWsId}) cho ${platform}:${selfUid}`
      );
      const targetSpace = this.get(existingWsId);

      if (platform === "zalo") {
        // Grab the freshly authenticated Zalo credentials, stop the duplicate listener, and attach to targetSpace
        const freshCreds = sourceSpace.zalo.lastCreds || sourceSpace.zalo._loadSession();
        sourceSpace.zalo.stopApi();
        sourceSpace.zalo._clearSession();
        if (freshCreds) {
          await targetSpace.zalo.adoptSessionFromCreds(freshCreds);
        }
      } else if (platform === "telegram") {
        const freshSession = sourceSpace.telegram._loadSessionString();
        const freshCfg = sourceSpace.telegram.config;
        await sourceSpace.telegram.disconnectOnly();
        if (freshSession && !targetSpace.telegram.getStatus().connected) {
          if (freshCfg?.apiId && freshCfg?.apiHash && !freshCfg.fromServerDefault) {
            try {
              targetSpace.telegram.saveCredentials(freshCfg.apiId, freshCfg.apiHash);
            } catch (_) {}
          }
          targetSpace.telegram._saveSessionString(freshSession);
          await targetSpace.telegram.reconnectFromSavedSession().catch(() => {});
        }
      }

      const switchToken = this.authStore.createWorkspaceSwitchToken(existingWsId);
      sourceSpace.broadcast("workspace_merged", {
        platform,
        targetWorkspaceId: existingWsId,
        switchToken,
        message: `Đã tự động đồng bộ vào không gian chung của tài khoản ${platform === "zalo" ? "Zalo" : "Telegram"} này — dùng song song nhiều máy không bị đá phiên!`
      });
    } finally {
      sourceSpace._merging = false;
    }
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
