/**
 * Zalo Web Manager using zca-js
 * Supports QR Login, persistent session restore, real-time listener (messages, reactions, undo, typing, seen),
 * friends/groups sync, Cloud của tôi, stickers, attachments, polls, reminders, pin/mute, and more.
 */

const fs = require("fs");
const path = require("path");
const EventEmitter = require("events");
const { Zalo, LoginQRCallbackEventType, ThreadType, Reactions } = require("zca-js");

const REACTION_MAP = {
  "❤️": Reactions.HEART,
  "👍": Reactions.LIKE,
  "😆": Reactions.HAHA,
  "😮": Reactions.WOW,
  "😢": Reactions.CRY,
  "😠": Reactions.ANGRY,
  "/-heart": Reactions.HEART,
  "/-strong": Reactions.LIKE,
  ":>": Reactions.HAHA,
  ":o": Reactions.WOW,
  ":-((": Reactions.CRY,
  ":-h": Reactions.ANGRY
};

const REVERSE_REACTION_MAP = {
  "/-heart": "❤️",
  "/-strong": "👍",
  ":>": "😆",
  ":o": "😮",
  ":-o": "😮",
  ":-((": "😢",
  ":((": "😢",
  ":-h": "😠",
  ">:-|": "😠",
  ":-*": "😘",
  ":')": "😂",
  ":))": "😂",
  "/-ok": "👌",
  "/-thanks": "🙏",
  "/-rose": "🌹",
  "/-beer": "🍻"
};

function parseImageSize(buf) {
  try {
    if (!buf || buf.length < 24) return { width: 1024, height: 768 };
    // PNG
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    // GIF
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    // JPEG SOF0/SOF2
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) {
          i++;
          continue;
        }
        const marker = buf[i + 1];
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
        }
        const len = buf.readUInt16BE(i + 2);
        if (len < 2) break;
        i += 2 + len;
      }
    }
    // WEBP VP8X / VP8
    if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
      const chunk = buf.toString("ascii", 12, 16);
      if (chunk === "VP8X" && buf.length >= 30) {
        const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return { width: w, height: h };
      }
    }
  } catch (_) {}
  return { width: 1024, height: 768 };
}

async function imageMetadataGetter(filePath) {
  const buf = fs.readFileSync(filePath);
  const { width, height } = parseImageSize(buf);
  return { width, height, size: buf.length };
}

function normalizeZaloContent(rawMsg) {
  const data = rawMsg?.data || {};
  const content = data.content;
  const msgType = String(data.msgType || "");
  let text = "";
  const attachments = [];
  let sticker = null;

  if (typeof content === "string") {
    text = content;
  } else if (content && typeof content === "object") {
    if (content.title && typeof content.title === "string") {
      text = content.title;
    } else if (content.description && typeof content.description === "string") {
      text = content.description;
    }

    // Sticker
    if (msgType.includes("sticker") || (content.id && content.catId)) {
      sticker = {
        id: content.id,
        cateId: content.catId || content.cateId,
        type: content.type || 1,
        url: content.stickerUrl || content.thumb || ""
      };
      if (!text) text = "[Sticker]";
    }

    // Image / Photo / Video / Voice / File / Link
    const href = content.href || content.normalUrl || content.hdUrl || content.oriUrl || content.url || "";
    const thumb = content.thumb || content.thumbSrc || "";
    if (href || thumb) {
      let kind = "file";
      if (msgType.includes("photo") || msgType.includes("image") || msgType.includes("gif")) {
        kind = "image";
      } else if (msgType.includes("video")) {
        kind = "video";
      } else if (msgType.includes("voice") || msgType.includes("audio")) {
        kind = "voice";
      } else if (msgType.includes("recommended") || msgType.includes("link")) {
        kind = "link";
      } else if (/\.(png|jpe?g|gif|webp)(\?|$)/i.test(href)) {
        kind = "image";
      }
      attachments.push({
        kind,
        url: href || thumb,
        thumb: thumb || href,
        name: content.title || content.fileName || (kind === "image" ? "Ảnh" : "Tệp đính kèm"),
        size: Number(content.params?.fileSize || content.fileSize || 0)
      });
    }
  }

  let quote = null;
  if (data.quote && (data.quote.msg || data.quote.globalMsgId)) {
    quote = {
      msgId: String(data.quote.globalMsgId || data.quote.cliMsgId || ""),
      senderName: String(data.quote.fromD || data.quote.ownerId || ""),
      text: String(data.quote.msg || "[Tệp đính kèm]")
    };
  }

  return { text, attachments, sticker, quote, msgType };
}

class ZaloManager extends EventEmitter {
  constructor(store, userDir) {
    super();
    this.store = store;
    this.userDir = userDir || store.baseDir;
    this.sessionPath = path.join(this.userDir, "zalo_session.json");
    this.api = null;
    this.listenerStarted = false;
    this.loginInProgress = false;
    this.syncInProgress = false;
    this.hasCipherKey = false;
    this.lastCreds = null;

    this.state = {
      platform: "zalo",
      connected: false,
      status: "disconnected", // disconnected | waiting_scan | scanned | connected | expired | declined | error
      selfUid: "",
      selfName: "",
      selfAvatar: "",
      scannedName: "",
      qrBase64: "",
      error: "",
      listenerActive: false,
      hasSavedSession: fs.existsSync(this.sessionPath),
      updatedAt: Date.now()
    };

    // In-memory directory cache
    this.friendsMap = new Map();
    this.groupsMap = new Map();
    this.onlineUids = new Set();
    this.pinnedIds = new Set();
    this.mutedIds = new Set();
    this.unreadMap = new Map();
    this.userCache = new Map();
  }

