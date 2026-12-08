/**
 * Telegram Web Manager using GramJS (telegram / MTProto)
 * Supports:
 * - QR Code login (just like web.telegram.org) + 2FA password support
 * - Phone number + OTP code + 2FA password login
 * - Persistent StringSession auto-reconnect
 * - Full dialog list (private chats, groups, channels, Saved Messages)
 * - Real-time messages, edits, deletes, typing events
 * - Send text, reply, forward, files/images/voice, reactions, edit, revoke/delete, markAsRead, pin, mute, contacts, search, create group
 * - Cached avatar & media streaming
 */

const fs = require("fs");
const path = require("path");
const EventEmitter = require("events");
const QRCode = require("qrcode");
const { TelegramClient, Api } = require("telegram");
const { StringSession } = require("telegram/sessions");
const { NewMessage, Raw } = require("telegram/events");

function safeStringId(val) {
  if (val === undefined || val === null) return "";
  return String(val.value !== undefined ? val.value : val);
}

function getDialogDisplayName(entity, dialogTitle = "") {
  if (dialogTitle) return dialogTitle;
  if (!entity) return "Telegram Chat";
  if (entity.title) return entity.title;
  const parts = [entity.firstName, entity.lastName].filter(Boolean);
  if (parts.length) return parts.join(" ");
  if (entity.username) return `@${entity.username}`;
  return `User ${safeStringId(entity.id)}`;
}

function detectThreadType(dialog) {
  if (dialog?.isChannel) return dialog.isGroup ? "group" : "channel";
  if (dialog?.isGroup) return "group";
  return "user";
}

function summarizeTelegramMedia(msg) {
  if (!msg || !msg.media) return [];
  const media = msg.media;
  const cls = media.className || "";
  const peerId = safeStringId(msg.chatId);
  const msgId = String(msg.id);
  const mediaUrl = `/api/telegram/media/${encodeURIComponent(peerId)}/${encodeURIComponent(msgId)}`;

  if (cls === "MessageMediaPhoto") {
    return [{ kind: "image", url: mediaUrl, thumb: mediaUrl, name: `photo_${msgId}.jpg`, size: 0 }];
  }
  if (cls === "MessageMediaDocument" && media.document) {
    const doc = media.document;
    const mime = doc.mimeType || "";
    const attrs = doc.attributes || [];
    let fileName = "";
    let isVoice = false;
    let isSticker = false;
    for (const a of attrs) {
      if (a.className === "DocumentAttributeFilename" && a.fileName) fileName = a.fileName;
      if (a.className === "DocumentAttributeAudio" && a.voice) isVoice = true;
      if (a.className === "DocumentAttributeSticker") isSticker = true;
    }
    let kind = "file";
    if (isSticker) kind = "sticker";
    else if (isVoice || mime.startsWith("audio/")) kind = "voice";
    else if (mime.startsWith("image/")) kind = "image";
    else if (mime.startsWith("video/")) kind = "video";

    return [
      {
        kind,
        url: mediaUrl,
        thumb: kind === "image" || kind === "sticker" ? mediaUrl : "",
        name: fileName || `${kind}_${msgId}`,
        mime,
        size: Number(doc.size?.value || doc.size || 0)
      }
    ];
  }
  if (cls === "MessageMediaWebPage" && media.webpage?.url) {
    return [
      {
        kind: "link",
        url: media.webpage.url,
        thumb: "",
        name: media.webpage.title || media.webpage.url,
        size: 0
      }
    ];
  }
  return [];
}

function extractTelegramReactions(msg) {
  const results = msg?.reactions?.results || [];
  const out = [];
  for (const r of results) {
    const emoji = r.reaction?.emoticon || "";
    if (!emoji) continue;
    for (let i = 0; i < Math.min(r.count || 1, 20); i++) {
      out.push({ emoji, uid: i === 0 && r.chosenOrder !== undefined ? "self" : `tg_${i}` });
    }
  }
  return out;
}

