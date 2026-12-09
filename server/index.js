/**
 * Multi-User Dual-Platform Web Chat Server (Zalo Web + Telegram Web)
 * Ready for Local Windows & Render.com deployment.
 * Every user registers/logs in to their own isolated workspace (separate Zalo & Telegram accounts, history, media, WS).
 */

const http = require("http");
const path = require("path");
const fs = require("fs");
const express = require("express");
const multer = require("multer");
const QRCode = require("qrcode");
const { WebSocketServer } = require("ws");
const { AuthStore, ROOT_DATA_DIR } = require("./auth");
const { WorkspacePool } = require("./workspacePool");
const { KqxsScheduler } = require("./kqxsScheduler");
const { fetchRegionKqxs, formatKqxsMessage, getVietnamNow } = require("./kqxsService");

const PORT = parseInt(process.env.PORT || "5090", 10);
const PUBLIC_DIR = path.join(__dirname, "..", "public");

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "25mb" }));
app.use(express.urlencoded({ extended: true, limit: "25mb" }));

const authStore = new AuthStore();
const pool = new WorkspacePool(authStore);
const kqxsScheduler = new KqxsScheduler(pool);

function asyncRoute(fn) {
  return (req, res) => {
    Promise.resolve(fn(req, res)).catch((err) => {
      console.error("[API Error]", req.method, req.originalUrl, err?.message || err);
      res.status(400).json({ success: false, error: err?.message || String(err) });
    });
  };
}

// Health check for Render
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    uptime: Math.floor(process.uptime()),
    ...pool.stats()
  });
});

// Static frontend assets
app.use(express.static(PUBLIC_DIR));

// ==================== WEB USER AUTH / WORKSPACE ENDPOINTS ====================
app.get("/api/auth/me", (req, res) => {
  // Auto-provision an isolated guest workspace cookie so anyone can use the All-in-One tool immediately
  const user = authStore.ensureUserForRequest(req, res);
  pool.get(user.id);
  res.json({
    success: true,
    authenticated: true,
    user,
    requiresInviteCode: authStore.requiresInviteCode()
  });
});

app.post(
  "/api/auth/register",
  asyncRoute(async (req, res) => {
    const current = authStore.resolveUserFromRequest(req);
    const user = authStore.register({
      ...(req.body || {}),
      existingWorkspaceId: current?.isGuest ? current.id : null
    });
    authStore.issueCookie(res, user, req);
    pool.get(user.id);
    res.json({ success: true, user });
  })
);

app.post(
  "/api/auth/login",
  asyncRoute(async (req, res) => {
    const user = authStore.login(req.body || {});
    authStore.issueCookie(res, user, req);
    pool.get(user.id);
    res.json({ success: true, user });
  })
);

app.post("/api/auth/logout", (req, res) => {
  // Switch to a brand new clean guest workspace on logout
  const guest = authStore.createGuestIdentity();
  authStore.issueCookie(res, guest, req);
  pool.get(guest.id);
  res.json({ success: true, user: guest });
});

// Auto-merge cookie switch endpoint (called automatically when 2nd device authenticates same Zalo/TG UID)
app.post(
  "/api/auth/switch-workspace",
  asyncRoute(async (req, res) => {
    const user = authStore.verifyWorkspaceSwitchToken(req.body?.switchToken);
    if (!user) throw new Error("Token đồng bộ phiên không hợp lệ hoặc đã hết hạn.");
    authStore.issueCookie(res, user, req);
    pool.get(user.id);
    res.json({ success: true, user });
  })
);

// 1-click multi-device pairing (6-digit code + QR link valid 3 minutes, zero Zalo re-login!)
app.post(
  "/api/auth/pair-create",
  asyncRoute(async (req, res) => {
    const user = authStore.ensureUserForRequest(req, res);
    pool.get(user.id);
    const { code, expiresAt } = authStore.createPairCode(user.id);
    const proto = req.headers["x-forwarded-proto"] || req.protocol || "http";
    const host = req.headers["x-forwarded-host"] || req.headers.host;
    const pairUrl = `${proto}://${host}/?pair=${code}`;
    const qrBase64 = await QRCode.toDataURL(pairUrl, { width: 220, margin: 2 });
    res.json({ success: true, code, pairUrl, qrBase64, expiresAt });
  })
);

