/**
 * Local JSON store for persisting chat history, quick messages, settings, and unread/draft state.
 * Uses debounced atomic writes so high-frequency realtime messages don't thrash disk I/O.
 */

const fs = require("fs");
const path = require("path");

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch (err) {
    console.warn(`[Store] Could not read ${path.basename(filePath)}:`, err.message);
  }
  return fallback;
}

function writeJsonAtomic(filePath, data) {
  try {
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch (err) {
    console.error(`[Store] Write failed for ${path.basename(filePath)}:`, err.message);
  }
}

class LocalStore {
  constructor(baseDir) {
    this.baseDir = ensureDir(baseDir || path.join(__dirname, "..", "data"));
    this.uploadDir = ensureDir(path.join(this.baseDir, "uploads"));
    this.mediaCacheDir = ensureDir(path.join(this.baseDir, "media_cache"));
    this.messagesFile = path.join(this.baseDir, "messages_store.json");
    this.metaFile = path.join(this.baseDir, "app_meta.json");

    this.messages = readJsonSafe(this.messagesFile, {}); // key: `${platform}:${threadId}` -> Array<Message>
    this.meta = readJsonSafe(this.metaFile, {
      quickMessages: [
        { id: "qm1", keyword: "/xc", content: "Xin chào! Mình có thể hỗ trợ gì cho bạn?" },
        { id: "qm2", keyword: "/ok", content: "Ok bạn nhé, mình đã nhận được thông tin!" },
        { id: "qm3", keyword: "/cho", content: "Chờ mình một lát nhé, mình đang kiểm tra ngay." },
        { id: "qm4", keyword: "/camon", content: "Cảm ơn bạn rất nhiều ạ! 🙏" }
      ],
      labels: [
        { id: "lbl_khach", name: "Khách hàng", color: "#ef4444" },
        { id: "lbl_cv", name: "Công việc", color: "#0068ff" },
        { id: "lbl_gd", name: "Gia đình", color: "#16a34a" },
        { id: "lbl_ut", name: "Ưu tiên", color: "#f97316" },
        { id: "lbl_bb", name: "Bạn bè", color: "#8b5cf6" }
      ],
      conversationLabels: {}, // key: `${platform}:${threadId}` -> Array<labelId>
      kqxs: {
        enabled: false,
        regions: ["mb"],
        includeLoHeadTail: true,
        headerText: "",
        footerText: "",
        recipients: [], // [{ key, platform, threadId, threadType, name }]
        lastSentDates: {}, // { mb: "09/12/2026" }
        logs: [] // [{ ts, region, date, okCount, failCount, manual, note }]
      },
      pinnedLocal: [],
      mutedLocal: [],
      nicknames: {},
      settings: {
        soundEnabled: true,
        desktopNotifications: true,
        darkMode: false,
        enterToSend: true,
        splitViewDefault: false
      }
    });
    this._msgTimer = null;
    this._metaTimer = null;
  }

  _scheduleMsgSave() {
    if (this._msgTimer) return;
    this._msgTimer = setTimeout(() => {
      this._msgTimer = null;
      writeJsonAtomic(this.messagesFile, this.messages);
    }, 600);
  }

  _scheduleMetaSave() {
    if (this._metaTimer) return;
    this._metaTimer = setTimeout(() => {
      this._metaTimer = null;
      writeJsonAtomic(this.metaFile, this.meta);
    }, 300);
  }

  flushNow() {
    if (this._msgTimer) {
      clearTimeout(this._msgTimer);
      this._msgTimer = null;
      writeJsonAtomic(this.messagesFile, this.messages);
    }
    if (this._metaTimer) {
      clearTimeout(this._metaTimer);
      this._metaTimer = null;
      writeJsonAtomic(this.metaFile, this.meta);
    }
  }

  chatKey(platform, threadId) {
    return `${platform}:${String(threadId)}`;
  }

  getMessages(platform, threadId, limit = 80) {
    const key = this.chatKey(platform, threadId);
    const list = this.messages[key] || [];
    if (limit <= 0 || list.length <= limit) return [...list];
    return list.slice(list.length - limit);
  }

  upsertMessage(platform, threadId, msg) {
    const key = this.chatKey(platform, threadId);
    if (!this.messages[key]) this.messages[key] = [];
    const list = this.messages[key];

    const idx = list.findIndex(
      (m) =>
        (msg.id && m.id === msg.id) ||
        (msg.cliMsgId && m.cliMsgId && m.cliMsgId === msg.cliMsgId)
    );

    if (idx >= 0) {
      list[idx] = { ...list[idx], ...msg, reactions: msg.reactions || list[idx].reactions || [] };
    } else {
      list.push(msg);
      list.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      if (list.length > 400) {
        list.splice(0, list.length - 400);
      }
    }
    this._scheduleMsgSave();
    return idx >= 0 ? list[idx] : msg;
  }

  markMessageUndone(platform, threadId, msgId, cliMsgId) {
    const key = this.chatKey(platform, threadId);
    const list = this.messages[key];
    if (!list) return null;
    const msg = list.find(
      (m) =>
        (msgId && String(m.id) === String(msgId)) ||
        (cliMsgId && String(m.cliMsgId) === String(cliMsgId))
    );
    if (msg) {
      msg.isUndone = true;
      msg.text = "Tin nhắn đã được thu hồi";
      msg.attachments = [];
      msg.sticker = null;
      this._scheduleMsgSave();
    }
    return msg || null;
  }

  removeMessage(platform, threadId, msgId) {
    const key = this.chatKey(platform, threadId);
    const list = this.messages[key];
    if (!list) return false;
    const before = list.length;
    this.messages[key] = list.filter((m) => String(m.id) !== String(msgId));
    if (this.messages[key].length !== before) {
      this._scheduleMsgSave();
      return true;
    }
    return false;
  }

  addReactionToMessage(platform, threadId, msgId, reaction) {
    const key = this.chatKey(platform, threadId);
    const list = this.messages[key];
    if (!list) return null;
    const msg = list.find(
      (m) => String(m.id) === String(msgId) || String(m.cliMsgId) === String(msgId)
    );
    if (!msg) return null;
    if (!Array.isArray(msg.reactions)) msg.reactions = [];
    const existing = msg.reactions.find(
      (r) => r.emoji === reaction.emoji && String(r.uid || "") === String(reaction.uid || "")
    );
    if (!existing) {
      msg.reactions.push(reaction);
    }
    this._scheduleMsgSave();
    return msg;
  }

  getLastMessage(platform, threadId) {
    const key = this.chatKey(platform, threadId);
    const list = this.messages[key];
    if (!list || list.length === 0) return null;
    return list[list.length - 1];
  }

  getAllThreadsForPlatform(platform) {
    const prefix = `${platform}:`;
    const result = [];
    for (const key of Object.keys(this.messages)) {
      if (!key.startsWith(prefix)) continue;
      const threadId = key.slice(prefix.length);
      const list = this.messages[key];
      const last = list[list.length - 1] || null;
      result.push({ threadId, lastMessage: last, count: list.length });
    }
    return result;
  }

  getQuickMessages() {
    return this.meta.quickMessages || [];
  }

  saveQuickMessages(items) {
    this.meta.quickMessages = items;
    this._scheduleMetaSave();
    return this.meta.quickMessages;
  }

  getLabels() {
    if (!Array.isArray(this.meta.labels)) {
      this.meta.labels = [
        { id: "lbl_khach", name: "Khách hàng", color: "#ef4444" },
        { id: "lbl_cv", name: "Công việc", color: "#0068ff" },
        { id: "lbl_gd", name: "Gia đình", color: "#16a34a" },
        { id: "lbl_ut", name: "Ưu tiên", color: "#f97316" },
        { id: "lbl_bb", name: "Bạn bè", color: "#8b5cf6" }
      ];
    }
    return this.meta.labels;
  }

  saveLabels(labels) {
    this.meta.labels = Array.isArray(labels) ? labels : [];
    const validIds = new Set(this.meta.labels.map((l) => l.id));
    if (this.meta.conversationLabels) {
      for (const k of Object.keys(this.meta.conversationLabels)) {
        this.meta.conversationLabels[k] = (this.meta.conversationLabels[k] || []).filter((id) => validIds.has(id));
      }
    }
    this._scheduleMetaSave();
    return this.meta.labels;
  }

  getConversationLabels() {
    if (!this.meta.conversationLabels || typeof this.meta.conversationLabels !== "object") {
      this.meta.conversationLabels = {};
    }
    return this.meta.conversationLabels;
  }

  setConversationLabels(chatKey, labelIds) {
    if (!this.meta.conversationLabels) this.meta.conversationLabels = {};
    const validIds = new Set(this.getLabels().map((l) => l.id));
    const clean = Array.from(new Set((labelIds || []).filter((id) => validIds.has(id))));
    if (clean.length === 0) delete this.meta.conversationLabels[chatKey];
    else this.meta.conversationLabels[chatKey] = clean;
    this._scheduleMetaSave();
    return this.meta.conversationLabels;
  }

  getKqxsConfig() {
    const def = {
      enabled: false,
      regions: ["mb"],
      includeLoHeadTail: true,
      headerText: "",
      footerText: "",
      recipients: [],
      lastSentDates: {},
      logs: []
    };
    if (!this.meta.kqxs || typeof this.meta.kqxs !== "object") {
      this.meta.kqxs = def;
    }
    return {
      ...def,
      ...this.meta.kqxs,
      regions: Array.isArray(this.meta.kqxs.regions) && this.meta.kqxs.regions.length ? this.meta.kqxs.regions : ["mb"],
      recipients: Array.isArray(this.meta.kqxs.recipients) ? this.meta.kqxs.recipients : [],
      lastSentDates: this.meta.kqxs.lastSentDates && typeof this.meta.kqxs.lastSentDates === "object" ? this.meta.kqxs.lastSentDates : {},
      logs: Array.isArray(this.meta.kqxs.logs) ? this.meta.kqxs.logs : []
    };
  }

  updateKqxsConfig(patch) {
    const cur = this.getKqxsConfig();
    const next = { ...cur };
    if (typeof patch.enabled === "boolean") next.enabled = patch.enabled;
    if (Array.isArray(patch.regions)) {
      const valid = patch.regions.filter((r) => ["mb", "mt", "mn"].includes(r));
      next.regions = valid.length ? Array.from(new Set(valid)) : ["mb"];
    }
    if (typeof patch.includeLoHeadTail === "boolean") next.includeLoHeadTail = patch.includeLoHeadTail;
    if (typeof patch.headerText === "string") next.headerText = patch.headerText.slice(0, 300);
    if (typeof patch.footerText === "string") next.footerText = patch.footerText.slice(0, 300);
    if (Array.isArray(patch.recipients)) {
      next.recipients = patch.recipients
        .filter((r) => r && r.platform && r.threadId)
        .map((r) => ({
          key: `${r.platform}:${String(r.threadId)}`,
          platform: String(r.platform),
          threadId: String(r.threadId),
          threadType: String(r.threadType || "user"),
          name: String(r.name || r.threadId)
        }));
    }
    if (patch.lastSentDates && typeof patch.lastSentDates === "object") {
      next.lastSentDates = { ...cur.lastSentDates, ...patch.lastSentDates };
    }
    this.meta.kqxs = next;
    this._scheduleMetaSave();
    return this.getKqxsConfig();
  }

  appendKqxsLog(entry) {
    const cur = this.getKqxsConfig();
    const logs = [entry, ...(cur.logs || [])].slice(0, 30);
    this.meta.kqxs = { ...cur, logs };
    this._scheduleMetaSave();
    return this.getKqxsConfig();
  }

  getSettings() {
    return this.meta.settings || {};
  }

  updateSettings(patch) {
    this.meta.settings = { ...(this.meta.settings || {}), ...patch };
    this._scheduleMetaSave();
    return this.meta.settings;
  }
}

module.exports = {
  LocalStore
};