class TelegramManager extends EventEmitter {
  constructor(store, userDir) {
    super();
    this.store = store;
    this.userDir = userDir || store.baseDir;
    this.configPath = path.join(this.userDir, "telegram_config.json");
    this.sessionPath = path.join(this.userDir, "telegram_session.txt");
    this.mediaCacheDir = store.mediaCacheDir || path.join(this.userDir, "media_cache");
    if (!fs.existsSync(this.mediaCacheDir)) fs.mkdirSync(this.mediaCacheDir, { recursive: true });

    this.client = null;
    this.loginInProgress = false;
    this.pendingCodeResolver = null;
    this.pendingPasswordResolver = null;
    this.pendingCancelReject = null;

    this.config = this._loadConfig();
    this.dialogsMap = new Map(); // threadId -> normalized conversation + entity ref
    this.contactsList = [];

    this.state = {
      platform: "telegram",
      connected: false,
      status: "disconnected", // disconnected | waiting_scan | waiting_code | need_password | connected | error
      hasCredentials: Boolean(this.config.apiId && this.config.apiHash),
      usingServerDefaultCreds: Boolean(this.config.fromServerDefault),
      apiId: this.config.fromServerDefault ? "" : this.config.apiId || "",
      selfUid: "",
      selfName: "",
      selfUsername: "",
      selfPhone: "",
      selfAvatar: "",
      qrBase64: "",
      qrExpires: 0,
      passwordHint: "",
      loginMode: "", // qr | phone
      error: "",
      hasSavedSession: this._hasSavedSession(),
      updatedAt: Date.now()
    };
  }