app.post(
  "/api/auth/pair-join",
  asyncRoute(async (req, res) => {
    const user = authStore.consumePairCode(req.body?.code);
    authStore.issueCookie(res, user, req);
    pool.get(user.id);
    res.json({ success: true, user });
  })
);

// ==================== WORKSPACE MIDDLEWARE (AUTO-ISOLATED PER BROWSER/USER) ====================
function requireAuth(req, res, next) {
  const user = authStore.ensureUserForRequest(req, res);
  req.user = user;
  req.workspace = pool.get(user.id);
  next();
}

// Per-user private upload storage
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => cb(null, req.workspace.store.uploadDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || "") || ".bin";
      const base = path
        .basename(file.originalname || "file", ext)
        .replace(/[^a-zA-Z0-9_-]/g, "_")
        .slice(0, 40);
      cb(null, `${Date.now()}_${base}${ext}`);
    }
  }),
  limits: { fileSize: 50 * 1024 * 1024 }
});

// Serve user-scoped uploaded files only to their owner
app.get("/uploads/:filename", requireAuth, (req, res) => {
  const safeName = path.basename(String(req.params.filename || ""));
  const fullPath = path.join(req.workspace.store.uploadDir, safeName);
  if (!fs.existsSync(fullPath)) return res.status(404).end();
  res.sendFile(fullPath);
});

// ==================== STATUS & OVERVIEW ====================
app.get("/api/status", requireAuth, (req, res) => {
  const { zalo, telegram, store } = req.workspace;
  res.json({
    success: true,
    user: req.user,
    zalo: zalo.getStatus(),
    telegram: telegram.getStatus(),
    settings: store.getSettings(),
    quickMessages: store.getQuickMessages(),
    labels: store.getLabels(),
    conversationLabels: store.getConversationLabels(),
    kqxs: store.getKqxsConfig()
  });
});

// ==================== ZALO AUTH & FEATURES ====================
app.post(
  "/api/zalo/login-qr",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json(await req.workspace.zalo.startQrLogin());
  })
);

app.post(
  "/api/zalo/reconnect",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json(await req.workspace.zalo.reconnectFromSavedSession());
  })
);

app.post(
  "/api/zalo/logout",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json(await req.workspace.zalo.logout());
  })
);

app.post(
  "/api/zalo/sync",
  requireAuth,
  asyncRoute(async (req, res) => {
    await req.workspace.zalo.syncDirectory();
    res.json({ success: true });
  })
);

app.post(
  "/api/zalo/sync-messages",
  requireAuth,
  asyncRoute(async (req, res) => {
    const days = Number(req.body?.days || 14);
    const out = await req.workspace.zalo.syncMessagesFromPhone(days);
    res.json(out);
  })
);

app.get(
  "/api/zalo/stickers",
  requireAuth,
  asyncRoute(async (req, res) => {
    const stickers = await req.workspace.zalo.searchStickers(String(req.query.q || "hello"));
    res.json({ success: true, stickers });
  })
);

app.post(
  "/api/zalo/sticker",
  requireAuth,
  asyncRoute(async (req, res) => {
    const { threadId, threadType, sticker } = req.body;
    const message = await req.workspace.zalo.sendSticker({ threadId, threadType, sticker });
    res.json({ success: true, message });
  })
);

app.post(
  "/api/zalo/find-user",
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = await req.workspace.zalo.findUserByPhone(req.body.phone);
    res.json({ success: true, user });
  })
);

app.post(
  "/api/zalo/friend-request",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json(await req.workspace.zalo.sendFriendRequest(req.body.uid, req.body.message));
  })
);