  getStatus() {
    return { ...this.state, hasSavedSession: fs.existsSync(this.sessionPath) };
  }

  _touchState(patch) {
    Object.assign(this.state, patch, {
      hasSavedSession: fs.existsSync(this.sessionPath),
      updatedAt: Date.now()
    });
    this.emit("status", this.getStatus());
  }

  _saveSession(creds) {
    try {
      const tmp = `${this.sessionPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(creds, null, 2), "utf8");
      fs.renameSync(tmp, this.sessionPath);
    } catch (err) {
      console.error("[Zalo] Failed saving session:", err.message);
    }
  }

  _loadSession() {
    try {
      if (fs.existsSync(this.sessionPath)) {
        return JSON.parse(fs.readFileSync(this.sessionPath, "utf8"));
      }
    } catch (err) {
      console.error("[Zalo] Failed reading session:", err.message);
    }
    return null;
  }

  _clearSession() {
    try {
      if (fs.existsSync(this.sessionPath)) fs.unlinkSync(this.sessionPath);
    } catch (_) {}
  }

  stopApi() {
    try {
      if (this.api?.listener && typeof this.api.listener.stop === "function") {
        this.api.listener.stop();
      }
    } catch (_) {}
    this.api = null;
    this.listenerStarted = false;
    this._touchState({ connected: false, listenerActive: false });
  }

  /**
   * Take over a freshly authenticated Zalo session (used when a 2nd device logs into the same Zalo UID,
   * automatically merging both devices onto one shared Zalo Web session without kicking Device 1).
   */
  async adoptSessionFromCreds(creds) {
    if (!creds || !creds.cookie || !creds.imei) return false;
    this.lastCreds = creds;
    this._saveSession(creds);
    const res = await this.reconnectFromSavedSession();
    return Boolean(res?.success);
  }

  async startQrLogin() {
    if (this.loginInProgress && this.state.qrBase64) {
      return { success: true, message: "Đang chờ quét mã QR Zalo...", state: this.getStatus() };
    }
    this.loginInProgress = true;
    this.stopApi();
    this._touchState({
      connected: false,
      status: "waiting_scan",
      qrBase64: "",
      scannedName: "",
      error: ""
    });

    const zalo = new Zalo({
      selfListen: true,
      checkUpdate: false,
      logging: false,
      imageMetadataGetter
    });

    zalo
      .loginQR({}, (event) => {
        try {
          if (!event) return;
          if (event.type === LoginQRCallbackEventType.QRCodeGenerated) {
            const img = event.data?.image || "";
            const dataUri = img.startsWith("data:") ? img : img ? `data:image/png;base64,${img}` : "";
            this._touchState({ status: "waiting_scan", qrBase64: dataUri, error: "" });
          } else if (event.type === LoginQRCallbackEventType.QRCodeScanned) {
            this._touchState({
              status: "scanned",
              scannedName: event.data?.display_name || "Người dùng Zalo",
              error: ""
            });
          } else if (event.type === LoginQRCallbackEventType.QRCodeExpired) {
            this.loginInProgress = false;
            this._touchState({
              status: "expired",
              qrBase64: "",
              error: "Mã QR Zalo đã hết hạn. Nhấn tạo lại mã QR."
            });
          } else if (event.type === LoginQRCallbackEventType.QRCodeDeclined) {
            this.loginInProgress = false;
            this._touchState({
              status: "declined",
              qrBase64: "",
              error: "Bạn đã từ chối đăng nhập trên điện thoại."
            });
          } else if (event.type === LoginQRCallbackEventType.GotLoginInfo && event.data) {
            this.lastCreds = event.data;
            this._saveSession(event.data);
          }
        } catch (cbErr) {
          console.error("[Zalo] QR callback error:", cbErr.message);
        }
      })
      .then(async (api) => {
        this.loginInProgress = false;
        await this._attachApi(api);
      })
      .catch((err) => {
        this.loginInProgress = false;
        this._touchState({
          connected: false,
          status: "error",
          qrBase64: "",
          error: err?.message || String(err)
        });
      });

    return { success: true, message: "Đang tạo mã QR Zalo Web...", state: this.getStatus() };
  }

  async reconnectFromSavedSession() {
    const creds = this._loadSession();
    if (!creds || !creds.cookie || !creds.imei) {
      return { success: false, error: "Chưa có phiên Zalo Web đã lưu." };
    }
    this.stopApi();
    try {
      const zalo = new Zalo({
        selfListen: true,
        checkUpdate: false,
        logging: false,
        imageMetadataGetter
      });
      const api = await zalo.login(creds);
      this.lastCreds = creds;
      await this._attachApi(api);
      return { success: true, state: this.getStatus() };
    } catch (err) {
      this._touchState({
        connected: false,
        status: "disconnected",
        error: "Phiên Zalo cũ đã hết hạn: " + (err?.message || err)
      });
      return { success: false, error: this.state.error };
    }
  }

  async logout() {
    try {
      if (this.api && typeof this.api.logout === "function") {
        await this.api.logout().catch(() => {});
      }
    } catch (_) {}
    this.stopApi();
    this._clearSession();
    this.friendsMap.clear();
    this.groupsMap.clear();
    this.onlineUids.clear();
    this.pinnedIds.clear();
    this.mutedIds.clear();
    this._touchState({
      connected: false,
      status: "disconnected",
      selfUid: "",
      selfName: "",
      selfAvatar: "",
      scannedName: "",
      qrBase64: "",
      error: ""
    });
    return { success: true };
  }

  async _attachApi(api) {
    this.api = api;
    let selfUid = "";
    let selfName = "Tài khoản Zalo";
    let selfAvatar = "";

    try {
      if (typeof api.getOwnId === "function") selfUid = String(api.getOwnId() || "");
      if (typeof api.fetchAccountInfo === "function") {
        const info = await api.fetchAccountInfo();
        const prof = info?.profile || info || {};
        selfName = prof.displayName || prof.zaloName || selfName;
        selfAvatar = prof.avatar || prof.avatar240 || "";
        if (!selfUid && (prof.userId || prof.uid)) selfUid = String(prof.userId || prof.uid);
      }
    } catch (err) {
      console.warn("[Zalo] Profile fetch warning:", err.message);
    }

    this._touchState({
      connected: true,
      status: "connected",
      selfUid,
      selfName,
      selfAvatar,
      qrBase64: "",
      error: ""
    });

    // Persist refreshed cookie jar after login so zpw_sek is always up to date
    try {
      if (this.lastCreds && typeof api.getCookie === "function") {
        const jar = api.getCookie();
        const jarJson = typeof jar?.toJSON === "function" ? jar.toJSON() : null;
        if (jarJson && Array.isArray(jarJson.cookies) && jarJson.cookies.length > 0) {
          this.lastCreds = { ...this.lastCreds, cookie: jarJson.cookies };
          this._saveSession(this.lastCreds);
        }
      }
    } catch (_) {}

    this._setupListener(api);
    // Background directory sync
    this.syncDirectory().catch((e) => console.warn("[Zalo] Initial sync warn:", e.message));
  }

  _isSessionInvalidError(err) {
    const msg = String(err?.message || err || "").toLowerCase();
    return (
      msg.includes("zpw_sek") ||
      msg.includes("session") ||
      msg.includes("đăng nhập thất bại") ||
      msg.includes("not logged in") ||
      msg.includes("unauthorized") ||
      msg.includes("cookie")
    );
  }

  _markSessionExpired(reason) {
    this.stopApi();
    this._touchState({
      connected: false,
      status: "expired",
      listenerActive: false,
      error:
        reason ||
        "Phiên Zalo Web đã hết hạn hoặc bị đăng xuất (do mở Zalo Web ở trình duyệt/app khác). Vui lòng quét lại mã QR Zalo."
    });
  }

  _buildMessageObject(rawMsg, threadTypeOverride) {
    const data = rawMsg?.data || {};
    const isGroup =
      threadTypeOverride !== undefined
        ? threadTypeOverride === ThreadType.Group
        : rawMsg.type === ThreadType.Group || rawMsg.type === 1;
    const threadId = String(rawMsg.threadId || data.idTo || data.uidFrom || "");
    const senderId = String(data.uidFrom || (rawMsg.isSelf ? this.state.selfUid : threadId));
    const isSelf = Boolean(rawMsg.isSelf || (this.state.selfUid && senderId === this.state.selfUid));
    const senderInfo = this.friendsMap.get(senderId) || this.userCache.get(senderId);
    const senderName =
      String(data.dName || "") ||
      (isSelf ? this.state.selfName : senderInfo?.name) ||
      senderId;

    const { text, attachments, sticker, quote, msgType } = normalizeZaloContent(rawMsg);
    const ts = Number(data.ts || Date.now());

    return {
      id: String(data.msgId || data.cliMsgId || `${ts}_${Math.random().toString(36).slice(2, 7)}`),
      cliMsgId: String(data.cliMsgId || ""),
      platform: "zalo",
      threadId,
      threadType: isGroup ? "group" : "user",
      senderId,
      senderName,
      senderAvatar: isSelf ? this.state.selfAvatar : senderInfo?.avatar || "",
      isSelf,
      text,
      attachments,
      sticker,
      quote,
      msgType,
      timestamp: ts > 1e12 ? ts : ts * 1000,
      reactions: [],
      isUndone: false,
      rawMeta: {
        msgId: String(data.msgId || ""),
        cliMsgId: String(data.cliMsgId || ""),
        uidFrom: String(data.uidFrom || ""),
        idTo: String(data.idTo || threadId),
        msgType: String(data.msgType || "webchat"),
        st: Number(data.st || 0),
        at: Number(data.at || 0),
        cmd: Number(data.cmd || 0),
        ts: String(data.ts || Date.now()),
        ttl: Number(data.ttl || 0),
        propertyExt: data.propertyExt || {}
      }
    };
  }

  _setupListener(api) {
    if (!api.listener || this.listenerStarted) return;
    this.listenerStarted = true;

    api.listener.on("message", (rawMsg) => {
      try {
        if (!rawMsg || !rawMsg.data) return;
        const msg = this._buildMessageObject(rawMsg);
        if (!msg.threadId) return;
        this.store.upsertMessage("zalo", msg.threadId, msg);
        if (!msg.isSelf) {
          this.unreadMap.set(msg.threadId, (this.unreadMap.get(msg.threadId) || 0) + 1);
        }
        this.emit("message", msg);
      } catch (err) {
        console.error("[Zalo] Message event error:", err.message);
      }
    });

    api.listener.on("old_messages", (rawMsgs, threadType) => {
      try {
        if (!Array.isArray(rawMsgs)) return;
        const grouped = new Map();
        for (const raw of rawMsgs) {
          const msg = this._buildMessageObject(raw, threadType);
          if (!msg.threadId) continue;
          this.store.upsertMessage("zalo", msg.threadId, msg);
          if (!grouped.has(msg.threadId)) grouped.set(msg.threadId, []);
          grouped.get(msg.threadId).push(msg);
        }
        for (const [threadId, msgs] of grouped.entries()) {
          this.emit("history_synced", { platform: "zalo", threadId, count: msgs.length });
        }
      } catch (err) {
        console.warn("[Zalo] old_messages error:", err.message);
      }
    });

    api.listener.on("reaction", (reaction) => {
      try {
        const d = reaction?.data;
        if (!d) return;
        const threadId = String(reaction.threadId || d.idTo || d.uidFrom || "");
        const rIcon = d.content?.rIcon || "";
        const emoji = REVERSE_REACTION_MAP[rIcon] || rIcon || "❤️";
        const targets = d.content?.rMsg || [];
        for (const t of targets) {
          const msgId = String(t.gMsgID || t.cMsgID || "");
          if (!msgId) continue;
          const updated = this.store.addReactionToMessage("zalo", threadId, msgId, {
            emoji,
            uid: String(d.uidFrom || ""),
            name: String(d.dName || "")
          });
          this.emit("reaction", {
            platform: "zalo",
            threadId,
            msgId,
            emoji,
            uid: String(d.uidFrom || ""),
            reactions: updated?.reactions || []
          });
        }
      } catch (err) {
        console.warn("[Zalo] reaction event error:", err.message);
      }
    });

    api.listener.on("undo", (undoEvt) => {
      try {
        const d = undoEvt?.data;
        if (!d) return;
        const threadId = String(undoEvt.threadId || d.idTo || d.uidFrom || "");
        const globalId = String(d.content?.globalMsgId || d.msgId || "");
        const cliId = String(d.content?.cliMsgId || d.cliMsgId || "");
        this.store.markMessageUndone("zalo", threadId, globalId, cliId);
        this.emit("undo", { platform: "zalo", threadId, msgId: globalId, cliMsgId: cliId });
      } catch (err) {
        console.warn("[Zalo] undo event error:", err.message);
      }
    });

    api.listener.on("typing", (typingEvt) => {
      try {
        const d = typingEvt?.data || {};
        const threadId = String(typingEvt.threadId || d.gid || d.uid || "");
        const uid = String(d.uid || threadId);
        const friend = this.friendsMap.get(uid);
        this.emit("typing", {
          platform: "zalo",
          threadId,
          uid,
          name: friend?.name || "Đang nhập...",
          isGroup: Boolean(typingEvt.isGroup)
        });
      } catch (_) {}
    });

    api.listener.on("seen_messages", (seenList) => {
      try {
        if (!Array.isArray(seenList)) return;
        for (const s of seenList) {
          const threadId = String(s.threadId || s.data?.idTo || "");
          if (threadId) {
            this.emit("seen", { platform: "zalo", threadId, data: s.data });
          }
        }
      } catch (_) {}
    });

    api.listener.on("cipher_key", () => {
      this.hasCipherKey = true;
    });

    api.listener.on("connected", () => {
      this._touchState({ listenerActive: true, connected: true, status: "connected", error: "" });
      // Request recent history for both User & Group threads once connected
      setTimeout(() => {
        try {
          if (typeof api.listener.requestOldMessages === "function") {
            api.listener.requestOldMessages(ThreadType.User, null);
            api.listener.requestOldMessages(ThreadType.Group, null);
          }
        } catch (_) {}
      }, 1200);
    });

    api.listener.on("closed", (code, reason) => {
      this.listenerStarted = false;
      this.hasCipherKey = false;
      if (code === 3000 || code === 3003) {
        console.warn(`[Zalo] Phiên bị đăng xuất (code=${code}, reason=${reason || ""})`);
        this._markSessionExpired(
          "Phiên Zalo Web bị ngắt do tài khoản vừa đăng nhập Zalo Web ở nơi khác (Zalo chỉ cho phép 1 phiên Web cùng lúc). Hãy quét lại mã QR."
        );
      } else {
        this._touchState({ listenerActive: false });
      }
    });

    api.listener.on("disconnected", (code) => {
      if (code === 3000 || code === 3003) {
        this._markSessionExpired(
          "Phiên Zalo Web bị ngắt do tài khoản vừa đăng nhập Zalo Web ở nơi khác. Hãy quét lại mã QR."
        );
      }
    });

    api.listener.on("error", (err) => {
      console.error("[Zalo] Listener error:", err?.message || err);
    });

    try {
      api.listener.start({ retryOnClose: true });
      this._touchState({ listenerActive: true });
    } catch (err) {
      this.listenerStarted = false;
      this._touchState({ listenerActive: false, error: "Không bật được listener: " + err.message });
    }
  }

  async syncDirectory() {
    if (!this.api || !this.state.connected) return;

    // 1. Friends
    try {
      if (typeof this.api.getAllFriends === "function") {
        const fList = await this.api.getAllFriends();
        if (Array.isArray(fList)) {
          this.friendsMap.clear();
          for (const f of fList) {
            const uid = String(f.userId || f.uid || f.id || "");
            if (!uid) continue;
            this.friendsMap.set(uid, {
              id: uid,
              platform: "zalo",
              threadId: uid,
              threadType: "user",
              name: f.displayName || f.zaloName || f.username || uid,
              zaloName: f.zaloName || "",
              avatar: f.avatar || "",
              phone: f.phoneNumber || "",
              gender: f.gender,
              status: f.status || ""
            });
          }
        }
      }
    } catch (err) {
      console.warn("[Zalo] getAllFriends warn:", err.message);
    }

    // 2. Groups
    try {
      if (typeof this.api.getAllGroups === "function") {
        const gRes = await this.api.getAllGroups();
        const gridMap = gRes?.gridVerMap || gRes || {};
        const groupIds = Object.keys(gridMap).filter((k) => /^\d+$/.test(k));
        this.groupsMap.clear();

        for (let i = 0; i < groupIds.length; i += 40) {
          const chunk = groupIds.slice(i, i + 40);
          try {
            const infoRes = await this.api.getGroupInfo(chunk);
            const infoMap = infoRes?.gridInfoMap || {};
            for (const gid of chunk) {
              const g = infoMap[gid] || {};
              this.groupsMap.set(gid, {
                id: gid,
                platform: "zalo",
                threadId: gid,
                threadType: "group",
                name: g.name || `Nhóm Zalo ${gid}`,
                avatar: g.fullAvt || g.avt || "",
                memberCount: g.totalMember || (Array.isArray(g.memberIds) ? g.memberIds.length : 0),
                memberIds: g.memberIds || [],
                desc: g.desc || ""
              });
            }
          } catch (_) {
            for (const gid of chunk) {
              this.groupsMap.set(gid, {
                id: gid,
                platform: "zalo",
                threadId: gid,
                threadType: "group",
                name: `Nhóm Zalo ${gid}`,
                avatar: "",
                memberCount: 0
              });
            }
          }
        }
      }
    } catch (err) {
      console.warn("[Zalo] getAllGroups warn:", err.message);
    }

    // 3. Online status, pinned, muted
    try {
      if (typeof this.api.getFriendOnlines === "function") {
        const onl = await this.api.getFriendOnlines();
        this.onlineUids.clear();
        const arr = onl?.onlines || [];
        for (const item of arr) {
          if (item?.userId) this.onlineUids.add(String(item.userId));
        }
      }
    } catch (_) {}

    try {
      if (typeof this.api.getPinConversations === "function") {
        const pins = await this.api.getPinConversations();
        this.pinnedIds.clear();
        for (const id of pins?.conversations || []) {
          this.pinnedIds.add(String(id));
        }
      }
    } catch (_) {}

    try {
      if (typeof this.api.getMute === "function") {
        const m = await this.api.getMute();
        this.mutedIds.clear();
        for (const c of [...(m?.chatInfos || []), ...(m?.groupInfos || [])]) {
          if (c?.id) this.mutedIds.add(String(c.id));
        }
      }
    } catch (_) {}

    this.emit("directory_updated", { platform: "zalo" });
  }

  getConversations() {
    if (!this.state.connected && this.friendsMap.size === 0 && this.groupsMap.size === 0) {
      // Still surface cached threads if any
      const cached = this.store.getAllThreadsForPlatform("zalo");
      return cached.map(({ threadId, lastMessage }) => ({
        key: `zalo:${threadId}`,
        platform: "zalo",
        threadId,
        threadType: lastMessage?.threadType || "user",
        name: lastMessage?.senderName || `Zalo ${threadId}`,
        avatar: lastMessage?.senderAvatar || "",
        online: false,
        pinned: false,
        muted: false,
        unreadCount: 0,
        lastMessage: lastMessage ? this._summarizeMsg(lastMessage) : "",
        lastMessageTime: lastMessage?.timestamp || 0,
        memberCount: 0
      }));
    }

    const map = new Map();

    // Cloud của tôi (Self chat)
    if (this.state.selfUid) {
      const last = this.store.getLastMessage("zalo", this.state.selfUid);
      map.set(this.state.selfUid, {
        key: `zalo:${this.state.selfUid}`,
        platform: "zalo",
        threadId: this.state.selfUid,
        threadType: "user",
        isCloud: true,
        name: "Cloud của tôi",
        avatar: this.state.selfAvatar,
        online: true,
        pinned: true,
        muted: false,
        unreadCount: 0,
        lastMessage: last ? this._summarizeMsg(last) : "Lưu trữ tin nhắn, ảnh, tài liệu cá nhân",
        lastMessageTime: last?.timestamp || Date.now() - 1000,
        memberCount: 0
      });
    }

    for (const [uid, f] of this.friendsMap.entries()) {
      const last = this.store.getLastMessage("zalo", uid);
      map.set(uid, {
        key: `zalo:${uid}`,
        platform: "zalo",
        threadId: uid,
        threadType: "user",
        name: f.name,
        avatar: f.avatar,
        online: this.onlineUids.has(uid),
        pinned: this.pinnedIds.has(uid),
        muted: this.mutedIds.has(uid),
        unreadCount: this.unreadMap.get(uid) || 0,
        lastMessage: last ? this._summarizeMsg(last) : "",
        lastMessageTime: last?.timestamp || 0,
        memberCount: 0
      });
    }

    for (const [gid, g] of this.groupsMap.entries()) {
      const last = this.store.getLastMessage("zalo", gid);
      map.set(gid, {
        key: `zalo:${gid}`,
        platform: "zalo",
        threadId: gid,
        threadType: "group",
        name: g.name,
        avatar: g.avatar,
        online: false,
        pinned: this.pinnedIds.has(gid),
        muted: this.mutedIds.has(gid),
        unreadCount: this.unreadMap.get(gid) || 0,
        lastMessage: last ? this._summarizeMsg(last) : `${g.memberCount || 0} thành viên`,
        lastMessageTime: last?.timestamp || 0,
        memberCount: g.memberCount || 0
      });
    }

    // Any thread in local store (e.g. non-friend strangers who messaged us)
    for (const { threadId, lastMessage } of this.store.getAllThreadsForPlatform("zalo")) {
      if (map.has(threadId)) continue;
      map.set(threadId, {
        key: `zalo:${threadId}`,
        platform: "zalo",
        threadId,
        threadType: lastMessage?.threadType || "user",
        name: lastMessage?.senderName || `Zalo ${threadId}`,
        avatar: lastMessage?.senderAvatar || "",
        online: false,
        pinned: this.pinnedIds.has(threadId),
        muted: this.mutedIds.has(threadId),
        unreadCount: this.unreadMap.get(threadId) || 0,
        lastMessage: lastMessage ? this._summarizeMsg(lastMessage) : "",
        lastMessageTime: lastMessage?.timestamp || 0,
        memberCount: 0
      });
    }

    const list = Array.from(map.values());
    list.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if ((b.lastMessageTime || 0) !== (a.lastMessageTime || 0)) {
        return (b.lastMessageTime || 0) - (a.lastMessageTime || 0);
      }
      return a.name.localeCompare(b.name, "vi");
    });
    return list;
  }

  _summarizeMsg(msg) {
    if (!msg) return "";
    if (msg.isUndone) return "Tin nhắn đã được thu hồi";
    const prefix = msg.isSelf ? "Bạn: " : "";
    if (msg.text) return prefix + msg.text;
    if (msg.sticker) return prefix + "[Sticker]";
    if (msg.attachments?.length) {
      const k = msg.attachments[0].kind;
      if (k === "image") return prefix + "[Hình ảnh]";
      if (k === "video") return prefix + "[Video]";
      if (k === "voice") return prefix + "[Tin nhắn thoại]";
      return prefix + "[Tệp đính kèm]";
    }
    return "";
  }

  getContacts() {
    return {
      friends: Array.from(this.friendsMap.values()).map((f) => ({
        ...f,
        online: this.onlineUids.has(f.id)
      })),
      groups: Array.from(this.groupsMap.values())
    };
  }

  async getMessages(threadId, threadType = "user", limit = 80) {
    this.unreadMap.set(String(threadId), 0);
    // Fetch recent group history via Zalo's cloud message service (replaces deprecated /api/group/history)
    if (this.api && this.state.connected) {
      try {
        if (threadType === "group" && typeof this.api.getCloudMessage === "function") {
          const hist = await this.api.getCloudMessage(String(threadId));
          const items = hist?.groupMsgs || [];
          for (const item of items) {
            const wrapped = item.data ? item : { data: item, threadId: String(threadId), type: ThreadType.Group };
            const m = this._buildMessageObject(wrapped, ThreadType.Group);
            this.store.upsertMessage("zalo", String(threadId), m);
          }
        }
      } catch (err) {
        if (this._isSessionInvalidError(err)) {
          this._markSessionExpired();
        }
      }
    }

    const msgs = this.store.getMessages("zalo", String(threadId), limit);
    // Send seen event for last incoming message
    this._sendSeenLatest(String(threadId), threadType, msgs).catch(() => {});
    return msgs;
  }

  async syncMessagesFromPhone(days = 14) {
    this._requireConnected();
    if (this.syncInProgress) {
      return { success: true, message: "Đang đồng bộ tin nhắn từ điện thoại Zalo..." };
    }
    if (typeof this.api.syncMessages !== "function") {
      throw new Error("Phiên bản zca-js hiện tại chưa hỗ trợ syncMessages.");
    }
    this.syncInProgress = true;
    try {
      const from = Date.now() - Math.max(1, Number(days || 14)) * 24 * 3600 * 1000;
      const res = await this.api.syncMessages({
        from,
        deviceName: "ZaloTele Dual Chat",
        confirmTimeout: 90000
      });
      let totalMsgs = 0;
      for (const conv of res?.conversations || []) {
        const tType = conv.type === ThreadType.Group ? ThreadType.Group : ThreadType.User;
        for (const raw of conv.messages || []) {
          const m = this._buildMessageObject(raw, tType);
          if (m.threadId) {
            this.store.upsertMessage("zalo", m.threadId, m);
            totalMsgs++;
          }
        }
      }
      this.emit("directory_updated", { platform: "zalo" });
      return {
        success: true,
        conversationsCount: (res?.conversations || []).length,
        messagesCount: totalMsgs
      };
    } catch (err) {
      if (this._isSessionInvalidError(err)) {
        this._markSessionExpired();
        throw new Error(this.state.error);
      }
      throw err;
    } finally {
      this.syncInProgress = false;
    }
  }

  async _sendSeenLatest(threadId, threadType, msgs) {
    if (!this.api || !this.state.connected || !msgs.length) return;
    const lastIncoming = [...msgs].reverse().find((m) => !m.isSelf && m.rawMeta?.msgId);
    if (!lastIncoming || typeof this.api.sendSeenEvent !== "function") return;
    const tType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    await this.api.sendSeenEvent([lastIncoming.rawMeta], tType);
  }

  _requireConnected() {
    if (!this.api || !this.state.connected) {
      throw new Error("Zalo Web chưa đăng nhập. Vui lòng quét mã QR trước.");
    }
  }

  async sendMessage({ threadId, threadType = "user", text = "", replyTo = null, files = [] }) {
    this._requireConnected();
    const tType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    const payload = { msg: String(text || "") };

    if (replyTo && replyTo.rawMeta && replyTo.rawMeta.msgId) {
      payload.quote = {
        content: replyTo.text || "",
        msgType: replyTo.rawMeta.msgType || "webchat",
        propertyExt: replyTo.rawMeta.propertyExt || {},
        uidFrom: replyTo.rawMeta.uidFrom || replyTo.senderId || "",
        msgId: replyTo.rawMeta.msgId,
        cliMsgId: replyTo.rawMeta.cliMsgId || replyTo.rawMeta.msgId,
        ts: replyTo.rawMeta.ts || String(replyTo.timestamp || Date.now()),
        ttl: replyTo.rawMeta.ttl || 0
      };
    }

    const localAttachments = [];
    if (files && files.length > 0) {
      const zcaAttachments = [];
      for (const f of files) {
        const buf = fs.readFileSync(f.path);
        const isImg = (f.mimetype || "").startsWith("image/");
        const meta = isImg
          ? { ...parseImageSize(buf), totalSize: buf.length }
          : { totalSize: buf.length };
        zcaAttachments.push({
          data: buf,
          filename: f.originalname || path.basename(f.path),
          metadata: meta
        });
        localAttachments.push({
          kind: isImg ? "image" : (f.mimetype || "").startsWith("audio/") ? "voice" : (f.mimetype || "").startsWith("video/") ? "video" : "file",
          url: `/uploads/${path.basename(f.path)}`,
          thumb: isImg ? `/uploads/${path.basename(f.path)}` : "",
          name: f.originalname || path.basename(f.path),
          size: buf.length
        });
      }
      payload.attachments = zcaAttachments;
    }

    let res;
    try {
      res = await this.api.sendMessage(payload, String(threadId), tType);
    } catch (err) {
      if (this._isSessionInvalidError(err)) {
        this._markSessionExpired(
          "Phiên Zalo Web đã hết hạn hoặc bị đăng xuất ở nơi khác (lỗi zpw_sek). Vui lòng mở mục Zalo và quét lại mã QR!"
        );
        throw new Error(this.state.error);
      }
      throw err;
    }
    const sentId = String(
      res?.message?.msgId || res?.attachment?.[0]?.msgId || Date.now()
    );

    const msgObj = {
      id: sentId,
      cliMsgId: sentId,
      platform: "zalo",
      threadId: String(threadId),
      threadType,
      senderId: this.state.selfUid,
      senderName: this.state.selfName || "Tôi",
      senderAvatar: this.state.selfAvatar,
      isSelf: true,
      text: String(text || ""),
      attachments: localAttachments,
      sticker: null,
      quote: replyTo
        ? { msgId: replyTo.id, senderName: replyTo.senderName, text: replyTo.text || "[Tệp đính kèm]" }
        : null,
      timestamp: Date.now(),
      reactions: [],
      isUndone: false,
      rawMeta: {
        msgId: sentId,
        cliMsgId: sentId,
        uidFrom: this.state.selfUid,
        idTo: String(threadId),
        msgType: "webchat",
        ts: String(Date.now())
      }
    };

    this.store.upsertMessage("zalo", String(threadId), msgObj);
    this.emit("message", msgObj);
    return msgObj;
  }

  async sendSticker({ threadId, threadType = "user", sticker }) {
    this._requireConnected();
    const tType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    const res = await this.api.sendSticker(
      { id: Number(sticker.id), cateId: Number(sticker.cateId), type: Number(sticker.type || 1) },
      String(threadId),
      tType
    );
    const sentId = String(res?.msgId || Date.now());
    const msgObj = {
      id: sentId,
      cliMsgId: sentId,
      platform: "zalo",
      threadId: String(threadId),
      threadType,
      senderId: this.state.selfUid,
      senderName: this.state.selfName || "Tôi",
      senderAvatar: this.state.selfAvatar,
      isSelf: true,
      text: "",
      attachments: [],
      sticker: {
        id: sticker.id,
        cateId: sticker.cateId,
        type: sticker.type || 1,
        url: sticker.url || ""
      },
      quote: null,
      timestamp: Date.now(),
      reactions: [],
      isUndone: false,
      rawMeta: { msgId: sentId, cliMsgId: sentId, uidFrom: this.state.selfUid, idTo: String(threadId) }
    };
    this.store.upsertMessage("zalo", String(threadId), msgObj);
    this.emit("message", msgObj);
    return msgObj;
  }

  async searchStickers(keyword = "hello") {
    this._requireConnected();
    if (typeof this.api.getStickers === "function" && typeof this.api.getStickersDetail === "function") {
      const ids = await this.api.getStickers(keyword || "hello");
      const slice = Array.isArray(ids) ? ids.slice(0, 24) : [];
      if (slice.length === 0) return [];
      const details = await this.api.getStickersDetail(slice);
      return (Array.isArray(details) ? details : []).map((s) => ({
        id: s.id,
        cateId: s.cateId || s.catId,
        type: s.type || 1,
        url: s.stickerWebpUrl || s.stickerUrl || s.stickerSpriteUrl || ""
      }));
    }
    return [];
  }

  async addReaction({ threadId, threadType = "user", msgId, cliMsgId, emoji }) {
    this._requireConnected();
    const tType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    const icon = REACTION_MAP[emoji] || Reactions.HEART;
    await this.api.addReaction(icon, {
      data: { msgId: String(msgId), cliMsgId: String(cliMsgId || msgId) },
      threadId: String(threadId),
      type: tType
    });
    const updated = this.store.addReactionToMessage("zalo", String(threadId), String(msgId), {
      emoji,
      uid: this.state.selfUid,
      name: this.state.selfName
    });
    this.emit("reaction", {
      platform: "zalo",
      threadId: String(threadId),
      msgId: String(msgId),
      emoji,
      uid: this.state.selfUid,
      reactions: updated?.reactions || []
    });
    return { success: true };
  }

  async undoMessage({ threadId, threadType = "user", msgId, cliMsgId }) {
    this._requireConnected();
    const tType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    await this.api.undo({ msgId: String(msgId), cliMsgId: String(cliMsgId || msgId) }, String(threadId), tType);
    this.store.markMessageUndone("zalo", String(threadId), String(msgId), String(cliMsgId || ""));
    this.emit("undo", { platform: "zalo", threadId: String(threadId), msgId: String(msgId), cliMsgId: String(cliMsgId || "") });
    return { success: true };
  }

  async deleteMessage({ threadId, threadType = "user", msgId, cliMsgId, uidFrom, onlyMe = true }) {
    this._requireConnected();
    const tType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    await this.api.deleteMessage(
      {
        data: {
          msgId: String(msgId),
          cliMsgId: String(cliMsgId || msgId),
          uidFrom: String(uidFrom || this.state.selfUid)
        },
        threadId: String(threadId),
        type: tType
      },
      onlyMe
    );
    this.store.removeMessage("zalo", String(threadId), String(msgId));
    this.emit("delete", { platform: "zalo", threadId: String(threadId), msgId: String(msgId) });
    return { success: true };
  }

  async forwardMessage({ targetThreadIds, targetThreadType = "user", text }) {
    this._requireConnected();
    const tType = targetThreadType === "group" ? ThreadType.Group : ThreadType.User;
    const res = await this.api.forwardMessage({ message: String(text) }, targetThreadIds.map(String), tType);
    return { success: true, result: res };
  }

  async sendTyping({ threadId, threadType = "user" }) {
    if (!this.api || !this.state.connected) return;
    const tType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    if (typeof this.api.sendTypingEvent === "function") {
      await this.api.sendTypingEvent(String(threadId), tType).catch(() => {});
    }
  }

  async togglePin({ threadId, threadType = "user", pinned }) {
    this._requireConnected();
    const tType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    await this.api.setPinnedConversations(Boolean(pinned), String(threadId), tType);
    if (pinned) this.pinnedIds.add(String(threadId));
    else this.pinnedIds.delete(String(threadId));
    this.emit("directory_updated", { platform: "zalo" });
    return { success: true, pinned: Boolean(pinned) };
  }

  async toggleMute({ threadId, threadType = "user", muted }) {
    this._requireConnected();
    const tType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    await this.api.setMute(
      { action: muted ? 1 : 3, duration: muted ? -1 : undefined },
      String(threadId),
      tType
    );
    if (muted) this.mutedIds.add(String(threadId));
    else this.mutedIds.delete(String(threadId));
    this.emit("directory_updated", { platform: "zalo" });
    return { success: true, muted: Boolean(muted) };
  }

  async findUserByPhone(phone) {
    this._requireConnected();
    const res = await this.api.findUser(String(phone).trim());
    return {
      uid: String(res.uid || ""),
      name: res.display_name || res.zalo_name || phone,
      avatar: res.avatar || "",
      phone: res.phone || phone,
      gender: res.gender,
      sdob: res.sdob || ""
    };
  }

  async sendFriendRequest(uid, message = "Xin chào, mình kết bạn nhé!") {
    this._requireConnected();
    await this.api.sendFriendRequest(String(message), String(uid));
    return { success: true };
  }

  async createGroup({ name, members }) {
    this._requireConnected();
    const res = await this.api.createGroup({ name: String(name), members: members.map(String) });
    await this.syncDirectory().catch(() => {});
    return { success: true, groupId: res.groupId, result: res };
  }

  async createPoll({ groupId, question, options }) {
    this._requireConnected();
    const res = await this.api.createPoll({ question, options }, String(groupId));
    return { success: true, poll: res };
  }

  async createReminder({ threadId, threadType = "user", title, startTime }) {
    this._requireConnected();
    const tType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    const res = await this.api.createReminder(
      { title: String(title), startTime: Number(startTime || Date.now() + 3600000), emoji: "⏰" },
      String(threadId),
      tType
    );
    return { success: true, reminder: res };
  }

  async changeAlias({ uid, alias }) {
    this._requireConnected();
    await this.api.changeFriendAlias(String(alias), String(uid));
    const f = this.friendsMap.get(String(uid));
    if (f) f.name = String(alias) || f.zaloName;
    this.emit("directory_updated", { platform: "zalo" });
    return { success: true };
  }
}

module.exports = { ZaloManager };