  _loadConfig() {
    try {
      if (fs.existsSync(this.configPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.configPath, "utf8"));
        const apiId = Number(parsed.apiId || 0) || "";
        const apiHash = String(parsed.apiHash || "").trim();
        if (apiId && apiHash) {
          return { apiId, apiHash, fromServerDefault: false };
        }
      }
    } catch (_) {}
    const defId = Number(process.env.DEFAULT_TELEGRAM_API_ID || process.env.TELEGRAM_API_ID || 0) || "";
    const defHash = String(process.env.DEFAULT_TELEGRAM_API_HASH || process.env.TELEGRAM_API_HASH || "").trim();
    return {
      apiId: defId,
      apiHash: defHash,
      fromServerDefault: Boolean(defId && defHash)
    };
  }

  saveCredentials(apiId, apiHash) {
    const cleanId = Number(String(apiId || "").trim());
    const cleanHash = String(apiHash || "").trim();
    if (!cleanId || Number.isNaN(cleanId) || !cleanHash) {
      throw new Error("API ID phải là số và API Hash không được để trống.");
    }
    this.config = { apiId: cleanId, apiHash: cleanHash, fromServerDefault: false };
    const tmp = `${this.configPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ apiId: cleanId, apiHash: cleanHash }, null, 2), "utf8");
    fs.renameSync(tmp, this.configPath);
    this._touchState({
      hasCredentials: true,
      usingServerDefaultCreds: false,
      apiId: cleanId,
      error: ""
    });
    return { success: true, apiId: cleanId };
  }

  _hasSavedSession() {
    try {
      return fs.existsSync(this.sessionPath) && fs.readFileSync(this.sessionPath, "utf8").trim().length > 10;
    } catch (_) {
      return false;
    }
  }

  _loadSessionString() {
    try {
      if (fs.existsSync(this.sessionPath)) {
        return fs.readFileSync(this.sessionPath, "utf8").trim();
      }
    } catch (_) {}
    return "";
  }

  _saveSessionString(str) {
    try {
      const tmp = `${this.sessionPath}.tmp`;
      fs.writeFileSync(tmp, String(str || "").trim(), "utf8");
      fs.renameSync(tmp, this.sessionPath);
    } catch (err) {
      console.error("[Telegram] Failed saving session:", err.message);
    }
  }

  _clearSession() {
    try {
      if (fs.existsSync(this.sessionPath)) fs.unlinkSync(this.sessionPath);
    } catch (_) {}
  }

  getStatus() {
    return {
      ...this.state,
      hasCredentials: Boolean(this.config.apiId && this.config.apiHash),
      usingServerDefaultCreds: Boolean(this.config.fromServerDefault),
      apiId: this.config.fromServerDefault ? "" : this.config.apiId || "",
      hasSavedSession: this._hasSavedSession()
    };
  }

  _touchState(patch) {
    Object.assign(this.state, patch, {
      hasCredentials: Boolean(this.config.apiId && this.config.apiHash),
      usingServerDefaultCreds: Boolean(this.config.fromServerDefault),
      apiId: this.config.fromServerDefault ? "" : this.config.apiId || "",
      hasSavedSession: this._hasSavedSession(),
      updatedAt: Date.now()
    });
    this.emit("status", this.getStatus());
  }

  async disconnectOnly() {
    await this._disconnectClient();
    this.state.connected = false;
  }

  async _disconnectClient() {
    this._cancelPendingLogin();
    if (this.client) {
      try {
        await this.client.disconnect();
      } catch (_) {}
      this.client = null;
    }
    this.loginInProgress = false;
  }

  _cancelPendingLogin() {
    if (this.pendingCancelReject) {
      try {
        this.pendingCancelReject(new Error("AUTH_USER_CANCEL"));
      } catch (_) {}
    }
    this.pendingCodeResolver = null;
    this.pendingPasswordResolver = null;
    this.pendingCancelReject = null;
  }

  _createClient(sessionString = "") {
    if (!this.config.apiId || !this.config.apiHash) {
      throw new Error("Vui lòng nhập Telegram API ID và API Hash trước (lấy miễn phí tại my.telegram.org).");
    }
    const client = new TelegramClient(
      new StringSession(sessionString),
      Number(this.config.apiId),
      String(this.config.apiHash),
      {
        connectionRetries: 5,
        deviceModel: "ZaloTele WebChat",
        systemVersion: "Windows 11",
        appVersion: "1.0.0",
        useWSS: true
      }
    );
    client.setLogLevel("none");
    return client;
  }

  async reconnectFromSavedSession() {
    const sess = this._loadSessionString();
    if (!sess) {
      return { success: false, error: "Chưa có phiên Telegram đã lưu." };
    }
    if (!this.config.apiId || !this.config.apiHash) {
      return { success: false, error: "Thiếu cấu hình Telegram API ID / API Hash." };
    }
    await this._disconnectClient();
    try {
      const client = this._createClient(sess);
      await client.connect();
      const authorized = await client.checkAuthorization();
      if (!authorized) {
        await client.disconnect().catch(() => {});
        this._clearSession();
        this._touchState({ connected: false, status: "disconnected", error: "Phiên Telegram đã hết hạn." });
        return { success: false, error: "Phiên Telegram đã hết hạn." };
      }
      await this._onAuthorized(client);
      return { success: true, state: this.getStatus() };
    } catch (err) {
      this._touchState({
        connected: false,
        status: "disconnected",
        error: "Không thể kết nối lại Telegram: " + (err?.message || err)
      });
      return { success: false, error: this.state.error };
    }
  }

  async startQrLogin() {
    if (!this.config.apiId || !this.config.apiHash) {
      throw new Error("Chưa cấu hình Telegram API ID và API Hash.");
    }
    await this._disconnectClient();
    this.loginInProgress = true;

    this._touchState({
      connected: false,
      status: "waiting_scan",
      loginMode: "qr",
      qrBase64: "",
      passwordHint: "",
      error: ""
    });

    const client = this._createClient("");
    this.client = client;

    try {
      await client.connect();
    } catch (err) {
      this.loginInProgress = false;
      this._touchState({ status: "error", error: "Lỗi kết nối máy chủ Telegram: " + (err?.message || err) });
      throw err;
    }

    // Run QR auth in background so HTTP responds immediately
    client
      .signInUserWithQrCode(
        { apiId: Number(this.config.apiId), apiHash: String(this.config.apiHash) },
        {
          qrCode: async ({ token, expires }) => {
            try {
              const tokenB64 = Buffer.from(token).toString("base64url");
              const loginUrl = `tg://login?token=${tokenB64}`;
              const dataUri = await QRCode.toDataURL(loginUrl, { width: 280, margin: 2 });
              this._touchState({
                status: "waiting_scan",
                qrBase64: dataUri,
                qrExpires: Number(expires || 0) * 1000,
                error: ""
              });
            } catch (qrErr) {
              console.error("[Telegram] QR render error:", qrErr.message);
            }
          },
          password: async (hint) => {
            this._touchState({
              status: "need_password",
              passwordHint: hint || "",
              qrBase64: "",
              error: ""
            });
            return new Promise((resolve, reject) => {
              this.pendingPasswordResolver = resolve;
              this.pendingCancelReject = reject;
            });
          },
          onError: async (err) => {
            const msg = err?.message || String(err);
            if (msg.includes("AUTH_USER_CANCEL")) return true;
            this._touchState({ error: msg });
            return false;
          }
        }
      )
      .then(async () => {
        this.loginInProgress = false;
        this._saveSessionString(client.session.save());
        await this._onAuthorized(client);
      })
      .catch((err) => {
        this.loginInProgress = false;
        const msg = err?.message || String(err);
        if (!msg.includes("AUTH_USER_CANCEL")) {
          this._touchState({
            connected: false,
            status: "error",
            qrBase64: "",
            error: "Đăng nhập QR Telegram thất bại: " + msg
          });
        }
      });

    return { success: true, message: "Đang tạo mã QR Telegram...", state: this.getStatus() };
  }

  async startPhoneLogin(phoneNumber) {
    const cleanPhone = String(phoneNumber || "").trim();
    if (!cleanPhone) throw new Error("Vui lòng nhập số điện thoại (ví dụ: +84912345678).");
    if (!this.config.apiId || !this.config.apiHash) {
      throw new Error("Chưa cấu hình Telegram API ID và API Hash.");
    }

    await this._disconnectClient();
    this.loginInProgress = true;

    this._touchState({
      connected: false,
      status: "waiting_code",
      loginMode: "phone",
      qrBase64: "",
      passwordHint: "",
      error: ""
    });

    const client = this._createClient("");
    this.client = client;

    try {
      await client.connect();
    } catch (err) {
      this.loginInProgress = false;
      this._touchState({ status: "error", error: "Lỗi kết nối máy chủ Telegram: " + (err?.message || err) });
      throw err;
    }

    client
      .signInUser(
        { apiId: Number(this.config.apiId), apiHash: String(this.config.apiHash) },
        {
          phoneNumber: async () => cleanPhone,
          phoneCode: async () => {
            this._touchState({ status: "waiting_code", error: "" });
            return new Promise((resolve, reject) => {
              this.pendingCodeResolver = resolve;
              this.pendingCancelReject = reject;
            });
          },
          password: async (hint) => {
            this._touchState({
              status: "need_password",
              passwordHint: hint || "",
              error: ""
            });
            return new Promise((resolve, reject) => {
              this.pendingPasswordResolver = resolve;
              this.pendingCancelReject = reject;
            });
          },
          onError: async (err) => {
            const msg = err?.message || String(err);
            if (msg.includes("AUTH_USER_CANCEL")) return true;
            this._touchState({ error: msg });
            return false;
          }
        }
      )
      .then(async () => {
        this.loginInProgress = false;
        this._saveSessionString(client.session.save());
        await this._onAuthorized(client);
      })
      .catch((err) => {
        this.loginInProgress = false;
        const msg = err?.message || String(err);
        if (!msg.includes("AUTH_USER_CANCEL")) {
          this._touchState({
            connected: false,
            status: "error",
            error: "Đăng nhập Telegram thất bại: " + msg
          });
        }
      });

    return { success: true, message: "Đã gửi mã xác nhận OTP tới Telegram của bạn.", state: this.getStatus() };
  }

  submitPhoneCode(code) {
    if (!this.pendingCodeResolver) {
      throw new Error("Không có phiên chờ nhập mã OTP Telegram.");
    }
    const resolve = this.pendingCodeResolver;
    this.pendingCodeResolver = null;
    resolve(String(code || "").trim());
    return { success: true };
  }

  submitPassword(password) {
    if (!this.pendingPasswordResolver) {
      throw new Error("Không có phiên chờ nhập mật khẩu 2FA Telegram.");
    }
    const resolve = this.pendingPasswordResolver;
    this.pendingPasswordResolver = null;
    resolve(String(password || ""));
    return { success: true };
  }

  async logout() {
    try {
      if (this.client && this.state.connected) {
        await this.client.invoke(new Api.auth.LogOut()).catch(() => {});
      }
    } catch (_) {}
    await this._disconnectClient();
    this._clearSession();
    this.dialogsMap.clear();
    this.contactsList = [];
    this._touchState({
      connected: false,
      status: "disconnected",
      selfUid: "",
      selfName: "",
      selfUsername: "",
      selfPhone: "",
      selfAvatar: "",
      qrBase64: "",
      passwordHint: "",
      error: ""
    });
    return { success: true };
  }

  async _onAuthorized(client) {
    this.client = client;
    let me = null;
    try {
      me = await client.getMe();
    } catch (err) {
      console.warn("[Telegram] getMe warning:", err.message);
    }

    const selfUid = safeStringId(me?.id);
    const selfName = getDialogDisplayName(me);
    const selfUsername = me?.username ? `@${me.username}` : "";
    const selfPhone = me?.phone ? `+${me.phone}` : "";

    this._touchState({
      connected: true,
      status: "connected",
      selfUid,
      selfName,
      selfUsername,
      selfPhone,
      selfAvatar: selfUid ? `/api/telegram/avatar/${encodeURIComponent(selfUid)}` : "",
      qrBase64: "",
      passwordHint: "",
      error: ""
    });

    this._setupEventHandlers(client);
    this.syncDialogs().catch((e) => console.warn("[Telegram] Initial syncDialogs warn:", e.message));
    this.syncContacts().catch(() => {});
  }

  async _normalizeTelegramMessage(msg, forcedThreadId = null) {
    const threadId = forcedThreadId || safeStringId(msg.chatId);
    const senderId = safeStringId(msg.senderId || (msg.out ? this.state.selfUid : threadId));
    const isSelf = Boolean(msg.out);
    let senderName = isSelf ? this.state.selfName || "Tôi" : "";

    if (!senderName) {
      try {
        const sender = msg.sender || (await msg.getSender().catch(() => null));
        senderName = getDialogDisplayName(sender);
      } catch (_) {
        senderName = senderId;
      }
    }

    const dialogEntry = this.dialogsMap.get(threadId);
    const attachments = summarizeTelegramMedia(msg);
    let sticker = null;
    const filteredAttachments = [];
    for (const att of attachments) {
      if (att.kind === "sticker") {
        sticker = { id: msg.id, url: att.url };
      } else {
        filteredAttachments.push(att);
      }
    }

    let quote = null;
    if (msg.replyTo?.replyToMsgId) {
      const replyId = String(msg.replyTo.replyToMsgId);
      const cached = this.store
        .getMessages("telegram", threadId, 200)
        .find((m) => String(m.id) === replyId);
      quote = {
        msgId: replyId,
        senderName: cached?.senderName || "Tin nhắn trước",
        text: cached?.text || "[Tin nhắn được trả lời]"
      };
    }

    return {
      id: String(msg.id),
      cliMsgId: String(msg.id),
      platform: "telegram",
      threadId,
      threadType: dialogEntry?.threadType || (threadId.startsWith("-100") ? "channel" : threadId.startsWith("-") ? "group" : "user"),
      senderId,
      senderName,
      senderAvatar: senderId ? `/api/telegram/avatar/${encodeURIComponent(senderId)}` : "",
      isSelf,
      text: String(msg.message || ""),
      attachments: filteredAttachments,
      sticker,
      quote,
      timestamp: Number(msg.date || Math.floor(Date.now() / 1000)) * 1000,
      reactions: extractTelegramReactions(msg),
      isUndone: false,
      edited: Boolean(msg.editDate)
    };
  }

  _setupEventHandlers(client) {
    client.addEventHandler(async (event) => {
      try {
        const msg = event.message;
        if (!msg) return;
        const normalized = await this._normalizeTelegramMessage(msg);
        if (!normalized.threadId) return;

        this.store.upsertMessage("telegram", normalized.threadId, normalized);

        const existing = this.dialogsMap.get(normalized.threadId);
        if (existing) {
          existing.lastMessage = this._summarizeMsg(normalized);
          existing.lastMessageTime = normalized.timestamp;
          if (!normalized.isSelf) {
            existing.unreadCount = (existing.unreadCount || 0) + 1;
          }
        } else {
          // Refresh dialogs in background if new chat appears
          this.syncDialogs().catch(() => {});
        }

        this.emit("message", normalized);
      } catch (err) {
        console.error("[Telegram] NewMessage handler error:", err.message);
      }
    }, new NewMessage({}));

    client.addEventHandler(async (update) => {
      try {
        const cls = update?.className;
        if (cls === "UpdateUserTyping" || cls === "UpdateChatUserTyping") {
          const uid = safeStringId(update.userId || update.fromId?.userId);
          const threadId = cls === "UpdateChatUserTyping" ? `-${safeStringId(update.chatId)}` : uid;
          const dialog = this.dialogsMap.get(threadId);
          this.emit("typing", {
            platform: "telegram",
            threadId,
            uid,
            name: dialog?.name || "Đang nhập...",
            isGroup: cls === "UpdateChatUserTyping"
          });
        } else if (cls === "UpdateDeleteMessages" || cls === "UpdateDeleteChannelMessages") {
          const ids = (update.messages || []).map(String);
          for (const id of ids) {
            this.emit("delete", { platform: "telegram", threadId: "", msgId: id });
          }
        } else if (cls === "UpdateEditMessage" || cls === "UpdateEditChannelMessage") {
          if (update.message) {
            const normalized = await this._normalizeTelegramMessage(update.message);
            if (normalized.threadId) {
              this.store.upsertMessage("telegram", normalized.threadId, normalized);
              this.emit("message", normalized);
            }
          }
        }
      } catch (_) {}
    }, new Raw({}));
  }

  _summarizeMsg(msg) {
    if (!msg) return "";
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

  async syncDialogs(limit = 80) {
    if (!this.client || !this.state.connected) return [];
    const dialogs = await this.client.getDialogs({ limit });
    this.dialogsMap.clear();

    for (const d of dialogs) {
      const threadId = safeStringId(d.id);
      if (!threadId) continue;
      const entity = d.entity;
      const isSaved = threadId === this.state.selfUid;
      const name = isSaved ? "Saved Messages (Cloud Telegram)" : getDialogDisplayName(entity, d.title);
      const threadType = detectThreadType(d);
      const isOnline = entity?.status?.className === "UserStatusOnline";
      const lastDate = Number(d.date || d.message?.date || 0) * 1000;
      const lastText = d.message?.message
        ? (d.message.out ? "Bạn: " : "") + d.message.message
        : d.message?.media
          ? (d.message.out ? "Bạn: " : "") + "[Media / Tệp]"
          : "";

      const notifySettings = d.dialog?.notifySettings;
      const isMuted = Boolean(
        notifySettings?.silent || (notifySettings?.muteUntil && notifySettings.muteUntil > Math.floor(Date.now() / 1000))
      );

      this.dialogsMap.set(threadId, {
        key: `telegram:${threadId}`,
        platform: "telegram",
        threadId,
        threadType,
        isCloud: isSaved,
        name,
        username: entity?.username ? `@${entity.username}` : "",
        avatar: `/api/telegram/avatar/${encodeURIComponent(threadId)}`,
        online: isOnline,
        pinned: Boolean(d.pinned),
        muted: isMuted,
        unreadCount: Number(d.unreadCount || 0),
        lastMessage: lastText,
        lastMessageTime: lastDate,
        memberCount: Number(entity?.participantsCount || 0),
        _inputEntity: d.inputEntity || entity
      });
    }

    this.emit("directory_updated", { platform: "telegram" });
    return this.getConversations();
  }

  async syncContacts() {
    if (!this.client || !this.state.connected) return [];
    try {
      const res = await this.client.invoke(new Api.contacts.GetContacts({ hash: BigInt(0) }));
      const users = res?.users || [];
      this.contactsList = users.map((u) => {
        const uid = safeStringId(u.id);
        return {
          id: uid,
          platform: "telegram",
          threadId: uid,
          threadType: "user",
          name: getDialogDisplayName(u),
          username: u.username ? `@${u.username}` : "",
          phone: u.phone ? `+${u.phone}` : "",
          avatar: `/api/telegram/avatar/${encodeURIComponent(uid)}`,
          online: u.status?.className === "UserStatusOnline"
        };
      });
    } catch (err) {
      console.warn("[Telegram] syncContacts warn:", err.message);
    }
    return this.contactsList;
  }

  getConversations() {
    const list = Array.from(this.dialogsMap.values()).map(({ _inputEntity, ...pub }) => pub);
    list.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return (b.lastMessageTime || 0) - (a.lastMessageTime || 0);
    });
    return list;
  }

  getContacts() {
    const groups = [];
    for (const { _inputEntity, ...pub } of this.dialogsMap.values()) {
      if (pub.threadType === "group" || pub.threadType === "channel") {
        groups.push(pub);
      }
    }
    return {
      friends: this.contactsList,
      groups
    };
  }

  _requireConnected() {
    if (!this.client || !this.state.connected) {
      throw new Error("Telegram Web chưa đăng nhập. Vui lòng quét QR hoặc đăng nhập bằng SĐT.");
    }
  }

  async _resolvePeer(threadId) {
    const d = this.dialogsMap.get(String(threadId));
    if (d?._inputEntity) return d._inputEntity;
    return await this.client.getInputEntity(isNaN(Number(threadId)) ? String(threadId) : BigInt(threadId));
  }

  async getMessages(threadId, limit = 60, offsetId = 0) {
    this._requireConnected();
    const peer = await this._resolvePeer(threadId);
    const opts = { limit };
    if (offsetId) opts.offsetId = Number(offsetId);

    const rawMsgs = await this.client.getMessages(peer, opts);
    const out = [];
    for (const m of rawMsgs) {
      if (!m || m.className === "MessageEmpty") continue;
      const norm = await this._normalizeTelegramMessage(m, String(threadId));
      this.store.upsertMessage("telegram", String(threadId), norm);
      out.push(norm);
    }
    out.sort((a, b) => a.timestamp - b.timestamp);

    // Mark as read
    const d = this.dialogsMap.get(String(threadId));
    if (d) d.unreadCount = 0;
    this.client.markAsRead(peer).catch(() => {});

    return out;
  }

  async sendMessage({ threadId, text = "", replyToMsgId = null, files = [] }) {
    this._requireConnected();
    const peer = await this._resolvePeer(threadId);
    let sentRaw = null;

    if (files && files.length > 0) {
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const isVoice = (f.mimetype || "").startsWith("audio/");
        sentRaw = await this.client.sendFile(peer, {
          file: f.path,
          caption: i === 0 ? String(text || "") : "",
          replyTo: replyToMsgId ? Number(replyToMsgId) : undefined,
          voiceNote: isVoice
        });
      }
    } else {
      sentRaw = await this.client.sendMessage(peer, {
        message: String(text || ""),
        replyTo: replyToMsgId ? Number(replyToMsgId) : undefined
      });
    }

    const norm = await this._normalizeTelegramMessage(sentRaw, String(threadId));
    this.store.upsertMessage("telegram", String(threadId), norm);
    const d = this.dialogsMap.get(String(threadId));
    if (d) {
      d.lastMessage = this._summarizeMsg(norm);
      d.lastMessageTime = norm.timestamp;
    }
    this.emit("message", norm);
    return norm;
  }

  async addReaction({ threadId, msgId, emoji }) {
    this._requireConnected();
    const peer = await this._resolvePeer(threadId);
    await this.client.invoke(
      new Api.messages.SendReaction({
        peer,
        msgId: Number(msgId),
        reaction: [new Api.ReactionEmoji({ emoticon: String(emoji || "❤️") })]
      })
    );
    const updated = this.store.addReactionToMessage("telegram", String(threadId), String(msgId), {
      emoji: String(emoji || "❤️"),
      uid: "self",
      name: this.state.selfName
    });
    this.emit("reaction", {
      platform: "telegram",
      threadId: String(threadId),
      msgId: String(msgId),
      emoji: String(emoji || "❤️"),
      uid: "self",
      reactions: updated?.reactions || []
    });
    return { success: true };
  }

  async editMessage({ threadId, msgId, text }) {
    this._requireConnected();
    const peer = await this._resolvePeer(threadId);
    const edited = await this.client.editMessage(peer, {
      message: Number(msgId),
      text: String(text)
    });
    const norm = await this._normalizeTelegramMessage(edited, String(threadId));
    this.store.upsertMessage("telegram", String(threadId), norm);
    this.emit("message", norm);
    return norm;
  }

  async deleteMessage({ threadId, msgId, revoke = true }) {
    this._requireConnected();
    const peer = await this._resolvePeer(threadId);
    await this.client.deleteMessages(peer, [Number(msgId)], { revoke: Boolean(revoke) });
    this.store.removeMessage("telegram", String(threadId), String(msgId));
    this.emit("delete", { platform: "telegram", threadId: String(threadId), msgId: String(msgId) });
    return { success: true };
  }

  async forwardMessage({ fromThreadId, msgId, targetThreadId }) {
    this._requireConnected();
    const fromPeer = await this._resolvePeer(fromThreadId);
    const toPeer = await this._resolvePeer(targetThreadId);
    await this.client.forwardMessages(toPeer, {
      messages: [Number(msgId)],
      fromPeer
    });
    return { success: true };
  }

  async sendTyping({ threadId }) {
    if (!this.client || !this.state.connected) return;
    try {
      const peer = await this._resolvePeer(threadId);
      await this.client.invoke(
        new Api.messages.SetTyping({
          peer,
          action: new Api.SendMessageTypingAction()
        })
      );
    } catch (_) {}
  }

  async togglePin({ threadId, pinned }) {
    this._requireConnected();
    const peer = await this._resolvePeer(threadId);
    await this.client.invoke(
      new Api.messages.ToggleDialogPin({
        peer: new Api.InputDialogPeer({ peer }),
        pinned: Boolean(pinned)
      })
    );
    const d = this.dialogsMap.get(String(threadId));
    if (d) d.pinned = Boolean(pinned);
    this.emit("directory_updated", { platform: "telegram" });
    return { success: true, pinned: Boolean(pinned) };
  }

  async toggleMute({ threadId, muted }) {
    this._requireConnected();
    const peer = await this._resolvePeer(threadId);
    await this.client.invoke(
      new Api.account.UpdateNotifySettings({
        peer: new Api.InputNotifyPeer({ peer }),
        settings: new Api.InputPeerNotifySettings({
          muteUntil: muted ? 2147483647 : 0,
          silent: Boolean(muted)
        })
      })
    );
    const d = this.dialogsMap.get(String(threadId));
    if (d) d.muted = Boolean(muted);
    this.emit("directory_updated", { platform: "telegram" });
    return { success: true, muted: Boolean(muted) };
  }

  async searchGlobal(query) {
    this._requireConnected();
    const res = await this.client.invoke(
      new Api.contacts.Search({ q: String(query || "").trim(), limit: 20 })
    );
    const results = [];
    for (const u of res?.users || []) {
      const uid = safeStringId(u.id);
      results.push({
        platform: "telegram",
        threadId: uid,
        threadType: "user",
        name: getDialogDisplayName(u),
        username: u.username ? `@${u.username}` : "",
        avatar: `/api/telegram/avatar/${encodeURIComponent(uid)}`
      });
    }
    for (const c of res?.chats || []) {
      const cid = c.megagroup || c.broadcast ? `-100${safeStringId(c.id)}` : `-${safeStringId(c.id)}`;
      results.push({
        platform: "telegram",
        threadId: cid,
        threadType: c.broadcast ? "channel" : "group",
        name: c.title || cid,
        username: c.username ? `@${c.username}` : "",
        avatar: `/api/telegram/avatar/${encodeURIComponent(cid)}`
      });
    }
    return results;
  }

  async createGroup({ name, members }) {
    this._requireConnected();
    const users = [];
    for (const m of members) {
      try {
        users.push(await this._resolvePeer(m));
      } catch (_) {}
    }
    await this.client.invoke(
      new Api.messages.CreateChat({
        title: String(name),
        users
      })
    );
    await this.syncDialogs().catch(() => {});
    return { success: true };
  }

  async getAvatarBuffer(threadId) {
    if (!this.client || !this.state.connected) return null;
    const safeFile = path.join(this.mediaCacheDir, `tg_avt_${String(threadId).replace(/[^a-zA-Z0-9_-]/g, "_")}.jpg`);
    if (fs.existsSync(safeFile)) {
      const stat = fs.statSync(safeFile);
      if (stat.size > 0 && Date.now() - stat.mtimeMs < 24 * 3600 * 1000) {
        return fs.readFileSync(safeFile);
      }
      if (stat.size === 0 && Date.now() - stat.mtimeMs < 3600 * 1000) {
        return null;
      }
    }
    try {
      const peer = await this._resolvePeer(threadId);
      const buf = await this.client.downloadProfilePhoto(peer, { isBig: false });
      if (buf && buf.length > 0) {
        fs.writeFileSync(safeFile, buf);
        return buf;
      }
      // Cache empty marker so we don't repeatedly query Telegram for users with no photo
      fs.writeFileSync(safeFile, Buffer.alloc(0));
      return null;
    } catch (_) {
      return null;
    }
  }

  async getMediaFile(threadId, msgId) {
    this._requireConnected();
    const cachePrefix = `tg_media_${String(threadId).replace(/[^a-zA-Z0-9_-]/g, "_")}_${String(msgId)}`;
    const metaFile = path.join(this.mediaCacheDir, `${cachePrefix}.json`);
    const binFile = path.join(this.mediaCacheDir, `${cachePrefix}.bin`);

    if (fs.existsSync(metaFile) && fs.existsSync(binFile)) {
      const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      return { buffer: fs.readFileSync(binFile), mime: meta.mime, name: meta.name };
    }

    const peer = await this._resolvePeer(threadId);
    const msgs = await this.client.getMessages(peer, { ids: [Number(msgId)] });
    const msg = msgs?.[0];
    if (!msg || !msg.media) return null;

    const buf = await this.client.downloadMedia(msg, {});
    if (!buf || !buf.length) return null;

    let mime = "application/octet-stream";
    let name = `telegram_${msgId}`;
    if (msg.media.className === "MessageMediaPhoto") {
      mime = "image/jpeg";
      name = `photo_${msgId}.jpg`;
    } else if (msg.media.document) {
      mime = msg.media.document.mimeType || mime;
      const fnAttr = (msg.media.document.attributes || []).find((a) => a.className === "DocumentAttributeFilename");
      if (fnAttr?.fileName) name = fnAttr.fileName;
    }

    fs.writeFileSync(binFile, buf);
    fs.writeFileSync(metaFile, JSON.stringify({ mime, name }), "utf8");
    return { buffer: buf, mime, name };
  }
}

module.exports = { TelegramManager };