app.post(
  "/api/zalo/alias",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json(await req.workspace.zalo.changeAlias({ uid: req.body.uid, alias: req.body.alias }));
  })
);

app.post(
  "/api/zalo/poll",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json(await req.workspace.zalo.createPoll(req.body));
  })
);

app.post(
  "/api/zalo/reminder",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json(await req.workspace.zalo.createReminder(req.body));
  })
);

// ==================== TELEGRAM AUTH & FEATURES ====================
app.post(
  "/api/telegram/credentials",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json(req.workspace.telegram.saveCredentials(req.body.apiId, req.body.apiHash));
  })
);

app.post(
  "/api/telegram/login-qr",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json(await req.workspace.telegram.startQrLogin());
  })
);

app.post(
  "/api/telegram/login-phone",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json(await req.workspace.telegram.startPhoneLogin(req.body.phone));
  })
);

app.post(
  "/api/telegram/submit-code",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json(req.workspace.telegram.submitPhoneCode(req.body.code));
  })
);

app.post(
  "/api/telegram/submit-password",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json(req.workspace.telegram.submitPassword(req.body.password));
  })
);

app.post(
  "/api/telegram/reconnect",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json(await req.workspace.telegram.reconnectFromSavedSession());
  })
);

app.post(
  "/api/telegram/logout",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json(await req.workspace.telegram.logout());
  })
);

app.post(
  "/api/telegram/sync",
  requireAuth,
  asyncRoute(async (req, res) => {
    await req.workspace.telegram.syncDialogs();
    await req.workspace.telegram.syncContacts();
    res.json({ success: true });
  })
);

app.get(
  "/api/telegram/search",
  requireAuth,
  asyncRoute(async (req, res) => {
    const results = await req.workspace.telegram.searchGlobal(req.query.q || "");
    res.json({ success: true, results });
  })
);

app.get("/api/telegram/avatar/:threadId", requireAuth, async (req, res) => {
  try {
    const buf = await req.workspace.telegram.getAvatarBuffer(req.params.threadId);
    if (!buf) return res.status(404).end();
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "private, max-age=86400");
    return res.end(buf);
  } catch (_) {
    return res.status(404).end();
  }
});

app.get("/api/telegram/media/:threadId/:msgId", requireAuth, async (req, res) => {
  try {
    const item = await req.workspace.telegram.getMediaFile(req.params.threadId, req.params.msgId);
    if (!item) return res.status(404).json({ error: "Media not found" });
    res.setHeader("Content-Type", item.mime || "application/octet-stream");
    res.setHeader("Cache-Control", "private, max-age=86400");
    return res.end(item.buffer);
  } catch (err) {
    return res.status(404).json({ error: err.message });
  }
});

// ==================== UNIFIED CHAT ENDPOINTS ====================
app.get(
  "/api/conversations",
  requireAuth,
  asyncRoute(async (req, res) => {
    const { zalo, telegram } = req.workspace;
    const platform = String(req.query.platform || "all");
    const list = [];
    if (platform === "all" || platform === "zalo") list.push(...zalo.getConversations());
    if (platform === "all" || platform === "telegram") list.push(...telegram.getConversations());
    list.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if ((b.lastMessageTime || 0) !== (a.lastMessageTime || 0)) {
        return (b.lastMessageTime || 0) - (a.lastMessageTime || 0);
      }
      return (a.name || "").localeCompare(b.name || "", "vi");
    });
    res.json({ success: true, conversations: list });
  })
);

app.get(
  "/api/contacts",
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json({
      success: true,
      zalo: req.workspace.zalo.getContacts(),
      telegram: req.workspace.telegram.getContacts()
    });
  })
);

