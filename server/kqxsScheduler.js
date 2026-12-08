/**
 * Daily KQXS Auto-Send Scheduler (per-user isolated).
 * Checks every 30 seconds during Vietnam drawing windows (UTC+7):
 * - Miền Nam: 16:30 - 20:00
 * - Miền Trung: 17:30 - 20:30
 * - Miền Bắc: 18:25 - 22:00
 * Automatically wakes sleeping workspaces that have kqxs.enabled=true and sends once per day per region.
 */

const fs = require("fs");
const path = require("path");
const { USERS_ROOT } = require("./workspacePool");
const { getVietnamNow, fetchRegionKqxs, formatKqxsMessage, isWithinDrawingWindow } = require("./kqxsService");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class KqxsScheduler {
  constructor(pool) {
    this.pool = pool;
    this._timer = null;
    this._running = false;
    this._inFlightKeys = new Set(); // prevent duplicate concurrent sends for same user+region+date
  }

  start() {
    if (this._timer) return;
    // Check every 30 seconds
    this._timer = setInterval(() => {
      this._tick().catch((err) => console.error("[KQXS Scheduler] Tick error:", err.message));
    }, 30 * 1000);
    if (this._timer.unref) this._timer.unref();
    console.log("[KQXS Scheduler] Đã bật bộ quét tự động gửi KQXS hàng ngày (giờ VN UTC+7).");
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  _discoverUserIdsWithEnabledKqxs() {
    const ids = new Set();
    // 1. Active workspaces in memory
    for (const [uid, space] of this.pool.workspaces.entries()) {
      const cfg = space.store.getKqxsConfig();
      if (cfg.enabled && cfg.recipients.length > 0) ids.add(uid);
    }
    // 2. Sleeping workspaces on disk
    try {
      if (fs.existsSync(USERS_ROOT)) {
        for (const entry of fs.readdirSync(USERS_ROOT, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const uid = entry.name;
          if (ids.has(uid) || this.pool.workspaces.has(uid)) continue;
          const metaFile = path.join(USERS_ROOT, uid, "app_meta.json");
          if (!fs.existsSync(metaFile)) continue;
          try {
            const raw = JSON.parse(fs.readFileSync(metaFile, "utf8"));
            if (raw?.kqxs?.enabled && Array.isArray(raw.kqxs.recipients) && raw.kqxs.recipients.length > 0) {
              ids.add(uid);
            }
          } catch (_) {}
        }
      }
    } catch (_) {}
    return Array.from(ids);
  }

  async _tick() {
    if (this._running) return;
    this._running = true;
    try {
      const vnNow = getVietnamNow();
      const userIds = this._discoverUserIdsWithEnabledKqxs();
      if (userIds.length === 0) return;

      for (const uid of userIds) {
        const space = this.pool.get(uid);
        const cfg = space.store.getKqxsConfig();
        if (!cfg.enabled || cfg.recipients.length === 0) continue;

        for (const region of cfg.regions) {
          if (!isWithinDrawingWindow(region, vnNow)) continue;
          if (cfg.lastSentDates[region] === vnNow.dateSlash) continue;

          const lockKey = `${uid}:${region}:${vnNow.dateSlash}`;
          if (this._inFlightKeys.has(lockKey)) continue;

          // Fetch today's result (strictly today, complete only)
          const res = await fetchRegionKqxs(region, vnNow.dateSlash, { allowFallbackLatest: false });
          if (!res.success || !res.isComplete) continue;

          // Ensure at least one target platform is connected (give newly woken workspace a moment)
          const needsZalo = cfg.recipients.some((r) => r.platform === "zalo");
          const needsTg = cfg.recipients.some((r) => r.platform === "telegram");
          if (
            (needsZalo && !space.zalo.getStatus().connected && space.zalo.getStatus().hasSavedSession) ||
            (needsTg && !space.telegram.getStatus().connected && space.telegram.getStatus().hasSavedSession)
          ) {
            await sleep(4000);
          }

          this._inFlightKeys.add(lockKey);
          try {
            await this.sendKqxsForWorkspace(space, region, {
              manual: false,
              dateStr: vnNow.dateSlash,
              allowFallbackLatest: false,
              prefetchedResult: res
            });
          } finally {
            this._inFlightKeys.delete(lockKey);
          }
        }
      }
    } finally {
      this._running = false;
    }
  }

  async sendKqxsForWorkspace(
    workspace,
    region = "mb",
    { manual = true, dateStr = null, allowFallbackLatest = false, prefetchedResult = null } = {}
  ) {
    const cfg = workspace.store.getKqxsConfig();
    if (!cfg.recipients || cfg.recipients.length === 0) {
      throw new Error("Danh sách người nhận KQXS đang trống. Hãy chọn ít nhất 1 người nhận/nhóm trước.");
    }

    const result =
      prefetchedResult ||
      (await fetchRegionKqxs(region, dateStr, { allowFallbackLatest }));

    if (!result.success || !result.isComplete) {
      throw new Error(result.error || "Chưa có kết quả xổ số đầy đủ.");
    }

    const text = formatKqxsMessage(result, {
      includeLoHeadTail: cfg.includeLoHeadTail,
      headerText: cfg.headerText,
      footerText: cfg.footerText
    });

    let okCount = 0;
    let failCount = 0;
    const errors = [];

    for (let i = 0; i < cfg.recipients.length; i++) {
      const r = cfg.recipients[i];
      try {
        if (r.platform === "zalo") {
          await workspace.zalo.sendMessage({
            threadId: r.threadId,
            threadType: r.threadType || "user",
            text
          });
        } else if (r.platform === "telegram") {
          await workspace.telegram.sendMessage({
            threadId: r.threadId,
            text
          });
        } else {
          throw new Error(`Nền tảng không hỗ trợ: ${r.platform}`);
        }
        okCount++;
      } catch (err) {
        failCount++;
        errors.push(`${r.name} (${r.platform}): ${err?.message || err}`);
      }
      if (i < cfg.recipients.length - 1) await sleep(600);
    }

    const vnNow = getVietnamNow();
    // Mark date as sent if automatic and at least 1 message succeeded
    if (!manual && okCount > 0) {
      workspace.store.updateKqxsConfig({
        lastSentDates: { [result.region]: result.date }
      });
    }

    const logEntry = {
      ts: Date.now(),
      timeLabel: `${vnNow.timeStr} ${vnNow.dateSlash}`,
      region: result.region,
      regionLabel: result.regionLabel,
      resultDate: result.date,
      okCount,
      failCount,
      manual: Boolean(manual),
      errors: errors.slice(0, 5)
    };
    const updatedCfg = workspace.store.appendKqxsLog(logEntry);
    workspace.broadcast("kqxs_updated", { config: updatedCfg, lastRun: logEntry });

    return {
      success: okCount > 0,
      result,
      messageText: text,
      okCount,
      failCount,
      errors,
      config: updatedCfg
    };
  }
}

module.exports = { KqxsScheduler };