app.get(
  "/api/messages/:platform/:threadId",
  requireAuth,
  asyncRoute(async (req, res) => {
    const { zalo, telegram } = req.workspace;
    const { platform, threadId } = req.params;
    const threadType = String(req.query.threadType || "user");
    const limit = Math.min(Number(req.query.limit || 80), 200);
    const offsetId = Number(req.query.offsetId || 0);

    let messages = [];
    if (platform === "zalo") messages = await zalo.getMessages(threadId, threadType, limit);
    else if (platform === "telegram") messages = await telegram.getMessages(threadId, limit, offsetId);
    else throw new Error("Nền tảng không hợp lệ.");

    res.json({ success: true, messages });
  })
);

app.post(
  "/api/send",
  requireAuth,
  upload.array("files", 10),
  asyncRoute(async (req, res) => {
    const { zalo, telegram } = req.workspace;
    const platform = String(req.body.platform || "");
    const threadId = String(req.body.threadId || "");
    const threadType = String(req.body.threadType || "user");
    const text = String(req.body.text || "");
    const files = req.files || [];

    let replyTo = null;
    if (req.body.replyTo) {
      try {
        replyTo = typeof req.body.replyTo === "string" ? JSON.parse(req.body.replyTo) : req.body.replyTo;
      } catch (_) {}
    }

    if (!threadId) throw new Error("Thiếu threadId.");
    if (!text.trim() && files.length === 0) throw new Error("Vui lòng nhập nội dung hoặc đính kèm tệp.");

    let sent = null;
    if (platform === "zalo") sent = await zalo.sendMessage({ threadId, threadType, text, replyTo, files });
    else if (platform === "telegram") {
      sent = await telegram.sendMessage({
        threadId,
        text,
        replyToMsgId: replyTo?.id || null,
        files
      });
    } else throw new Error("Nền tảng không hợp lệ.");

    res.json({ success: true, message: sent });
  })
);

app.post(
  "/api/react",
  requireAuth,
  asyncRoute(async (req, res) => {
    const { zalo, telegram } = req.workspace;
    const { platform, threadId, threadType, msgId, cliMsgId, emoji } = req.body;
    if (platform === "zalo") return res.json(await zalo.addReaction({ threadId, threadType, msgId, cliMsgId, emoji }));
    if (platform === "telegram") return res.json(await telegram.addReaction({ threadId, msgId, emoji }));
    throw new Error("Nền tảng không hợp lệ.");
  })
);

app.post(
  "/api/undo",
  requireAuth,
  asyncRoute(async (req, res) => {
    const { zalo, telegram } = req.workspace;
    const { platform, threadId, threadType, msgId, cliMsgId } = req.body;
    if (platform === "zalo") return res.json(await zalo.undoMessage({ threadId, threadType, msgId, cliMsgId }));
    if (platform === "telegram") return res.json(await telegram.deleteMessage({ threadId, msgId, revoke: true }));
    throw new Error("Nền tảng không hợp lệ.");
  })
);

app.post(
  "/api/delete-message",
  requireAuth,
  asyncRoute(async (req, res) => {
    const { zalo, telegram } = req.workspace;
    const { platform, threadId, threadType, msgId, cliMsgId, uidFrom, onlyMe } = req.body;
    if (platform === "zalo") {
      return res.json(await zalo.deleteMessage({ threadId, threadType, msgId, cliMsgId, uidFrom, onlyMe }));
    }
    if (platform === "telegram") return res.json(await telegram.deleteMessage({ threadId, msgId, revoke: !onlyMe }));
    throw new Error("Nền tảng không hợp lệ.");
  })
);

app.post(
  "/api/edit-message",
  requireAuth,
  asyncRoute(async (req, res) => {
    const { platform, threadId, msgId, text } = req.body;
    if (platform === "telegram") {
      const message = await req.workspace.telegram.editMessage({ threadId, msgId, text });
      return res.json({ success: true, message });
    }
    throw new Error("Chỉ Telegram hỗ trợ chỉnh sửa tin nhắn đã gửi.");
  })
);

app.post(
  "/api/forward",
  requireAuth,
  asyncRoute(async (req, res) => {
    const { zalo, telegram } = req.workspace;
    const { sourcePlatform, targetPlatform, fromThreadId, msgId, targetThreadId, targetThreadType, text } = req.body;
    if (targetPlatform === "zalo") {
      if (sourcePlatform === "zalo") {
        return res.json(await zalo.forwardMessage({ targetThreadIds: [targetThreadId], targetThreadType, text }));
      }
      const message = await zalo.sendMessage({
        threadId: targetThreadId,
        threadType: targetThreadType || "user",
        text: text || ""
      });
      return res.json({ success: true, message });
    }
    if (targetPlatform === "telegram") {
      if (sourcePlatform === "telegram" && fromThreadId && msgId) {
        return res.json(await telegram.forwardMessage({ fromThreadId, msgId, targetThreadId }));
      }
      const message = await telegram.sendMessage({ threadId: targetThreadId, text: text || "" });
      return res.json({ success: true, message });
    }
    throw new Error("Nền tảng đích không hợp lệ.");
  })
);

app.post(
  "/api/typing",
  requireAuth,
  asyncRoute(async (req, res) => {
    const { platform, threadId, threadType } = req.body;
    if (platform === "zalo") await req.workspace.zalo.sendTyping({ threadId, threadType });
    else if (platform === "telegram") await req.workspace.telegram.sendTyping({ threadId });
    res.json({ success: true });
  })
);

app.post(
  "/api/pin",
  requireAuth,
  asyncRoute(async (req, res) => {
    const { platform, threadId, threadType, pinned } = req.body;
    if (platform === "zalo") return res.json(await req.workspace.zalo.togglePin({ threadId, threadType, pinned }));
    if (platform === "telegram") return res.json(await req.workspace.telegram.togglePin({ threadId, pinned }));
    throw new Error("Nền tảng không hợp lệ.");
  })
);

app.post(
  "/api/mute",
  requireAuth,
  asyncRoute(async (req, res) => {
    const { platform, threadId, threadType, muted } = req.body;
    if (platform === "zalo") return res.json(await req.workspace.zalo.toggleMute({ threadId, threadType, muted }));
    if (platform === "telegram") return res.json(await req.workspace.telegram.toggleMute({ threadId, muted }));
    throw new Error("Nền tảng không hợp lệ.");
  })
);

app.post(
  "/api/create-group",
  requireAuth,
  asyncRoute(async (req, res) => {
    const { platform, name, members } = req.body;
    if (!name || !Array.isArray(members) || members.length === 0) {
      throw new Error("Vui lòng nhập tên nhóm và chọn ít nhất 1 thành viên.");
    }
    if (platform === "zalo") return res.json(await req.workspace.zalo.createGroup({ name, members }));
    if (platform === "telegram") return res.json(await req.workspace.telegram.createGroup({ name, members }));
    throw new Error("Nền tảng không hợp lệ.");
  })
);

// ==================== QUICK MESSAGES, LABELS & SETTINGS ====================
app.get("/api/quick-messages", requireAuth, (req, res) => {
  res.json({ success: true, quickMessages: req.workspace.store.getQuickMessages() });
});

app.post("/api/quick-messages", requireAuth, (req, res) => {
  const items = Array.isArray(req.body.quickMessages) ? req.body.quickMessages : [];
  res.json({ success: true, quickMessages: req.workspace.store.saveQuickMessages(items) });
});

app.get("/api/labels", requireAuth, (req, res) => {
  res.json({
    success: true,
    labels: req.workspace.store.getLabels(),
    conversationLabels: req.workspace.store.getConversationLabels()
  });
});

app.post("/api/labels", requireAuth, (req, res) => {
  const labels = req.workspace.store.saveLabels(req.body.labels || []);
  res.json({
    success: true,
    labels,
    conversationLabels: req.workspace.store.getConversationLabels()
  });
});

app.post("/api/conversation-labels", requireAuth, (req, res) => {
  const { chatKey, labelIds } = req.body || {};
  if (!chatKey) return res.status(400).json({ success: false, error: "Thiếu chatKey." });
  const conversationLabels = req.workspace.store.setConversationLabels(String(chatKey), labelIds || []);
  res.json({ success: true, conversationLabels });
});

app.post("/api/settings", requireAuth, (req, res) => {
  const settings = req.workspace.store.updateSettings(req.body || {});
  res.json({ success: true, settings });
});

// ==================== KQXS AUTO-SEND ENDPOINTS ====================
app.get("/api/kqxs/config", requireAuth, (req, res) => {
  res.json({
    success: true,
    config: req.workspace.store.getKqxsConfig(),
    vnNow: getVietnamNow()
  });
});

app.post("/api/kqxs/config", requireAuth, (req, res) => {
  const config = req.workspace.store.updateKqxsConfig(req.body || {});
  req.workspace.broadcast("kqxs_updated", { config });
  res.json({ success: true, config });
});

app.get(
  "/api/kqxs/preview",
  requireAuth,
  asyncRoute(async (req, res) => {
    const region = String(req.query.region || "mb");
    const dateStr = req.query.date ? String(req.query.date) : null;
    const allowFallbackLatest = req.query.fallback !== "0";
    const cfg = req.workspace.store.getKqxsConfig();
    const result = await fetchRegionKqxs(region, dateStr, { allowFallbackLatest });
    const messageText = formatKqxsMessage(result, {
      includeLoHeadTail: cfg.includeLoHeadTail,
      headerText: cfg.headerText,
      footerText: cfg.footerText
    });
    res.json({
      success: true,
      result,
      messageText,
      vnNow: getVietnamNow()
    });
  })
);

app.post(
  "/api/kqxs/send-now",
  requireAuth,
  asyncRoute(async (req, res) => {
    const region = String(req.body.region || "mb");
    const dateStr = req.body.date ? String(req.body.date) : null;
    const allowFallbackLatest = Boolean(req.body.allowFallbackLatest);
    const out = await kqxsScheduler.sendKqxsForWorkspace(req.workspace, region, {
      manual: true,
      dateStr,
      allowFallbackLatest
    });
    res.json(out);
  })
);

// SPA fallback
app.get("*", (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

// ==================== USER-ISOLATED WEBSOCKET SERVER ====================
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  const user = authStore.resolveUserFromRequest(req);
  if (!user) {
    try {
      ws.send(JSON.stringify({ type: "auth_required" }));
    } catch (_) {}
    ws.close(4001, "Unauthorized");
    return;
  }

  const space = pool.get(user.id);
  space.wsClients.add(ws);
  space.touch();

  try {
    ws.send(
      JSON.stringify({
        type: "init",
        payload: {
          user,
          zalo: space.zalo.getStatus(),
          telegram: space.telegram.getStatus(),
          settings: space.store.getSettings(),
          quickMessages: space.store.getQuickMessages(),
          labels: space.store.getLabels(),
          conversationLabels: space.store.getConversationLabels(),
          kqxs: space.store.getKqxsConfig()
        }
      })
    );
  } catch (_) {}

  ws.on("close", () => {
    space.wsClients.delete(ws);
    space.touch();
  });
});

process.on("SIGINT", () => {
  kqxsScheduler.stop();
  pool.flushAll();
  process.exit(0);
});
process.on("SIGTERM", () => {
  kqxsScheduler.stop();
  pool.flushAll();
  process.exit(0);
});

server.listen(PORT, "0.0.0.0", () => {
  kqxsScheduler.start();
  console.log("=========================================================");
  console.log(`  Zalo + Telegram Multi-User Web Chat Tool đang chạy tại:`);
  console.log(`  -> http://localhost:${PORT}`);
  console.log(`  -> DATA_DIR: ${ROOT_DATA_DIR}`);
  console.log(`  -> Invite Code: ${authStore.requiresInviteCode() ? "BẬT" : "Mở tự do"}`);
  console.log("=========================================================");
});
