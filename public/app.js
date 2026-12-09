/* ==================== GLOBAL STATE ==================== */
const STATE = {
  webUser: null,
  webAuthMode: "register",
  requiresInviteCode: false,
  zalo: { connected: false, status: "disconnected" },
  telegram: { connected: false, status: "disconnected", hasCredentials: false },
  settings: {
    soundEnabled: true,
    desktopNotifications: true,
    darkMode: false,
    enterToSend: true
  },
  quickMessages: [],
  labels: [],
  conversationLabels: {}, // chatKey -> [labelId]
  activeLabelFilter: "", // "" = all labels
  kqxs: { enabled: false, regions: ["mb"], includeLoHeadTail: true, headerText: "", footerText: "", recipients: [], lastSentDates: {}, logs: [] },
  kqxsDraftSelected: new Map(), // key -> recipient obj
  conversations: [],
  contacts: { zalo: { friends: [], groups: [] }, telegram: { friends: [], groups: [] } },
  messagesByKey: new Map(), // key: `${platform}:${threadId}` -> Array<Message>

  activeNav: "chats",
  chatFilter: "all",
  searchQuery: "",
  activeChat: null, // { platform, threadId, threadType, name, avatar, ... }
  inChatSearch: "",
  replyingTo: null,
  editingMsg: null,
  pendingFiles: [],
  splitMode: false,
  splitActive: { zalo: null, telegram: null },
  contactSubTab: "zalo-friends",
  findPlatform: "zalo",
  forwardingMsg: null,
  reactingTarget: null,
  typingTimers: new Map(),
  lastTypingSent: 0,
  mediaRecorder: null,
  recChunks: [],
  recTimerHandle: null,
  recSeconds: 0,
  ws: null
};

const EMOJI_LIST = [
  "😀","😃","😄","😁","😆","😅","😂","🤣","😊","😇","🙂","😉","😍","🥰","😘","😋",
  "😜","🤪","😎","🤩","🥳","😏","😒","😞","😔","😢","😭","😤","😠","😡","🤯","😳",
  "🥵","🥶","😱","😨","😰","🤔","🤭","🤫","🤥","😶","😴","🤤","🤒","🤕","🤢","🤮",
  "👍","👎","👌","✌️","🤞","🤟","🤘","👏","🙌","🙏","🤝","💪","❤️","🧡","💛","💚",
  "💙","💜","🖤","💔","❣️","💕","💯","🔥","✨","🎉","🎊","🎁","🌹","💐","☕","🍺",
  "🍻","🥂","🎂","🍕","🍜","🚗","✈️","🏠","📱","💻","⏰","✅","❌","⚠️","❓","💡"
];

/* ==================== UTILS ==================== */
const $ = (id) => document.getElementById(id);

function escHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function linkify(text) {
  const escaped = escHtml(text);
  return escaped.replace(
    /(https?:\/\/[^\s<]+)/g,
    '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>'
  );
}

function getInitials(name) {
  const parts = String(name || "?").trim().split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  return String(name || "?").slice(0, 2).toUpperCase();
}

function formatShortTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const diffMs = now - d;
  if (diffMs < 60000) return "Vừa xong";
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return "Hôm qua";
  return d.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit" });
}

function formatMsgTime(ts) {
  if (!ts) return "";
  return new Date(ts).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
}

function formatDateHeading(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return "Hôm nay";
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Hôm qua";
  return d.toLocaleDateString("vi-VN", { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" });
}

function formatBytes(bytes) {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function showToast(msg, type = "info") {
  const stack = $("toastStack");
  const el = document.createElement("div");
  el.className = `toast-item ${type}`;
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function playNotificationBeep() {
  if (!STATE.settings.soundEnabled) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(1180, ctx.currentTime + 0.08);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.19);
  } catch (_) {}
}

function showDesktopNotify(title, body) {
  if (!STATE.settings.desktopNotifications) return;
  if (!("Notification" in window)) return;
  if (document.hasFocus()) return;
  if (Notification.permission === "granted") {
    new Notification(title, { body, icon: "/icon.svg" });
  }
}

async function api(url, options = {}) {
  const isFormData = options.body instanceof FormData;
  const headers = isFormData ? {} : { "Content-Type": "application/json", ...(options.headers || {}) };
  const res = await fetch(url, {
    credentials: "same-origin",
    ...options,
    headers,
    body: options.body && !isFormData && typeof options.body !== "string" ? JSON.stringify(options.body) : options.body
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.authRequired) {
    showWebAuthGate();
  }
  if (!res.ok || data.success === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function renderAvatarHtml(conv, sizeClass = "") {
  const isTg = conv.platform === "telegram";
  const cls = conv.isCloud ? "cloud-avt" : isTg ? "tg-avt" : "";
  const badgeChar = isTg ? "✈" : "Z";
  const initials = conv.isCloud ? "☁" : escHtml(getInitials(conv.name));
  const imgTag = conv.avatar
    ? `<img src="${escHtml(conv.avatar)}" alt="" onerror="this.remove()" />`
    : "";
  return `
    <div class="avatar-circle ${cls} ${sizeClass}">${imgTag || initials}</div>
    ${conv.online ? '<span class="online-ring"></span>' : ""}
    <span class="platform-badge ${conv.platform}">${badgeChar}</span>
  `;
}

/* ==================== MODAL HELPERS ==================== */
window.openModal = function (id) {
  $(id)?.classList.remove("hidden");
};
window.closeModal = function (id) {
  $(id)?.classList.add("hidden");
};
window.openAuthModal = function () {
  updateAuthModalUI();
  openModal("authModal");
};

/* ==================== WEBSOCKET REALTIME ==================== */
function connectWebSocket() {
  if (!STATE.webUser) return;
  if (STATE.ws) {
    try {
      STATE.ws.onclose = null;
      STATE.ws.close();
    } catch (_) {}
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  STATE.ws = ws;

  ws.onmessage = (ev) => {
    try {
      const { type, payload } = JSON.parse(ev.data);
      if (type === "auth_required") {
        showWebAuthGate();
        return;
      }
      handleWsEvent(type, payload);
    } catch (_) {}
  };

  ws.onclose = (ev) => {
    if (ev.code === 4001 || !STATE.webUser) return;
    setTimeout(connectWebSocket, 2000);
  };
}

function handleWsEvent(type, payload) {
  if (type === "init") {
    STATE.zalo = payload.zalo || STATE.zalo;
    STATE.telegram = payload.telegram || STATE.telegram;
    STATE.settings = { ...STATE.settings, ...(payload.settings || {}) };
    STATE.quickMessages = payload.quickMessages || [];
    if (Array.isArray(payload.labels)) STATE.labels = payload.labels;
    if (payload.conversationLabels) STATE.conversationLabels = payload.conversationLabels;
    if (payload.kqxs) STATE.kqxs = payload.kqxs;
    applySettingsUI();
    updateConnectionUI();
    renderLabelFilterBar();
    updateKqxsBadgeUI();
    loadConversations();
    loadContacts();
    return;
  }

  if (type === "kqxs_updated") {
    if (payload.config) STATE.kqxs = payload.config;
    updateKqxsBadgeUI();
    if (!$("kqxsModal").classList.contains("hidden")) renderKqxsLogs();
    if (payload.lastRun) {
      const r = payload.lastRun;
      showToast(
        `🎰 Đã ${r.manual ? "gửi" : "tự động gửi"} KQXS ${r.regionLabel} (${r.resultDate}): ${r.okCount} thành công${r.failCount ? `, ${r.failCount} lỗi` : ""}`,
        r.failCount ? "info" : "success"
      );
    }
    return;
  }

  if (type === "workspace_merged" && payload?.switchToken) {
    // Automatically switch this browser's cookie to the shared workspace for this Zalo/Telegram account
    api("/api/auth/switch-workspace", {
      method: "POST",
      body: { switchToken: payload.switchToken }
    })
      .then(async (res) => {
        if (res?.user) {
          await enterWorkspaceAfterAuth(res.user);
          showToast(payload.message || "Đã tự động đồng bộ vào không gian dùng chung!", "success");
        }
      })
      .catch(() => {});
    return;
  }

  if (type === "status") {
    if (payload.platform === "zalo") {
      const wasConnected = STATE.zalo.connected;
      STATE.zalo = payload;
      if (!wasConnected && payload.connected) {
        showToast(`Đã đăng nhập Zalo: ${payload.selfName}`, "success");
        loadConversations();
        loadContacts();
      } else if (wasConnected && !payload.connected && payload.status === "expired") {
        showToast(payload.error || "Phiên Zalo Web đã hết hạn, vui lòng quét lại mã QR!", "error");
      }
    } else if (payload.platform === "telegram") {
      const wasConnected = STATE.telegram.connected;
      STATE.telegram = payload;
      if (!wasConnected && payload.connected) {
        showToast(`Đã đăng nhập Telegram: ${payload.selfName}`, "success");
        loadConversations();
        loadContacts();
      }
    }
    updateConnectionUI();
    updateAuthModalUI();
    if (STATE.splitMode) renderSplitView();
    return;
  }

  if (type === "directory_updated") {
    loadConversations();
    loadContacts();
    return;
  }

  if (type === "history_synced") {
    loadConversations();
    if (STATE.activeChat && STATE.activeChat.platform === payload.platform && STATE.activeChat.threadId === payload.threadId) {
      loadMessagesForChat(STATE.activeChat, false);
    }
    return;
  }

  if (type === "message") {
    onIncomingMessage(payload);
    return;
  }

  if (type === "reaction") {
    const key = `${payload.platform}:${payload.threadId}`;
    const list = STATE.messagesByKey.get(key) || [];
    const target = list.find((m) => String(m.id) === String(payload.msgId));
    if (target) {
      target.reactions = payload.reactions || target.reactions || [];
      refreshChatUIIfActive(payload.platform, payload.threadId);
    }
    return;
  }

  if (type === "undo") {
    const key = `${payload.platform}:${payload.threadId}`;
    const list = STATE.messagesByKey.get(key) || [];
    const target = list.find(
      (m) => String(m.id) === String(payload.msgId) || (payload.cliMsgId && String(m.cliMsgId) === String(payload.cliMsgId))
    );
    if (target) {
      target.isUndone = true;
      target.text = "Tin nhắn đã được thu hồi";
      target.attachments = [];
      target.sticker = null;
      refreshChatUIIfActive(payload.platform, payload.threadId);
      loadConversations();
    }
    return;
  }

  if (type === "delete") {
    for (const [k, list] of STATE.messagesByKey.entries()) {
      if (!k.startsWith(`${payload.platform}:`)) continue;
      if (payload.threadId && k !== `${payload.platform}:${payload.threadId}`) continue;
      const next = list.filter((m) => String(m.id) !== String(payload.msgId));
      if (next.length !== list.length) {
        STATE.messagesByKey.set(k, next);
        const tid = k.slice(payload.platform.length + 1);
        refreshChatUIIfActive(payload.platform, tid);
      }
    }
    return;
  }

  if (type === "typing") {
    const key = `${payload.platform}:${payload.threadId}`;
    if (STATE.typingTimers.has(key)) clearTimeout(STATE.typingTimers.get(key));
    if (STATE.activeChat && `${STATE.activeChat.platform}:${STATE.activeChat.threadId}` === key) {
      const sub = $("chatHeaderSubtitle");
      sub.textContent = `${payload.name || "Đối phương"} đang nhập...`;
      sub.classList.add("typing-live");
    }
    STATE.typingTimers.set(
      key,
      setTimeout(() => {
        STATE.typingTimers.delete(key);
        if (STATE.activeChat && `${STATE.activeChat.platform}:${STATE.activeChat.threadId}` === key) {
          updateActiveChatHeader();
        }
      }, 3500)
    );
  }
}

function onIncomingMessage(msg) {
  const key = `${msg.platform}:${msg.threadId}`;
  const list = STATE.messagesByKey.get(key) || [];
  const idx = list.findIndex((m) => String(m.id) === String(msg.id));
  if (idx >= 0) list[idx] = { ...list[idx], ...msg };
  else list.push(msg);
  list.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  STATE.messagesByKey.set(key, list);

  // Update conversation preview locally
  let conv = STATE.conversations.find((c) => c.key === key);
  const previewText = msg.isUndone
    ? "Tin nhắn đã được thu hồi"
    : (msg.isSelf ? "Bạn: " : "") + (msg.text || (msg.sticker ? "[Sticker]" : "[Media / Tệp]"));

  const isCurrentlyOpen =
    (!STATE.splitMode && STATE.activeChat && STATE.activeChat.key === key) ||
    (STATE.splitMode && STATE.splitActive[msg.platform]?.key === key);

  if (conv) {
    conv.lastMessage = previewText;
    conv.lastMessageTime = msg.timestamp;
    if (!msg.isSelf && !isCurrentlyOpen) {
      conv.unreadCount = (conv.unreadCount || 0) + 1;
    }
  } else {
    loadConversations();
  }

  renderConversationList();
  refreshChatUIIfActive(msg.platform, msg.threadId);

  if (!msg.isSelf && !conv?.muted) {
    playNotificationBeep();
    showDesktopNotify(
      `[${msg.platform === "zalo" ? "Zalo" : "Telegram"}] ${msg.senderName || conv?.name || "Tin nhắn mới"}`,
      msg.text || "[Tệp đính kèm]"
    );
  }
}

function refreshChatUIIfActive(platform, threadId) {
  const key = `${platform}:${threadId}`;
  if (!STATE.splitMode && STATE.activeChat && STATE.activeChat.key === key) {
    renderMessages($("messagesScroll"), STATE.messagesByKey.get(key) || [], STATE.activeChat);
    renderInfoDrawer();
  }
  if (STATE.splitMode && STATE.splitActive[platform]?.key === key) {
    renderSplitChatPane(platform);
  }
  if (STATE.splitMode) renderSplitList(platform);
}

/* ==================== LOAD DATA ==================== */
async function loadConversations() {
  try {
    const res = await api("/api/conversations?platform=all");
    STATE.conversations = res.conversations || [];
    renderConversationList();
    if (STATE.splitMode) {
      renderSplitList("zalo");
      renderSplitList("telegram");
    }
  } catch (err) {
    console.warn("loadConversations error:", err.message);
  }
}

async function loadContacts() {
  try {
    const res = await api("/api/contacts");
    STATE.contacts = { zalo: res.zalo || { friends: [], groups: [] }, telegram: res.telegram || { friends: [], groups: [] } };
    renderContactsTab();
  } catch (_) {}
}

async function loadMessagesForChat(conv, scrollBottom = true) {
  if (!conv) return;
  try {
    const res = await api(
      `/api/messages/${conv.platform}/${encodeURIComponent(conv.threadId)}?threadType=${encodeURIComponent(conv.threadType || "user")}&limit=80`
    );
    STATE.messagesByKey.set(conv.key, res.messages || []);
    const targetConv = STATE.conversations.find((c) => c.key === conv.key);
    if (targetConv) targetConv.unreadCount = 0;
    renderConversationList();

    if (!STATE.splitMode && STATE.activeChat?.key === conv.key) {
      renderMessages($("messagesScroll"), res.messages || [], conv, scrollBottom);
      renderInfoDrawer();
    }
    if (STATE.splitMode && STATE.splitActive[conv.platform]?.key === conv.key) {
      renderSplitChatPane(conv.platform, scrollBottom);
    }
  } catch (err) {
    showToast("Không tải được tin nhắn: " + err.message, "error");
  }
}

/* ==================== CONNECTION & AUTH UI ==================== */
function updateConnectionUI() {
  const z = STATE.zalo;
  const t = STATE.telegram;

  $("railDotZalo").classList.toggle("on", Boolean(z.connected));
  $("railDotTg").classList.toggle("on", Boolean(t.connected));

  const railAvt = $("railAvatar");
  if (z.connected && z.selfAvatar) {
    railAvt.innerHTML = `<img src="${escHtml(z.selfAvatar)}" alt="" />`;
  } else if (t.connected && t.selfAvatar) {
    railAvt.innerHTML = `<img src="${escHtml(t.selfAvatar)}" alt="" onerror="this.remove()" />`;
  } else {
    railAvt.textContent = z.connected ? getInitials(z.selfName) : t.connected ? getInitials(t.selfName) : "ZT";
  }

  $("connPillZalo").classList.toggle("connected", Boolean(z.connected));
  if (z.connected) {
    $("connTextZalo").textContent = `Zalo: ${z.selfName}`;
    $("connPillZalo").style.borderColor = "";
  } else if (z.status === "expired") {
    $("connTextZalo").textContent = "Zalo: Hết phiên (Quét QR)";
    $("connPillZalo").style.borderColor = "var(--danger)";
  } else {
    $("connTextZalo").textContent = "Zalo: Đăng nhập QR";
    $("connPillZalo").style.borderColor = "";
  }

  $("connPillTg").classList.toggle("connected", Boolean(t.connected));
  $("connTextTg").textContent = t.connected ? `TG: ${t.selfName}` : "Telegram: Đăng nhập";

  $("splitZaloTitle").textContent = z.connected ? `Zalo — ${z.selfName}` : "Zalo Web (Chưa đăng nhập)";
  $("splitTgTitle").textContent = t.connected ? `Telegram — ${t.selfName}` : "Telegram Web (Chưa đăng nhập)";

  // Profile tab card
  $("profileAccountsBox").innerHTML = `
    <div style="display:flex;flex-direction:column;gap:8px;">
      <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-radius:10px;background:var(--bg-app);">
        <div>
          <span class="platform-tag zalo">Zalo</span>
          <strong style="margin-left:6px;">${z.connected ? escHtml(z.selfName) : "Chưa đăng nhập"}</strong>
        </div>
        <span style="font-size:12px;color:${z.connected ? "var(--success)" : "var(--text-muted)"};">${z.connected ? "● Online" : "Offline"}</span>
      </div>
      <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-radius:10px;background:var(--bg-app);">
        <div>
          <span class="platform-tag telegram">TG</span>
          <strong style="margin-left:6px;">${t.connected ? escHtml(t.selfName) : "Chưa đăng nhập"}</strong>
        </div>
        <span style="font-size:12px;color:${t.connected ? "var(--success)" : "var(--text-muted)"};">${t.connected ? "● Online" : "Offline"}</span>
      </div>
    </div>
  `;
}

function updateAuthModalUI() {
  const z = STATE.zalo;
  const t = STATE.telegram;

  // --- Zalo panel ---
  $("authZaloBadge").textContent = z.connected
    ? `Đã kết nối (${z.selfName})`
    : z.status === "waiting_scan"
      ? "Chờ quét QR..."
      : z.status === "expired"
        ? "Hết phiên"
        : "Chưa kết nối";
  $("authZaloBadge").style.color = z.connected ? "var(--success)" : z.status === "expired" ? "var(--danger)" : "var(--text-secondary)";
  $("btnZaloLogout").classList.toggle("hidden", !z.connected);
  $("btnZaloSyncPhone").classList.toggle("hidden", !z.connected);
  $("btnZaloReconnect").classList.toggle("hidden", !z.hasSavedSession || z.connected);

  const zStatus = $("authZaloStatusBox");
  const zQr = $("zaloQrBox");
  if (z.connected) {
    zStatus.className = "status-banner ok";
    zStatus.textContent = `✅ Đang đăng nhập Zalo Web: ${z.selfName} (UID: ${z.selfUid})`;
    zQr.innerHTML = z.selfAvatar
      ? `<img src="${escHtml(z.selfAvatar)}" style="border-radius:50%;width:120px;height:120px;object-fit:cover;" />`
      : `<div style="font-size:48px;">✅</div>`;
  } else if (z.status === "scanned") {
    zStatus.className = "status-banner info";
    zStatus.textContent = `📱 Đã quét bởi ${z.scannedName}. Hãy bấm "Xác nhận đăng nhập" trên điện thoại!`;
  } else if (z.qrBase64) {
    zStatus.className = "status-banner info";
    zStatus.textContent = "Mở ứng dụng Zalo trên điện thoại → Quét mã QR bên dưới.";
    zQr.innerHTML = `<img src="${z.qrBase64}" alt="Zalo QR" />`;
  } else if (z.error) {
    zStatus.className = "status-banner err";
    zStatus.textContent = z.error;
    zQr.textContent = 'Nhấn "Tạo mã QR Zalo" để thử lại';
  } else {
    zStatus.className = "status-banner info";
    zStatus.textContent = "Mở app Zalo trên điện thoại → Quét mã QR để đăng nhập song song.";
    zQr.textContent = 'Nhấn "Tạo mã QR Zalo" để bắt đầu đăng nhập';
  }

  // --- Telegram panel ---
  if (t.apiId && !$("tgApiIdInput").value) {
    $("tgApiIdInput").value = t.apiId;
  }
  if (t.hasCredentials) {
    $("tgCredDetails").open = false;
  }
  const credSummary = $("tgCredDetails").querySelector("summary");
  if (credSummary) {
    credSummary.textContent = t.usingServerDefaultCreds
      ? "Máy chủ đã cấu hình sẵn Telegram API (tùy chọn nhập key riêng)"
      : "Cấu hình Telegram API ID & API Hash (nhập 1 lần)";
  }

  $("authTgBadge").textContent = t.connected ? `Đã kết nối (${t.selfName})` : t.status === "waiting_scan" ? "Chờ quét QR..." : "Chưa kết nối";
  $("authTgBadge").style.color = t.connected ? "var(--success)" : "var(--text-secondary)";
  $("btnTgLogout").classList.toggle("hidden", !t.connected);
  $("btnTgReconnect").classList.toggle("hidden", !t.hasSavedSession || t.connected);

  const tStatus = $("authTgStatusBox");
  const tQr = $("tgQrBox");
  $("tgOtpStep").classList.toggle("hidden", t.status !== "waiting_code");
  $("tg2faStep").classList.toggle("hidden", t.status !== "need_password");
  if (t.status === "need_password") {
    $("tg2faLabel").textContent = t.passwordHint
      ? `Mật khẩu 2FA (Gợi ý: ${t.passwordHint})`
      : "Mật khẩu xác minh 2 bước (2FA)";
  }

  if (t.connected) {
    tStatus.className = "status-banner ok";
    tStatus.textContent = `✅ Đang đăng nhập Telegram: ${t.selfName} ${t.selfUsername || t.selfPhone || ""}`;
    tQr.innerHTML = `<div style="font-size:46px;">✈️✅</div>`;
  } else if (t.status === "need_password") {
    tStatus.className = "status-banner info";
    tStatus.textContent = "Tài khoản Telegram có bật bảo mật 2 lớp (2FA). Vui lòng nhập mật khẩu bên dưới.";
  } else if (t.status === "waiting_code") {
    tStatus.className = "status-banner info";
    tStatus.textContent = "Đã gửi mã OTP tới app Telegram của bạn. Hãy nhập mã xác nhận bên dưới.";
  } else if (t.qrBase64) {
    tStatus.className = "status-banner info";
    tStatus.textContent = "Mở Telegram trên điện thoại → Cài đặt → Thiết bị → Liên kết thiết bị → Quét mã QR.";
    tQr.innerHTML = `<img src="${t.qrBase64}" alt="Telegram QR" />`;
  } else if (t.error) {
    tStatus.className = "status-banner err";
    tStatus.textContent = t.error;
  } else if (!t.hasCredentials) {
    tStatus.className = "status-banner info";
    tStatus.textContent = "Bước 1: Nhập API ID & API Hash (từ my.telegram.org), sau đó quét QR hoặc nhập SĐT.";
  } else {
    tStatus.className = "status-banner info";
    tStatus.textContent = "Đã lưu API credentials. Nhấn Tạo mã QR Telegram hoặc chọn tab Số điện thoại.";
    tQr.textContent = 'Nhấn "Tạo mã QR Telegram" để hiển thị mã';
  }
}

/* ==================== RENDER CONVERSATION LIST ==================== */
function renderConversationList() {
  const container = $("conversationList");
  const q = STATE.searchQuery.trim().toLowerCase();

  let totalUnread = 0;
  for (const c of STATE.conversations) totalUnread += Number(c.unreadCount || 0);
  const badgeText = totalUnread > 99 ? "99+" : String(totalUnread);
  for (const bid of ["railUnreadBadge", "mobileUnreadBadge"]) {
    const b = $(bid);
    b.textContent = badgeText;
    b.classList.toggle("hidden", totalUnread <= 0);
  }

  const filtered = STATE.conversations.filter((c) => {
    if (STATE.chatFilter === "zalo" && c.platform !== "zalo") return false;
    if (STATE.chatFilter === "telegram" && c.platform !== "telegram") return false;
    if (STATE.chatFilter === "unread" && !(c.unreadCount > 0)) return false;
    if (STATE.chatFilter === "group" && c.threadType !== "group" && c.threadType !== "channel") return false;
    if (STATE.activeLabelFilter) {
      const assigned = STATE.conversationLabels[c.key] || [];
      if (!assigned.includes(STATE.activeLabelFilter)) return false;
    }
    if (q) {
      const hay = `${c.name || ""} ${c.lastMessage || ""} ${c.username || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    const notLoggedBoth = !STATE.zalo.connected && !STATE.telegram.connected;
    container.innerHTML = `
      <div style="padding:36px 20px;text-align:center;color:var(--text-secondary);">
        <div style="font-size:36px;margin-bottom:8px;">💬</div>
        <div style="font-weight:600;margin-bottom:6px;">${notLoggedBoth ? "Chưa có tài khoản nào đăng nhập" : "Không có cuộc hội thoại phù hợp"}</div>
        <div style="font-size:12.5px;margin-bottom:14px;">${notLoggedBoth ? "Hãy kết nối Zalo Web và/hoặc Telegram Web để bắt đầu nhắn tin song song." : "Thử đổi bộ lọc hoặc đồng bộ lại danh sách."}</div>
        ${notLoggedBoth ? '<button class="btn btn-primary btn-sm" onclick="openAuthModal()">Đăng nhập ngay</button>' : ""}
      </div>
    `;
    return;
  }

  container.innerHTML = filtered
    .map((c) => {
      const isActive = STATE.activeChat && STATE.activeChat.key === c.key;
      const lblIds = STATE.conversationLabels[c.key] || [];
      const lblPills = lblIds
        .map((id) => STATE.labels.find((l) => l.id === id))
        .filter(Boolean)
        .map((l) => `<span class="conv-label-pill" style="background:${escHtml(l.color)};">${escHtml(l.name)}</span>`)
        .join("");
      return `
        <div class="conv-item ${isActive ? "active" : ""}" data-conv-key="${escHtml(c.key)}">
          <div class="avatar-box">${renderAvatarHtml(c)}</div>
          <div class="conv-info">
            <div class="conv-row-1">
              <div class="conv-name">
                ${c.pinned ? '<span title="Đã ghim">📌</span>' : ""}
                <span>${escHtml(c.name)}</span>
              </div>
              <span class="conv-time">${formatShortTime(c.lastMessageTime)}</span>
            </div>
            <div class="conv-row-2">
              <div class="conv-preview ${c.unreadCount > 0 ? "unread" : ""}">${escHtml(c.lastMessage || (c.threadType === "group" ? `${c.memberCount || ""} thành viên` : "Bắt đầu trò chuyện"))}</div>
              <div class="conv-meta-icons">
                ${c.muted ? '<span class="meta-tag" title="Đã tắt thông báo">🔕</span>' : ""}
                ${c.unreadCount > 0 ? `<span class="unread-pill">${c.unreadCount > 99 ? "99+" : c.unreadCount}</span>` : ""}
              </div>
            </div>
            ${lblPills ? `<div class="conv-labels-row">${lblPills}</div>` : ""}
          </div>
        </div>
      `;
    })
    .join("");

  container.querySelectorAll(".conv-item").forEach((el) => {
    el.addEventListener("click", () => {
      const key = el.getAttribute("data-conv-key");
      const conv = STATE.conversations.find((c) => c.key === key);
      if (conv) selectConversation(conv);
    });
  });
}

function selectConversation(conv) {
  STATE.activeChat = conv;
  STATE.replyingTo = null;
  STATE.editingMsg = null;
  STATE.inChatSearch = "";
  $("inChatSearchBar").classList.add("hidden");
  $("inChatSearchInput").value = "";
  updateReplyBanner();

  $("chatEmptyState").classList.add("hidden");
  $("activeChatWrapper").classList.remove("hidden");
  document.body.classList.add("mobile-chat-open");

  updateActiveChatHeader();
  renderConversationList();

  const cached = STATE.messagesByKey.get(conv.key);
  if (cached) {
    renderMessages($("messagesScroll"), cached, conv, true);
  } else {
    $("messagesScroll").innerHTML = `<div style="text-align:center;color:var(--text-muted);padding:24px;">Đang tải tin nhắn...</div>`;
  }
  loadMessagesForChat(conv, true);
  renderInfoDrawer();
}

function updateActiveChatHeader() {
  const c = STATE.activeChat;
  if (!c) return;
  $("chatHeaderAvatar").innerHTML = renderAvatarHtml(c);
  $("chatHeaderName").textContent = c.name;
  const tag = $("chatHeaderPlatformTag");
  tag.textContent = c.platform === "zalo" ? "Zalo" : "Telegram";
  tag.className = `platform-tag ${c.platform}`;

  const sub = $("chatHeaderSubtitle");
  sub.classList.remove("typing-live");
  if (c.isCloud) sub.textContent = "Kho lưu trữ cá nhân của bạn";
  else if (c.threadType === "group" || c.threadType === "channel") {
    sub.textContent = c.memberCount ? `${c.memberCount} thành viên` : c.threadType === "channel" ? "Kênh Telegram" : "Nhóm trò chuyện";
  } else if (c.online) sub.textContent = "Đang hoạt động";
  else sub.textContent = c.username || (c.platform === "zalo" ? "Zalo Web" : "Telegram Web");

  $("btnPinConv").classList.toggle("active", Boolean(c.pinned));
  $("btnMuteConv").classList.toggle("active", Boolean(c.muted));
}

/* ==================== RENDER MESSAGES ==================== */
function renderMessages(container, messages, conv, scrollBottom = false) {
  if (!container) return;
  const searchQ = container === $("messagesScroll") ? STATE.inChatSearch.trim().toLowerCase() : "";
  let list = messages || [];
  let matchCount = 0;

  if (searchQ) {
    list = list.filter((m) => (m.text || "").toLowerCase().includes(searchQ));
    matchCount = list.length;
    $("inChatSearchCount").textContent = `${matchCount} kết quả`;
  } else if (container === $("messagesScroll")) {
    $("inChatSearchCount").textContent = "";
  }

  if (list.length === 0) {
    container.innerHTML = `
      <div style="margin:auto;text-align:center;color:var(--text-muted);padding:30px;">
        <div style="font-size:32px;margin-bottom:6px;">👋</div>
        <div>${searchQ ? "Không tìm thấy tin nhắn khớp từ khóa." : "Chưa có tin nhắn nào. Hãy gửi lời chào!"}</div>
      </div>
    `;
    return;
  }

  let html = "";
  if (conv.platform === "telegram" && !searchQ && list.length >= 20) {
    html += `<button class="load-more-btn" data-load-older="${escHtml(conv.key)}" data-oldest-id="${escHtml(list[0].id)}">Tải tin nhắn cũ hơn</button>`;
  }

  let lastDateStr = "";
  for (const m of list) {
    const dateHeading = formatDateHeading(m.timestamp || Date.now());
    if (dateHeading !== lastDateStr) {
      html += `<div class="date-divider">${escHtml(dateHeading)}</div>`;
      lastDateStr = dateHeading;
    }

    const rowCls = m.isSelf ? "self" : "other";
    const isStickerOnly = Boolean(m.sticker && !m.text && (!m.attachments || m.attachments.length === 0));
    const showSenderName = !m.isSelf && (conv.threadType === "group" || conv.threadType === "channel");

    let attachmentsHtml = "";
    if (m.attachments && m.attachments.length > 0) {
      attachmentsHtml = `<div class="msg-attachments">` +
        m.attachments
          .map((a) => {
            if (a.kind === "image") {
              return `<img class="msg-img" src="${escHtml(a.url || a.thumb)}" alt="${escHtml(a.name)}" onclick="openLightbox('${escHtml(a.url || a.thumb)}')" />`;
            }
            if (a.kind === "video") {
              return `<video class="msg-video" controls src="${escHtml(a.url)}"></video>`;
            }
            if (a.kind === "voice") {
              return `<audio class="msg-audio" controls src="${escHtml(a.url)}"></audio>`;
            }
            if (a.kind === "link") {
              return `<a class="msg-file-card" href="${escHtml(a.url)}" target="_blank" rel="noopener"><span>🔗</span><div><div style="font-weight:600;font-size:13px;">${escHtml(a.name)}</div><div style="font-size:11px;color:var(--text-muted);">${escHtml(a.url.slice(0, 48))}</div></div></a>`;
            }
            return `<a class="msg-file-card" href="${escHtml(a.url)}" target="_blank" download="${escHtml(a.name)}"><span style="font-size:22px;">📄</span><div style="min-width:0;"><div style="font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(a.name)}</div><div style="font-size:11px;color:var(--text-muted);">${formatBytes(a.size)}</div></div></a>`;
          })
          .join("") +
        `</div>`;
    }

    let stickerHtml = "";
    if (m.sticker) {
      stickerHtml = m.sticker.url
        ? `<img class="msg-sticker-img" src="${escHtml(m.sticker.url)}" alt="Sticker" />`
        : `<div style="font-size:40px;">🎨</div>`;
    }

    let quoteHtml = "";
    if (m.quote && m.quote.text) {
      quoteHtml = `
        <div class="msg-quote">
          <div class="msg-quote-sender">${escHtml(m.quote.senderName || "Trả lời")}</div>
          <div class="msg-quote-text">${escHtml(m.quote.text)}</div>
        </div>
      `;
    }

    // Group reactions
    let reactHtml = "";
    if (m.reactions && m.reactions.length > 0) {
      const counts = new Map();
      for (const r of m.reactions) counts.set(r.emoji, (counts.get(r.emoji) || 0) + 1);
      reactHtml = `<div class="msg-reactions">` +
        Array.from(counts.entries())
          .map(([em, cnt]) => `<span class="reaction-chip">${escHtml(em)}${cnt > 1 ? ` <b>${cnt}</b>` : ""}</span>`)
          .join("") +
        `</div>`;
    }

    const encodedId = escHtml(m.id);
    const encodedKey = escHtml(conv.key);
    const actionsHtml = !m.isUndone
      ? `
        <div class="msg-actions-bar">
          <button class="msg-act-btn" title="Thả cảm xúc" onclick="openReactionPicker(event, '${encodedKey}', '${encodedId}')">😊</button>
          <button class="msg-act-btn" title="Trả lời" onclick="startReply('${encodedKey}', '${encodedId}')">↩</button>
          <button class="msg-act-btn" title="Chuyển tiếp (Zalo ↔ TG)" onclick="openForwardModal('${encodedKey}', '${encodedId}')">↪</button>
          ${m.text ? `<button class="msg-act-btn" title="Sao chép" onclick="copyMsgText('${encodedKey}', '${encodedId}')">📋</button>` : ""}
          ${m.isSelf && conv.platform === "telegram" && m.text ? `<button class="msg-act-btn" title="Sửa tin nhắn" onclick="startEditMsg('${encodedKey}', '${encodedId}')">✏️</button>` : ""}
          ${m.isSelf ? `<button class="msg-act-btn" title="Thu hồi" onclick="undoMsg('${encodedKey}', '${encodedId}')">⏪</button>` : ""}
          <button class="msg-act-btn" title="Xóa" onclick="deleteMsg('${encodedKey}', '${encodedId}')">🗑</button>
        </div>
      `
      : "";

    html += `
      <div class="msg-row ${rowCls}" data-msg-id="${encodedId}">
        ${!m.isSelf ? `<div class="msg-sender-avt">${m.senderAvatar ? `<img src="${escHtml(m.senderAvatar)}" onerror="this.remove()" />` : escHtml(getInitials(m.senderName))}</div>` : ""}
        <div class="msg-bubble-wrap">
          ${showSenderName ? `<div class="msg-sender-name">${escHtml(m.senderName)}</div>` : ""}
          <div class="msg-bubble ${m.isUndone ? "undone" : ""} ${isStickerOnly ? "sticker-only" : ""}">
            ${quoteHtml}
            ${stickerHtml}
            ${m.text && !isStickerOnly ? `<div class="msg-text">${linkify(m.text)}</div>` : ""}
            ${attachmentsHtml}
            <div class="msg-footer">
              ${m.edited ? "<span>Đã sửa</span>" : ""}
              <span>${formatMsgTime(m.timestamp)}</span>
              ${m.isSelf ? "<span>✓</span>" : ""}
            </div>
          </div>
          ${reactHtml}
        </div>
        ${actionsHtml}
      </div>
    `;
  }

  const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 140;
  container.innerHTML = html;

  // Bind load older telegram messages
  container.querySelectorAll("[data-load-older]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const oldestId = btn.getAttribute("data-oldest-id");
      btn.textContent = "Đang tải...";
      try {
        const res = await api(
          `/api/messages/${conv.platform}/${encodeURIComponent(conv.threadId)}?limit=50&offsetId=${encodeURIComponent(oldestId)}`
        );
        const existing = STATE.messagesByKey.get(conv.key) || [];
        const mergedMap = new Map();
        for (const item of [...(res.messages || []), ...existing]) mergedMap.set(String(item.id), item);
        const merged = Array.from(mergedMap.values()).sort((a, b) => a.timestamp - b.timestamp);
        STATE.messagesByKey.set(conv.key, merged);
        renderMessages(container, merged, conv, false);
      } catch (e) {
        showToast("Lỗi tải thêm: " + e.message, "error");
      }
    });
  });

  if (scrollBottom || nearBottom) {
    container.scrollTop = container.scrollHeight;
  }
}

/* ==================== MESSAGE ACTIONS ==================== */
function findMessageByKeyAndId(chatKey, msgId) {
  const list = STATE.messagesByKey.get(chatKey) || [];
  return list.find((m) => String(m.id) === String(msgId)) || null;
}

window.openLightbox = function (src) {
  $("lightboxImg").src = src;
  $("imageLightbox").classList.remove("hidden");
};

window.openReactionPicker = function (ev, chatKey, msgId) {
  ev.stopPropagation();
  STATE.reactingTarget = { chatKey, msgId };
  const pop = $("reactionPopover");
  pop.classList.remove("hidden");
  const x = Math.min(ev.clientX - 80, window.innerWidth - 260);
  const y = Math.max(ev.clientY - 56, 12);
  pop.style.left = `${Math.max(10, x)}px`;
  pop.style.top = `${y}px`;
};

$("reactionPopover").querySelectorAll("button").forEach((btn) => {
  btn.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    const emoji = btn.getAttribute("data-emoji");
    const target = STATE.reactingTarget;
    $("reactionPopover").classList.add("hidden");
    if (!target) return;
    const msg = findMessageByKeyAndId(target.chatKey, target.msgId);
    if (!msg) return;
    try {
      await api("/api/react", {
        method: "POST",
        body: {
          platform: msg.platform,
          threadId: msg.threadId,
          threadType: msg.threadType,
          msgId: msg.id,
          cliMsgId: msg.cliMsgId,
          emoji
        }
      });
    } catch (e) {
      showToast("Không thả được cảm xúc: " + e.message, "error");
    }
  });
});

document.addEventListener("click", () => {
  $("reactionPopover").classList.add("hidden");
});

window.startReply = function (chatKey, msgId) {
  const msg = findMessageByKeyAndId(chatKey, msgId);
  if (!msg) return;
  STATE.editingMsg = null;
  STATE.replyingTo = msg;
  updateReplyBanner();
  $("messageInput").focus();
};

window.startEditMsg = function (chatKey, msgId) {
  const msg = findMessageByKeyAndId(chatKey, msgId);
  if (!msg) return;
  STATE.replyingTo = null;
  STATE.editingMsg = msg;
  $("messageInput").value = msg.text || "";
  updateReplyBanner();
  $("messageInput").focus();
};

function updateReplyBanner() {
  const banner = $("replyBanner");
  if (STATE.editingMsg) {
    banner.classList.remove("hidden");
    $("replyBannerTitle").textContent = "Đang chỉnh sửa tin nhắn";
    $("replyBannerText").textContent = STATE.editingMsg.text || "";
  } else if (STATE.replyingTo) {
    banner.classList.remove("hidden");
    $("replyBannerTitle").textContent = `Đang trả lời ${STATE.replyingTo.senderName || ""}`;
    $("replyBannerText").textContent = STATE.replyingTo.text || "[Tệp đính kèm]";
  } else {
    banner.classList.add("hidden");
  }
}

window.copyMsgText = function (chatKey, msgId) {
  const msg = findMessageByKeyAndId(chatKey, msgId);
  if (!msg?.text) return;
  navigator.clipboard.writeText(msg.text).then(() => showToast("Đã sao chép tin nhắn"));
};

window.undoMsg = async function (chatKey, msgId) {
  const msg = findMessageByKeyAndId(chatKey, msgId);
  if (!msg) return;
  try {
    await api("/api/undo", {
      method: "POST",
      body: {
        platform: msg.platform,
        threadId: msg.threadId,
        threadType: msg.threadType,
        msgId: msg.id,
        cliMsgId: msg.cliMsgId
      }
    });
    showToast("Đã thu hồi tin nhắn");
  } catch (e) {
    showToast("Thu hồi thất bại: " + e.message, "error");
  }
};

window.deleteMsg = async function (chatKey, msgId) {
  const msg = findMessageByKeyAndId(chatKey, msgId);
  if (!msg) return;
  try {
    await api("/api/delete-message", {
      method: "POST",
      body: {
        platform: msg.platform,
        threadId: msg.threadId,
        threadType: msg.threadType,
        msgId: msg.id,
        cliMsgId: msg.cliMsgId,
        uidFrom: msg.senderId,
        onlyMe: true
      }
    });
    showToast("Đã xóa tin nhắn");
  } catch (e) {
    showToast("Xóa thất bại: " + e.message, "error");
  }
};

/* ==================== FORWARD MODAL (CROSS-PLATFORM) ==================== */
window.openForwardModal = function (chatKey, msgId) {
  const msg = findMessageByKeyAndId(chatKey, msgId);
  if (!msg) return;
  STATE.forwardingMsg = msg;
  $("forwardSearchInput").value = "";
  renderForwardTargets();
  openModal("forwardModal");
};

function renderForwardTargets() {
  const q = $("forwardSearchInput").value.trim().toLowerCase();
  const list = STATE.conversations.filter((c) => !q || (c.name || "").toLowerCase().includes(q));
  $("forwardTargetsList").innerHTML = list
    .map(
      (c) => `
      <div class="conv-item" onclick="doForwardTo('${escHtml(c.key)}')">
        <div class="avatar-box" style="width:38px;height:38px;">${renderAvatarHtml(c)}</div>
        <div class="conv-info">
          <div class="conv-name">${escHtml(c.name)}</div>
          <div style="font-size:11.5px;color:var(--text-muted);">${c.platform === "zalo" ? "Zalo" : "Telegram"}</div>
        </div>
        <button class="btn btn-primary btn-sm">Gửi</button>
      </div>
    `
    )
    .join("");
}

window.doForwardTo = async function (targetKey) {
  const target = STATE.conversations.find((c) => c.key === targetKey);
  const src = STATE.forwardingMsg;
  if (!target || !src) return;
  try {
    await api("/api/forward", {
      method: "POST",
      body: {
        sourcePlatform: src.platform,
        targetPlatform: target.platform,
        fromThreadId: src.threadId,
        msgId: src.id,
        targetThreadId: target.threadId,
        targetThreadType: target.threadType,
        text: src.text || "[Tin nhắn chuyển tiếp]"
      }
    });
    closeModal("forwardModal");
    showToast(`Đã chuyển tiếp tới ${target.name} (${target.platform.toUpperCase()})`, "success");
  } catch (e) {
    showToast("Chuyển tiếp thất bại: " + e.message, "error");
  }
};

/* ==================== SEND MESSAGE & ATTACHMENTS & VOICE ==================== */
function renderPendingFiles() {
  const box = $("attachmentsPreview");
  if (STATE.pendingFiles.length === 0) {
    box.classList.add("hidden");
    box.innerHTML = "";
    return;
  }
  box.classList.remove("hidden");
  box.innerHTML = STATE.pendingFiles
    .map((f, idx) => {
      const isImg = f.type.startsWith("image/");
      const thumb = isImg ? `<img src="${URL.createObjectURL(f)}" />` : `<span style="font-size:22px;">📎</span>`;
      return `
        <div class="att-thumb">
          ${thumb}
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(f.name)}</span>
          <button class="att-remove" onclick="removePendingFile(${idx})">✕</button>
        </div>
      `;
    })
    .join("");
}

window.removePendingFile = function (idx) {
  STATE.pendingFiles.splice(idx, 1);
  renderPendingFiles();
};

async function sendCurrentMessage(customConv = null, customText = null, customFiles = null) {
  const conv = customConv || STATE.activeChat;
  if (!conv) return;
  const input = $("messageInput");
  const text = customText !== null ? customText : input.value;
  const files = customFiles !== null ? customFiles : STATE.pendingFiles;

  if (!text.trim() && files.length === 0) return;

  // Handle edit mode (Telegram)
  if (!customConv && STATE.editingMsg) {
    try {
      await api("/api/edit-message", {
        method: "POST",
        body: {
          platform: conv.platform,
          threadId: conv.threadId,
          msgId: STATE.editingMsg.id,
          text: text.trim()
        }
      });
      STATE.editingMsg = null;
      input.value = "";
      autoGrowTextarea(input);
      updateReplyBanner();
      showToast("Đã sửa tin nhắn", "success");
    } catch (e) {
      showToast("Sửa tin nhắn lỗi: " + e.message, "error");
    }
    return;
  }

  const fd = new FormData();
  fd.append("platform", conv.platform);
  fd.append("threadId", conv.threadId);
  fd.append("threadType", conv.threadType || "user");
  fd.append("text", text);
  if (!customConv && STATE.replyingTo) {
    fd.append("replyTo", JSON.stringify(STATE.replyingTo));
  }
  for (const f of files) {
    fd.append("files", f, f.name || "upload.bin");
  }

  if (!customConv) {
    input.value = "";
    autoGrowTextarea(input);
    STATE.replyingTo = null;
    STATE.pendingFiles = [];
    updateReplyBanner();
    renderPendingFiles();
    $("quickMsgPopup").classList.add("hidden");
  }

  try {
    await api("/api/send", { method: "POST", body: fd });
  } catch (e) {
    showToast("Gửi tin nhắn thất bại: " + e.message, "error");
  }
}

function autoGrowTextarea(el) {
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 110)}px`;
}

// Voice Recording (MediaRecorder)
async function startVoiceRecording() {
  if (!STATE.activeChat) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    STATE.recChunks = [];
    const mr = new MediaRecorder(stream);
    STATE.mediaRecorder = mr;
    mr.ondataavailable = (e) => {
      if (e.data.size > 0) STATE.recChunks.push(e.data);
    };
    mr.start();

    STATE.recSeconds = 0;
    $("recTimer").textContent = "00:00";
    $("composerInputWrap").classList.add("hidden");
    $("voiceRecordingBar").classList.remove("hidden");

    STATE.recTimerHandle = setInterval(() => {
      STATE.recSeconds++;
      const mm = String(Math.floor(STATE.recSeconds / 60)).padStart(2, "0");
      const ss = String(STATE.recSeconds % 60).padStart(2, "0");
      $("recTimer").textContent = `${mm}:${ss}`;
    }, 1000);
  } catch (e) {
    showToast("Không truy cập được micro: " + e.message, "error");
  }
}

function stopVoiceRecording(shouldSend) {
  clearInterval(STATE.recTimerHandle);
  $("composerInputWrap").classList.remove("hidden");
  $("voiceRecordingBar").classList.add("hidden");
  const mr = STATE.mediaRecorder;
  STATE.mediaRecorder = null;
  if (!mr) return;

  mr.onstop = async () => {
    mr.stream.getTracks().forEach((t) => t.stop());
    if (shouldSend && STATE.recChunks.length > 0 && STATE.activeChat) {
      const blob = new Blob(STATE.recChunks, { type: "audio/ogg" });
      const file = new File([blob], `voice_${Date.now()}.ogg`, { type: "audio/ogg" });
      await sendCurrentMessage(STATE.activeChat, "", [file]);
      showToast("Đã gửi tin nhắn thoại", "success");
    }
  };
  if (mr.state !== "inactive") mr.stop();
}

/* ==================== INFO DRAWER ==================== */
function renderInfoDrawer() {
  const drawer = $("infoDrawer");
  if (drawer.classList.contains("hidden") || !STATE.activeChat) return;
  const c = STATE.activeChat;
  const msgs = STATE.messagesByKey.get(c.key) || [];
  const images = [];
  const files = [];
  for (const m of msgs) {
    for (const a of m.attachments || []) {
      if (a.kind === "image") images.push(a);
      else if (a.kind === "file") files.push(a);
    }
  }

  $("infoDrawerContent").innerHTML = `
    <div class="info-profile">
      <div class="avatar-box">${renderAvatarHtml(c)}</div>
      <div style="font-weight:700;font-size:16px;">${escHtml(c.name)}</div>
      <div style="font-size:12px;color:var(--text-secondary);margin-top:3px;">
        ${c.platform === "zalo" ? "Zalo Web" : "Telegram Web"} ${c.username ? "• " + escHtml(c.username) : ""}
      </div>
      <div class="info-quick-grid">
        <button class="info-quick-btn" onclick="toggleMuteActive()">
          <span style="font-size:20px;">${c.muted ? "🔔" : "🔕"}</span>
          <span>${c.muted ? "Bật TB" : "Tắt TB"}</span>
        </button>
        <button class="info-quick-btn" onclick="togglePinActive()">
          <span style="font-size:20px;">📌</span>
          <span>${c.pinned ? "Bỏ ghim" : "Ghim chat"}</span>
        </button>
        <button class="info-quick-btn" onclick="openLabelsModal(true)">
          <span style="font-size:20px;">🏷️</span>
          <span>Phân loại</span>
        </button>
      </div>
      ${
        c.platform === "zalo"
          ? `<div style="display:flex;gap:8px;width:100%;margin-top:10px;flex-wrap:wrap;">
              <button class="btn btn-outline btn-sm" style="flex:1;" onclick="openZaloReminderModal()">⏰ Nhắc hẹn</button>
              ${c.threadType === "user" ? '<button class="btn btn-outline btn-sm" style="flex:1;" onclick="openZaloAliasModal()">Đổi tên gợi nhớ</button>' : ""}
              ${c.threadType === "group" ? '<button class="btn btn-outline btn-sm" style="flex:1;" onclick="openZaloPollModal()">Tạo bình chọn</button>' : ""}
            </div>`
          : ""
      }
    </div>

    <div class="info-section">
      <div class="info-section-title">Ảnh / Media (${images.length})</div>
      ${
        images.length
          ? `<div class="media-mini-grid">${images
              .slice(-9)
              .reverse()
              .map((img) => `<img src="${escHtml(img.thumb || img.url)}" onclick="openLightbox('${escHtml(img.url || img.thumb)}')" />`)
              .join("")}</div>`
          : `<div style="font-size:12.5px;color:var(--text-muted);">Chưa có hình ảnh nào được chia sẻ</div>`
      }
    </div>

    <div class="info-section">
      <div class="info-section-title">Tệp đính kèm (${files.length})</div>
      ${
        files.length
          ? files
              .slice(-8)
              .reverse()
              .map(
                (f) =>
                  `<a class="msg-file-card" style="margin-bottom:6px;" href="${escHtml(f.url)}" target="_blank"><span>📄</span><div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;">${escHtml(f.name)}</div></a>`
              )
              .join("")
          : `<div style="font-size:12.5px;color:var(--text-muted);">Chưa có tệp nào</div>`
      }
    </div>
  `;
}

window.togglePinActive = async function () {
  const c = STATE.activeChat;
  if (!c) return;
  try {
    const res = await api("/api/pin", {
      method: "POST",
      body: { platform: c.platform, threadId: c.threadId, threadType: c.threadType, pinned: !c.pinned }
    });
    c.pinned = res.pinned;
    updateActiveChatHeader();
    renderInfoDrawer();
    loadConversations();
    showToast(c.pinned ? "Đã ghim hội thoại" : "Đã bỏ ghim hội thoại");
  } catch (e) {
    showToast(e.message, "error");
  }
};

window.toggleMuteActive = async function () {
  const c = STATE.activeChat;
  if (!c) return;
  try {
    const res = await api("/api/mute", {
      method: "POST",
      body: { platform: c.platform, threadId: c.threadId, threadType: c.threadType, muted: !c.muted }
    });
    c.muted = res.muted;
    updateActiveChatHeader();
    renderInfoDrawer();
    loadConversations();
    showToast(c.muted ? "Đã tắt thông báo" : "Đã bật thông báo");
  } catch (e) {
    showToast(e.message, "error");
  }
};

/* ==================== ZALO EXTRA MODALS (POLL / REMINDER / ALIAS) ==================== */
window.openZaloReminderModal = function () {
  const c = STATE.activeChat;
  if (!c || c.platform !== "zalo") return;
  $("zaloExtraTitle").textContent = "Tạo nhắc hẹn Zalo";
  $("zaloExtraBody").innerHTML = `
    <div class="field-group">
      <label>Nội dung nhắc hẹn</label>
      <input type="text" class="field-input" id="remTitle" placeholder="Vd: Họp team lúc 9h..." />
    </div>
    <div class="field-group">
      <label>Thời gian nhắc</label>
      <input type="datetime-local" class="field-input" id="remTime" />
    </div>
    <button class="btn btn-primary" style="width:100%;" onclick="submitZaloReminder()">Tạo nhắc hẹn</button>
  `;
  openModal("zaloExtraModal");
};

window.submitZaloReminder = async function () {
  const c = STATE.activeChat;
  const title = $("remTitle").value.trim();
  const timeVal = $("remTime").value;
  if (!title) return showToast("Nhập nội dung nhắc hẹn", "error");
  try {
    await api("/api/zalo/reminder", {
      method: "POST",
      body: {
        threadId: c.threadId,
        threadType: c.threadType,
        title,
        startTime: timeVal ? new Date(timeVal).getTime() : Date.now() + 3600000
      }
    });
    closeModal("zaloExtraModal");
    showToast("Đã tạo nhắc hẹn Zalo!", "success");
  } catch (e) {
    showToast(e.message, "error");
  }
};

window.openZaloPollModal = function () {
  const c = STATE.activeChat;
  if (!c || c.platform !== "zalo" || c.threadType !== "group") return;
  $("zaloExtraTitle").textContent = "Tạo bình chọn nhóm Zalo";
  $("zaloExtraBody").innerHTML = `
    <div class="field-group">
      <label>Câu hỏi bình chọn</label>
      <input type="text" class="field-input" id="pollQ" placeholder="Trưa nay ăn gì?" />
    </div>
    <div class="field-group">
      <label>Các phương án (mỗi dòng 1 phương án)</label>
      <textarea class="field-input" id="pollOpts" rows="4" placeholder="Phở bò&#10;Cơm tấm&#10;Bún chả"></textarea>
    </div>
    <button class="btn btn-primary" style="width:100%;" onclick="submitZaloPoll()">Tạo bình chọn</button>
  `;
  openModal("zaloExtraModal");
};

window.submitZaloPoll = async function () {
  const c = STATE.activeChat;
  const question = $("pollQ").value.trim();
  const options = $("pollOpts").value.split("\n").map((s) => s.trim()).filter(Boolean);
  if (!question || options.length < 2) return showToast("Cần câu hỏi và ít nhất 2 phương án", "error");
  try {
    await api("/api/zalo/poll", {
      method: "POST",
      body: { groupId: c.threadId, question, options }
    });
    closeModal("zaloExtraModal");
    showToast("Đã tạo bình chọn Zalo!", "success");
  } catch (e) {
    showToast(e.message, "error");
  }
};

window.openZaloAliasModal = function () {
  const c = STATE.activeChat;
  if (!c || c.platform !== "zalo") return;
  $("zaloExtraTitle").textContent = "Đổi tên gợi nhớ Zalo";
  $("zaloExtraBody").innerHTML = `
    <div class="field-group">
      <label>Tên gợi nhớ mới cho ${escHtml(c.name)}</label>
      <input type="text" class="field-input" id="aliasInput" value="${escHtml(c.name)}" />
    </div>
    <button class="btn btn-primary" style="width:100%;" onclick="submitZaloAlias()">Lưu tên gợi nhớ</button>
  `;
  openModal("zaloExtraModal");
};

window.submitZaloAlias = async function () {
  const c = STATE.activeChat;
  const alias = $("aliasInput").value.trim();
  try {
    await api("/api/zalo/alias", { method: "POST", body: { uid: c.threadId, alias } });
    c.name = alias || c.name;
    updateActiveChatHeader();
    loadConversations();
    closeModal("zaloExtraModal");
    showToast("Đã cập nhật tên gợi nhớ!", "success");
  } catch (e) {
    showToast(e.message, "error");
  }
};

/* ==================== DUAL SPLIT VIEW (ZALO LEFT | TELEGRAM RIGHT) ==================== */
window.toggleSplitMode = function (forceVal) {
  STATE.splitMode = typeof forceVal === "boolean" ? forceVal : !STATE.splitMode;
  $("unifiedView").classList.toggle("hidden", STATE.splitMode);
  $("splitView").classList.toggle("hidden", !STATE.splitMode);
  $("topSplitToggleBtn").classList.toggle("active-split", STATE.splitMode);
  $("railSplitBtn").classList.toggle("active", STATE.splitMode);
  if (STATE.splitMode) renderSplitView();
};

function renderSplitView() {
  renderSplitList("zalo");
  renderSplitList("telegram");
  renderSplitChatPane("zalo");
  renderSplitChatPane("telegram");
}

function renderSplitList(platform) {
  const listEl = platform === "zalo" ? $("splitListZalo") : $("splitListTelegram");
  const isConn = platform === "zalo" ? STATE.zalo.connected : STATE.telegram.connected;
  const items = STATE.conversations.filter((c) => c.platform === platform);

  if (!isConn && items.length === 0) {
    listEl.innerHTML = `
      <div style="padding:20px 12px;text-align:center;color:var(--text-secondary);font-size:12.5px;">
        <p>Chưa đăng nhập ${platform === "zalo" ? "Zalo" : "Telegram"}</p>
        <button class="btn ${platform === "zalo" ? "btn-primary" : "btn-tg"} btn-sm" onclick="openAuthModal()">Đăng nhập</button>
      </div>
    `;
    return;
  }

  listEl.innerHTML = items
    .map((c) => {
      const active = STATE.splitActive[platform]?.key === c.key;
      return `
        <div class="conv-item ${active ? "active" : ""}" onclick="selectSplitChat('${platform}', '${escHtml(c.key)}')">
          <div class="avatar-box">${renderAvatarHtml(c)}</div>
          <div class="conv-info">
            <div class="conv-row-1">
              <div class="conv-name">${escHtml(c.name)}</div>
            </div>
            <div class="conv-row-2">
              <div class="conv-preview">${escHtml(c.lastMessage || "")}</div>
              ${c.unreadCount > 0 ? `<span class="unread-pill">${c.unreadCount}</span>` : ""}
            </div>
          </div>
        </div>
      `;
    })
    .join("");
}

window.selectSplitChat = function (platform, key) {
  const conv = STATE.conversations.find((c) => c.key === key);
  if (!conv) return;
  STATE.splitActive[platform] = conv;
  renderSplitList(platform);
  renderSplitChatPane(platform, true);
  loadMessagesForChat(conv, true);
};

function renderSplitChatPane(platform, scrollBottom = false) {
  const col = platform === "zalo" ? $("splitChatZalo") : $("splitChatTelegram");
  const conv = STATE.splitActive[platform];
  if (!conv) {
    col.innerHTML = `
      <div class="chat-empty-state" style="padding:20px;">
        <div style="font-size:34px;">${platform === "zalo" ? "💙" : "✈️"}</div>
        <div style="font-weight:700;">Chọn hội thoại ${platform === "zalo" ? "Zalo" : "Telegram"}</div>
        <div style="font-size:12.5px;">Nhắn tin song song cùng lúc không cần chuyển tab</div>
      </div>
    `;
    return;
  }

  const scrollId = `splitScroll_${platform}`;
  const inputId = `splitInput_${platform}`;
  const fileId = `splitFile_${platform}`;

  if (!col.querySelector(`#${scrollId}`) || col.getAttribute("data-active-key") !== conv.key) {
    col.setAttribute("data-active-key", conv.key);
    col.innerHTML = `
      <div class="chat-header" style="height:48px;padding:0 10px;">
        <div class="chat-header-left">
          <div class="avatar-box" style="width:32px;height:32px;">${renderAvatarHtml(conv)}</div>
          <div class="chat-title-wrap">
            <div class="chat-title" style="font-size:13.5px;">${escHtml(conv.name)}</div>
          </div>
        </div>
      </div>
      <div class="messages-scroll" id="${scrollId}" style="padding:10px;"></div>
      <div class="composer-area">
        <div class="composer-row" style="padding:6px 8px;">
          <button class="icon-btn" title="Gửi ảnh / tệp" onclick="document.getElementById('${fileId}').click()">📎</button>
          <input type="file" id="${fileId}" class="hidden" onchange="sendSplitFile('${platform}', this)" />
          <div class="composer-input-wrap" style="padding:5px 10px;">
            <input type="text" id="${inputId}" class="composer-textarea" style="height:24px;" placeholder="Nhắn tin ${platform === "zalo" ? "Zalo" : "Telegram"}..." onkeydown="if(event.key==='Enter'){sendSplitText('${platform}');}" />
          </div>
          <button class="send-btn" style="width:34px;height:34px;background:${platform === "zalo" ? "var(--zalo-blue)" : "var(--tg-blue)"};" onclick="sendSplitText('${platform}')">➤</button>
        </div>
      </div>
    `;
  }

  const msgs = STATE.messagesByKey.get(conv.key) || [];
  renderMessages($(scrollId), msgs, conv, scrollBottom);
}

window.sendSplitText = async function (platform) {
  const conv = STATE.splitActive[platform];
  const inp = $(`splitInput_${platform}`);
  if (!conv || !inp || !inp.value.trim()) return;
  const text = inp.value;
  inp.value = "";
  await sendCurrentMessage(conv, text, []);
};

window.sendSplitFile = async function (platform, fileInput) {
  const conv = STATE.splitActive[platform];
  if (!conv || !fileInput.files?.length) return;
  await sendCurrentMessage(conv, "", Array.from(fileInput.files));
  fileInput.value = "";
};

/* ==================== CONTACTS TAB ==================== */
function renderContactsTab() {
  const box = $("contactsListContent");
  const tab = STATE.contactSubTab;
  let items = [];
  if (tab === "zalo-friends") items = STATE.contacts.zalo.friends || [];
  else if (tab === "zalo-groups") items = STATE.contacts.zalo.groups || [];
  else if (tab === "tg-friends") items = STATE.contacts.telegram.friends || [];
  else if (tab === "tg-groups") items = STATE.contacts.telegram.groups || [];

  if (items.length === 0) {
    box.innerHTML = `<div style="text-align:center;color:var(--text-muted);padding:24px;font-size:13px;">Chưa có dữ liệu danh bạ. Hãy đăng nhập và nhấn Đồng bộ.</div>`;
    return;
  }

  box.innerHTML = items
    .map(
      (item) => `
      <div class="conv-item" onclick="openChatFromContact('${item.platform}', '${escHtml(item.threadId)}', '${escHtml(item.threadType)}', '${escHtml(item.name)}', '${escHtml(item.avatar || "")}')">
        <div class="avatar-box" style="width:42px;height:42px;">${renderAvatarHtml(item)}</div>
        <div class="conv-info">
          <div class="conv-name">${escHtml(item.name)}</div>
          <div class="conv-preview">${escHtml(item.username || item.phone || (item.memberCount ? `${item.memberCount} thành viên` : item.platform.toUpperCase()))}</div>
        </div>
      </div>
    `
    )
    .join("");
}

window.openChatFromContact = function (platform, threadId, threadType, name, avatar) {
  const key = `${platform}:${threadId}`;
  let conv = STATE.conversations.find((c) => c.key === key);
  if (!conv) {
    conv = { key, platform, threadId, threadType, name, avatar, unreadCount: 0 };
    STATE.conversations.unshift(conv);
  }
  switchNav("chats");
  selectConversation(conv);
};

/* ==================== QUICK MESSAGES ==================== */
function renderQuickMsgPopup(filterText = "") {
  const pop = $("quickMsgPopup");
  const q = filterText.toLowerCase();
  const list = STATE.quickMessages.filter(
    (qm) => !q || qm.keyword.toLowerCase().includes(q) || qm.content.toLowerCase().includes(q)
  );
  if (list.length === 0) {
    pop.classList.add("hidden");
    return;
  }
  pop.classList.remove("hidden");
  pop.innerHTML = list
    .map(
      (qm) => `
      <div class="qm-item" onclick="insertQuickMsg(${JSON.stringify(qm.content).replace(/"/g, "&quot;")})">
        <span class="qm-key">${escHtml(qm.keyword)}</span>
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(qm.content)}</span>
      </div>
    `
    )
    .join("");
}

window.insertQuickMsg = function (text) {
  const inp = $("messageInput");
  inp.value = text;
  autoGrowTextarea(inp);
  $("quickMsgPopup").classList.add("hidden");
  inp.focus();
};

function renderQuickMsgManager() {
  $("qmManageList").innerHTML = STATE.quickMessages
    .map(
      (qm, idx) => `
      <div style="display:flex;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid var(--border-color);">
        <span class="qm-key">${escHtml(qm.keyword)}</span>
        <span style="flex:1;font-size:13px;">${escHtml(qm.content)}</span>
        <button class="btn btn-danger btn-sm" onclick="deleteQuickMsg(${idx})">Xóa</button>
      </div>
    `
    )
    .join("");
}

window.deleteQuickMsg = async function (idx) {
  STATE.quickMessages.splice(idx, 1);
  await api("/api/quick-messages", { method: "POST", body: { quickMessages: STATE.quickMessages } });
  renderQuickMsgManager();
};

/* ==================== SETTINGS & NAVIGATION ==================== */
function applySettingsUI() {
  document.body.classList.toggle("dark", Boolean(STATE.settings.darkMode));
  $("setDarkMode").checked = Boolean(STATE.settings.darkMode);
  $("setSoundEnabled").checked = Boolean(STATE.settings.soundEnabled);
  $("setDesktopNotify").checked = Boolean(STATE.settings.desktopNotifications);
  $("setEnterSend").checked = STATE.settings.enterToSend !== false;
}

function saveSettingsPatch(patch) {
  STATE.settings = { ...STATE.settings, ...patch };
  applySettingsUI();
  api("/api/settings", { method: "POST", body: patch }).catch(() => {});
}

function switchNav(nav) {
  STATE.activeNav = nav;
  if (STATE.splitMode) toggleSplitMode(false);
  document.body.classList.remove("mobile-chat-open");

  document.querySelectorAll("[data-nav]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-nav") === nav);
  });

  $("tabPanelChats").classList.toggle("hidden", nav !== "chats");
  $("tabPanelContacts").classList.toggle("hidden", nav !== "contacts");
  $("tabPanelTools").classList.toggle("hidden", nav !== "tools");
  $("tabPanelProfile").classList.toggle("hidden", nav !== "profile");

  if (nav === "contacts") renderContactsTab();
}

/* ==================== CREATE GROUP MODAL ==================== */
function populateCreateGroupMembers() {
  const platform = $("cgPlatformSelect").value;
  const friends = platform === "zalo" ? STATE.contacts.zalo.friends : STATE.contacts.telegram.friends;
  if (!friends || friends.length === 0) {
    $("cgMembersList").innerHTML = `<div style="padding:12px;text-align:center;color:var(--text-muted);font-size:12.5px;">Chưa có danh bạ ${platform}. Hãy đăng nhập & đồng bộ trước.</div>`;
    return;
  }
  $("cgMembersList").innerHTML = friends
    .map(
      (f) => `
      <label style="display:flex;align-items:center;gap:8px;padding:6px;cursor:pointer;border-radius:8px;">
        <input type="checkbox" class="cg-member-cb" value="${escHtml(f.threadId)}" />
        <span>${escHtml(f.name)}</span>
      </label>
    `
    )
    .join("");
}

/* ==================== STICKERS & EMOJI ==================== */
function initEmojiGrid() {
  $("emojiGrid").innerHTML = EMOJI_LIST.map((em) => `<button class="emoji-btn" type="button">${em}</button>`).join("");
  $("emojiGrid").querySelectorAll(".emoji-btn").forEach((b) => {
    b.addEventListener("click", () => {
      const inp = $("messageInput");
      inp.value += b.textContent;
      autoGrowTextarea(inp);
      inp.focus();
    });
  });
}

async function searchZaloStickers() {
  const q = $("stickerSearchInput").value.trim() || "hello";
  const grid = $("stickerGrid");
  grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:18px;color:var(--text-muted);">Đang tìm sticker Zalo...</div>`;
  try {
    const res = await api(`/api/zalo/stickers?q=${encodeURIComponent(q)}`);
    const stickers = res.stickers || [];
    if (stickers.length === 0) {
      grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:18px;color:var(--text-muted);">Không tìm thấy sticker phù hợp</div>`;
      return;
    }
    grid.innerHTML = stickers
      .map(
        (s, i) => `
        <div class="sticker-item" data-st-idx="${i}">
          <img src="${escHtml(s.url)}" alt="Sticker" loading="lazy" />
        </div>
      `
      )
      .join("");
    grid.querySelectorAll(".sticker-item").forEach((el) => {
      el.addEventListener("click", async () => {
        if (!STATE.activeChat || STATE.activeChat.platform !== "zalo") {
          return showToast("Sticker Zalo chỉ gửi được trong hội thoại Zalo", "error");
        }
        const st = stickers[Number(el.getAttribute("data-st-idx"))];
        $("pickerTray").classList.add("hidden");
        try {
          await api("/api/zalo/sticker", {
            method: "POST",
            body: {
              threadId: STATE.activeChat.threadId,
              threadType: STATE.activeChat.threadType,
              sticker: st
            }
          });
        } catch (e) {
          showToast("Gửi sticker lỗi: " + e.message, "error");
        }
      });
    });
  } catch (e) {
    grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:18px;color:var(--danger);font-size:12.5px;">${escHtml(e.message)}</div>`;
  }
}

/* ==================== BIND ALL UI EVENTS ==================== */
function bindEvents() {
  // Navigation
  document.querySelectorAll("[data-nav]").forEach((btn) => {
    btn.addEventListener("click", () => switchNav(btn.getAttribute("data-nav")));
  });
  $("railProfileBtn").addEventListener("click", openAuthModal);
  $("railAuthBtn").addEventListener("click", openAuthModal);
  $("connPillZalo").addEventListener("click", openAuthModal);
  $("connPillTg").addEventListener("click", openAuthModal);
  $("emptyOpenAuthBtn").addEventListener("click", openAuthModal);
  $("profileManageAuthBtn").addEventListener("click", openAuthModal);

  // Split view toggles
  $("topSplitToggleBtn").addEventListener("click", () => toggleSplitMode());
  $("railSplitBtn").addEventListener("click", () => toggleSplitMode());
  $("emptyOpenSplitBtn").addEventListener("click", () => toggleSplitMode(true));
  $("toolsSplitViewBtn").addEventListener("click", () => toggleSplitMode(true));

  // Filter chips
  $("chatFilterChips").querySelectorAll(".chip").forEach((ch) => {
    ch.addEventListener("click", () => {
      STATE.chatFilter = ch.getAttribute("data-filter");
      $("chatFilterChips").querySelectorAll(".chip").forEach((x) => x.classList.remove("active"));
      ch.classList.add("active");
      renderConversationList();
    });
  });

  // Search
  $("globalSearchInput").addEventListener("input", (e) => {
    STATE.searchQuery = e.target.value;
    renderConversationList();
  });

  // Mobile back button
  $("mobileBackBtn").addEventListener("click", () => {
    document.body.classList.remove("mobile-chat-open");
  });

  // Chat header buttons
  $("btnAssignLabels").addEventListener("click", () => openLabelsModal(true));
  $("openLabelsModalBtn").addEventListener("click", () => openLabelsModal(false));
  $("btnAddLabel").addEventListener("click", addNewLabel);
  $("railKqxsBtn").addEventListener("click", openKqxsModal);
  $("openKqxsModalBtn").addEventListener("click", openKqxsModal);
  $("btnKqxsPreview").addEventListener("click", previewKqxs);
  $("btnKqxsSave").addEventListener("click", saveKqxsConfig);
  $("btnKqxsSendNow").addEventListener("click", sendKqxsNow);
  $("kqxsRecipSearch").addEventListener("input", renderKqxsRecipientList);
  $("kqxsRecipFilter").addEventListener("change", renderKqxsRecipientList);
  $("btnKqxsSelectAll").addEventListener("click", () => selectFilteredKqxsRecipients(true));
  $("btnKqxsClearAll").addEventListener("click", () => {
    STATE.kqxsDraftSelected.clear();
    renderKqxsRecipientList();
  });
  $("btnToggleInChatSearch").addEventListener("click", () => {
    $("inChatSearchBar").classList.toggle("hidden");
    if (!$("inChatSearchBar").classList.contains("hidden")) $("inChatSearchInput").focus();
  });
  $("closeInChatSearch").addEventListener("click", () => {
    STATE.inChatSearch = "";
    $("inChatSearchInput").value = "";
    $("inChatSearchBar").classList.add("hidden");
    if (STATE.activeChat) renderMessages($("messagesScroll"), STATE.messagesByKey.get(STATE.activeChat.key) || [], STATE.activeChat);
  });
  $("inChatSearchInput").addEventListener("input", (e) => {
    STATE.inChatSearch = e.target.value;
    if (STATE.activeChat) renderMessages($("messagesScroll"), STATE.messagesByKey.get(STATE.activeChat.key) || [], STATE.activeChat);
  });
  $("btnPinConv").addEventListener("click", togglePinActive);
  $("btnMuteConv").addEventListener("click", toggleMuteActive);
  $("btnToggleInfoDrawer").addEventListener("click", () => {
    $("infoDrawer").classList.toggle("hidden");
    renderInfoDrawer();
  });
  $("closeInfoDrawerBtn").addEventListener("click", () => $("infoDrawer").classList.add("hidden"));

  // Composer
  const msgInput = $("messageInput");
  msgInput.addEventListener("input", () => {
    autoGrowTextarea(msgInput);
    const val = msgInput.value;
    if (val.startsWith("/")) renderQuickMsgPopup(val);
    else $("quickMsgPopup").classList.add("hidden");

    // Throttled typing indicator
    if (STATE.activeChat && Date.now() - STATE.lastTypingSent > 4000 && val.trim()) {
      STATE.lastTypingSent = Date.now();
      api("/api/typing", {
        method: "POST",
        body: {
          platform: STATE.activeChat.platform,
          threadId: STATE.activeChat.threadId,
          threadType: STATE.activeChat.threadType
        }
      }).catch(() => {});
    }
  });

  msgInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && STATE.settings.enterToSend) {
      e.preventDefault();
      sendCurrentMessage();
    }
  });

  // Paste image from clipboard (Ctrl+V)
  msgInput.addEventListener("paste", (e) => {
    const items = e.clipboardData?.items || [];
    for (const item of items) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) {
          STATE.pendingFiles.push(file);
          renderPendingFiles();
        }
      }
    }
  });

  // Drag & drop files into chat pane
  const chatPane = $("mainChatPane");
  chatPane.addEventListener("dragover", (e) => e.preventDefault());
  chatPane.addEventListener("drop", (e) => {
    e.preventDefault();
    if (!STATE.activeChat) return;
    if (e.dataTransfer?.files?.length) {
      STATE.pendingFiles.push(...Array.from(e.dataTransfer.files));
      renderPendingFiles();
    }
  });

  $("btnSendMessage").addEventListener("click", () => sendCurrentMessage());
  $("cancelReplyBtn").addEventListener("click", () => {
    STATE.replyingTo = null;
    STATE.editingMsg = null;
    updateReplyBanner();
  });

  $("btnAttachFile").addEventListener("click", () => $("hiddenFileInput").click());
  $("hiddenFileInput").addEventListener("change", (e) => {
    if (e.target.files?.length) {
      STATE.pendingFiles.push(...Array.from(e.target.files));
      renderPendingFiles();
    }
    e.target.value = "";
  });

  $("btnVoiceRecord").addEventListener("click", startVoiceRecording);
  $("cancelVoiceBtn").addEventListener("click", () => stopVoiceRecording(false));
  $("sendVoiceBtn").addEventListener("click", () => stopVoiceRecording(true));

  $("btnQuickMsgTrigger").addEventListener("click", () => {
    const pop = $("quickMsgPopup");
    if (pop.classList.contains("hidden")) renderQuickMsgPopup("");
    else pop.classList.add("hidden");
  });

  // Emoji & Sticker tray
  $("btnTogglePicker").addEventListener("click", () => {
    $("pickerTray").classList.toggle("hidden");
  });
  document.querySelectorAll(".picker-tab").forEach((t) => {
    t.addEventListener("click", () => {
      const mode = t.getAttribute("data-ptab");
      document.querySelectorAll(".picker-tab").forEach((x) => x.classList.remove("active"));
      t.classList.add("active");
      $("pickerEmojiPane").classList.toggle("hidden", mode !== "emoji");
      $("pickerStickerPane").classList.toggle("hidden", mode !== "sticker");
      if (mode === "sticker" && STATE.zalo.connected) searchZaloStickers();
    });
  });
  $("stickerSearchBtn").addEventListener("click", searchZaloStickers);
  $("stickerSearchInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") searchZaloStickers();
  });

  // --- ZALO AUTH ACTIONS ---
  $("btnZaloStartQr").addEventListener("click", async () => {
    try {
      await api("/api/zalo/login-qr", { method: "POST" });
      showToast("Đang tạo mã QR Zalo Web...");
    } catch (e) {
      showToast(e.message, "error");
    }
  });
  $("btnZaloSyncPhone").addEventListener("click", async () => {
    const btn = $("btnZaloSyncPhone");
    btn.disabled = true;
    btn.textContent = "Đang đồng bộ...";
    showToast("Đang gửi yêu cầu đồng bộ tin nhắn — hãy mở app Zalo trên điện thoại nếu được hỏi xác nhận!");
    try {
      const res = await api("/api/zalo/sync-messages", { method: "POST", body: { days: 14 } });
      showToast(`Đã đồng bộ ${res.messagesCount || 0} tin nhắn từ ${res.conversationsCount || 0} hội thoại!`, "success");
      await loadConversations();
      if (STATE.activeChat?.platform === "zalo") await loadMessagesForChat(STATE.activeChat, true);
    } catch (e) {
      showToast("Đồng bộ tin nhắn lỗi: " + e.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "📲 Đồng bộ tin từ ĐT";
    }
  });
  $("btnZaloReconnect").addEventListener("click", async () => {
    try {
      await api("/api/zalo/reconnect", { method: "POST" });
      showToast("Đã kết nối lại Zalo Web!", "success");
    } catch (e) {
      showToast(e.message, "error");
    }
  });
  $("btnZaloLogout").addEventListener("click", async () => {
    await api("/api/zalo/logout", { method: "POST" });
    showToast("Đã đăng xuất Zalo Web");
    loadConversations();
  });

  // --- TELEGRAM AUTH ACTIONS ---
  $("btnSaveTgCreds").addEventListener("click", async () => {
    try {
      await api("/api/telegram/credentials", {
        method: "POST",
        body: { apiId: $("tgApiIdInput").value, apiHash: $("tgApiHashInput").value }
      });
      showToast("Đã lưu Telegram API ID & API Hash!", "success");
    } catch (e) {
      showToast(e.message, "error");
    }
  });

  $("tgAuthModeTabs").querySelectorAll(".sub-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.getAttribute("data-tgmode");
      $("tgAuthModeTabs").querySelectorAll(".sub-tab").forEach((x) => x.classList.remove("active"));
      btn.classList.add("active");
      $("tgModeQrBox").classList.toggle("hidden", mode !== "qr");
      $("tgModePhoneBox").classList.toggle("hidden", mode !== "phone");
    });
  });

  $("btnTgStartQr").addEventListener("click", async () => {
    try {
      await api("/api/telegram/login-qr", { method: "POST" });
      showToast("Đang tạo mã QR Telegram Web...");
    } catch (e) {
      showToast(e.message, "error");
    }
  });
  $("btnTgReconnect").addEventListener("click", async () => {
    try {
      await api("/api/telegram/reconnect", { method: "POST" });
      showToast("Đã kết nối lại Telegram Web!", "success");
    } catch (e) {
      showToast(e.message, "error");
    }
  });
  $("btnTgLogout").addEventListener("click", async () => {
    await api("/api/telegram/logout", { method: "POST" });
    showToast("Đã đăng xuất Telegram Web");
    loadConversations();
  });
  $("btnTgSendCode").addEventListener("click", async () => {
    try {
      await api("/api/telegram/login-phone", { method: "POST", body: { phone: $("tgPhoneInput").value } });
      showToast("Đã gửi mã xác nhận OTP tới Telegram của bạn!", "success");
    } catch (e) {
      showToast(e.message, "error");
    }
  });
  $("btnTgVerifyOtp").addEventListener("click", async () => {
    try {
      await api("/api/telegram/submit-code", { method: "POST", body: { code: $("tgOtpInput").value } });
      showToast("Đang xác thực mã OTP...");
    } catch (e) {
      showToast(e.message, "error");
    }
  });
  $("btnTgVerify2fa").addEventListener("click", async () => {
    try {
      await api("/api/telegram/submit-password", { method: "POST", body: { password: $("tg2faInput").value } });
      $("tg2faInput").value = "";
      showToast("Đang xác thực mật khẩu 2FA...");
    } catch (e) {
      showToast(e.message, "error");
    }
  });

  // Contacts tab
  $("contactSubTabs").querySelectorAll(".sub-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      STATE.contactSubTab = btn.getAttribute("data-ctab");
      $("contactSubTabs").querySelectorAll(".sub-tab").forEach((x) => x.classList.remove("active"));
      btn.classList.add("active");
      renderContactsTab();
    });
  });
  $("contactsRefreshBtn").addEventListener("click", async () => {
    showToast("Đang đồng bộ danh bạ Zalo & Telegram...");
    if (STATE.zalo.connected) await api("/api/zalo/sync", { method: "POST" }).catch(() => {});
    if (STATE.telegram.connected) await api("/api/telegram/sync", { method: "POST" }).catch(() => {});
    await loadContacts();
    await loadConversations();
    showToast("Đồng bộ hoàn tất!", "success");
  });

  // Tools shortcuts
  $("openZaloCloudBtn").addEventListener("click", () => {
    const cloud = STATE.conversations.find((c) => c.platform === "zalo" && c.isCloud);
    if (!cloud) return showToast("Hãy đăng nhập Zalo Web trước để mở Cloud của tôi", "error");
    switchNav("chats");
    selectConversation(cloud);
  });
  $("openTgSavedBtn").addEventListener("click", () => {
    const saved = STATE.conversations.find((c) => c.platform === "telegram" && c.isCloud);
    if (!saved) return showToast("Hãy đăng nhập Telegram Web trước để mở Saved Messages", "error");
    switchNav("chats");
    selectConversation(saved);
  });
  $("openQuickMsgModalBtn").addEventListener("click", () => {
    renderQuickMsgManager();
    openModal("quickMsgModal");
  });
  $("btnAddQuickMsg").addEventListener("click", async () => {
    let key = $("qmNewKey").value.trim();
    const content = $("qmNewContent").value.trim();
    if (!key || !content) return showToast("Nhập đủ phím tắt và nội dung", "error");
    if (!key.startsWith("/")) key = "/" + key;
    STATE.quickMessages.push({ id: `qm_${Date.now()}`, keyword: key, content });
    await api("/api/quick-messages", { method: "POST", body: { quickMessages: STATE.quickMessages } });
    $("qmNewKey").value = "";
    $("qmNewContent").value = "";
    renderQuickMsgManager();
  });

  // Find Friend / Global Search modal
  const openFindModal = () => {
    $("findUserResults").innerHTML = "";
    $("findQueryInput").value = "";
    openModal("findFriendModal");
  };
  $("topAddFriendBtn").addEventListener("click", openFindModal);
  $("contactsFindBtn").addEventListener("click", openFindModal);

  $("findPlatformTabs").querySelectorAll(".sub-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      STATE.findPlatform = btn.getAttribute("data-fplat");
      $("findPlatformTabs").querySelectorAll(".sub-tab").forEach((x) => x.classList.remove("active"));
      btn.classList.add("active");
      $("findQueryInput").placeholder =
        STATE.findPlatform === "zalo" ? "Nhập số điện thoại Zalo (vd: 0912345678)..." : "Nhập @username hoặc tên Telegram...";
      $("findUserResults").innerHTML = "";
    });
  });

  $("btnDoFindUser").addEventListener("click", async () => {
    const q = $("findQueryInput").value.trim();
    if (!q) return;
    const out = $("findUserResults");
    out.innerHTML = `<div style="text-align:center;color:var(--text-muted);padding:14px;">Đang tìm kiếm...</div>`;
    try {
      if (STATE.findPlatform === "zalo") {
        const res = await api("/api/zalo/find-user", { method: "POST", body: { phone: q } });
        const u = res.user;
        out.innerHTML = `
          <div class="section-card" style="display:flex;align-items:center;gap:12px;">
            <div class="avatar-box" style="width:48px;height:48px;">${renderAvatarHtml({ platform: "zalo", name: u.name, avatar: u.avatar })}</div>
            <div style="flex:1;">
              <div style="font-weight:700;">${escHtml(u.name)}</div>
              <div style="font-size:12px;color:var(--text-secondary);">${escHtml(u.phone)}</div>
            </div>
            <div style="display:flex;flex-direction:column;gap:6px;">
              <button class="btn btn-primary btn-sm" onclick="openChatFromContact('zalo','${escHtml(u.uid)}','user','${escHtml(u.name)}','${escHtml(u.avatar)}');closeModal('findFriendModal');">Nhắn tin</button>
              <button class="btn btn-outline btn-sm" onclick="sendZaloFriendReq('${escHtml(u.uid)}')">Kết bạn</button>
            </div>
          </div>
        `;
      } else {
        const res = await api(`/api/telegram/search?q=${encodeURIComponent(q)}`);
        const items = res.results || [];
        if (!items.length) {
          out.innerHTML = `<div style="text-align:center;color:var(--text-muted);padding:14px;">Không tìm thấy kết quả Telegram.</div>`;
          return;
        }
        out.innerHTML = items
          .map(
            (u) => `
            <div class="conv-item" onclick="openChatFromContact('telegram','${escHtml(u.threadId)}','${escHtml(u.threadType)}','${escHtml(u.name)}','${escHtml(u.avatar)}');closeModal('findFriendModal');">
              <div class="avatar-box" style="width:40px;height:40px;">${renderAvatarHtml(u)}</div>
              <div class="conv-info">
                <div class="conv-name">${escHtml(u.name)}</div>
                <div class="conv-preview">${escHtml(u.username || u.threadType)}</div>
              </div>
              <button class="btn btn-tg btn-sm">Mở chat</button>
            </div>
          `
          )
          .join("");
      }
    } catch (e) {
      out.innerHTML = `<div class="status-banner err">${escHtml(e.message)}</div>`;
    }
  });

  // Create Group modal
  const openCreateGroup = () => {
    populateCreateGroupMembers();
    openModal("createGroupModal");
  };
  $("topCreateGroupBtn").addEventListener("click", openCreateGroup);
  $("toolsCreateGroupBtn").addEventListener("click", openCreateGroup);
  $("cgPlatformSelect").addEventListener("change", populateCreateGroupMembers);
  $("btnConfirmCreateGroup").addEventListener("click", async () => {
    const platform = $("cgPlatformSelect").value;
    const name = $("cgNameInput").value.trim();
    const members = Array.from(document.querySelectorAll(".cg-member-cb:checked")).map((el) => el.value);
    if (!name || members.length === 0) return showToast("Nhập tên nhóm và chọn thành viên", "error");
    try {
      await api("/api/create-group", { method: "POST", body: { platform, name, members } });
      closeModal("createGroupModal");
      $("cgNameInput").value = "";
      showToast(`Đã tạo nhóm "${name}" trên ${platform.toUpperCase()}!`, "success");
      loadConversations();
    } catch (e) {
      showToast(e.message, "error");
    }
  });

  // Forward search
  $("forwardSearchInput").addEventListener("input", renderForwardTargets);

  // Settings toggles
  $("setDarkMode").addEventListener("change", (e) => saveSettingsPatch({ darkMode: e.target.checked }));
  $("setSoundEnabled").addEventListener("change", (e) => saveSettingsPatch({ soundEnabled: e.target.checked }));
  $("setDesktopNotify").addEventListener("change", (e) => {
    if (e.target.checked && "Notification" in window && Notification.permission === "default") {
      Notification.requestPermission();
    }
    saveSettingsPatch({ desktopNotifications: e.target.checked });
  });
  $("setEnterSend").addEventListener("change", (e) => saveSettingsPatch({ enterToSend: e.target.checked }));
}

window.sendZaloFriendReq = async function (uid) {
  try {
    await api("/api/zalo/friend-request", { method: "POST", body: { uid, message: "Xin chào, mình kết bạn nhé!" } });
    showToast("Đã gửi lời mời kết bạn Zalo!", "success");
  } catch (e) {
    showToast(e.message, "error");
  }
};

/* ==================== KQXS AUTO-SEND DAILY ==================== */
function updateKqxsBadgeUI() {
  const b = $("kqxsToolsBadge");
  if (!b) return;
  const cfg = STATE.kqxs || {};
  const count = (cfg.recipients || []).length;
  if (cfg.enabled) {
    b.textContent = `BẬT • ${count} nhận`;
    b.style.background = "rgba(22,163,74,0.16)";
    b.style.color = "var(--success)";
  } else {
    b.textContent = count > 0 ? `Tắt • ${count} nhận` : "Tắt";
    b.style.background = "var(--bg-app)";
    b.style.color = "var(--text-secondary)";
  }
}

function getAllCandidateRecipients() {
  const map = new Map();
  for (const c of STATE.conversations || []) {
    map.set(c.key, {
      key: c.key,
      platform: c.platform,
      threadId: c.threadId,
      threadType: c.threadType || "user",
      name: c.name || c.threadId,
      avatar: c.avatar || ""
    });
  }
  const extraLists = [
    ...(STATE.contacts?.zalo?.friends || []),
    ...(STATE.contacts?.zalo?.groups || []),
    ...(STATE.contacts?.telegram?.friends || []),
    ...(STATE.contacts?.telegram?.groups || [])
  ];
  for (const item of extraLists) {
    const key = `${item.platform}:${item.threadId}`;
    if (!map.has(key)) {
      map.set(key, {
        key,
        platform: item.platform,
        threadId: item.threadId,
        threadType: item.threadType || "user",
        name: item.name || item.threadId,
        avatar: item.avatar || ""
      });
    }
  }
  for (const saved of STATE.kqxsDraftSelected.values()) {
    if (!map.has(saved.key)) map.set(saved.key, saved);
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name, "vi"));
}

async function openKqxsModal() {
  try {
    const res = await api("/api/kqxs/config");
    STATE.kqxs = res.config || STATE.kqxs;
  } catch (_) {}

  const cfg = STATE.kqxs;
  $("kqxsEnabledToggle").checked = Boolean(cfg.enabled);
  $("kqxsIncludeLoToggle").checked = cfg.includeLoHeadTail !== false;
  $("kqxsHeaderInput").value = cfg.headerText || "";
  $("kqxsFooterInput").value = cfg.footerText || "";

  const regionSet = new Set(cfg.regions || ["mb"]);
  document.querySelectorAll(".kqxs-region-cb").forEach((cb) => {
    cb.checked = regionSet.has(cb.value);
  });

  STATE.kqxsDraftSelected = new Map();
  for (const r of cfg.recipients || []) {
    STATE.kqxsDraftSelected.set(r.key, r);
  }

  $("kqxsRecipSearch").value = "";
  $("kqxsRecipFilter").value = "all";
  renderKqxsRecipientList();
  renderKqxsLogs();
  openModal("kqxsModal");
}

function getFilteredKqxsCandidates() {
  const q = ($("kqxsRecipSearch").value || "").trim().toLowerCase();
  const filter = $("kqxsRecipFilter").value || "all";
  return getAllCandidateRecipients().filter((item) => {
    if (filter === "zalo" && item.platform !== "zalo") return false;
    if (filter === "telegram" && item.platform !== "telegram") return false;
    if (filter === "selected" && !STATE.kqxsDraftSelected.has(item.key)) return false;
    if (q && !`${item.name} ${item.threadId}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderKqxsRecipientList() {
  $("kqxsSelectedCount").textContent = String(STATE.kqxsDraftSelected.size);
  const box = $("kqxsRecipientList");
  const list = getFilteredKqxsCandidates();
  if (list.length === 0) {
    box.innerHTML = `<div style="padding:20px;text-align:center;color:var(--text-muted);font-size:12.5px;">Chưa có hội thoại nào. Hãy đăng nhập Zalo Web hoặc Telegram Web để chọn người nhận/nhóm.</div>`;
    return;
  }
  box.innerHTML = list
    .map((item) => {
      const checked = STATE.kqxsDraftSelected.has(item.key);
      return `
        <label style="display:flex;align-items:center;gap:9px;padding:7px 8px;border-radius:8px;cursor:pointer;border-bottom:1px solid rgba(128,145,170,0.08);">
          <input type="checkbox" ${checked ? "checked" : ""} onchange="toggleKqxsRecipient('${escHtml(item.key)}', this.checked)" />
          <span class="platform-tag ${item.platform}" style="font-size:10px;">${item.platform === "zalo" ? "Zalo" : "TG"}</span>
          <div style="flex:1;min-width:0;">
            <div style="font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(item.name)}</div>
            <div style="font-size:11px;color:var(--text-muted);">${item.threadType === "group" ? "Nhóm" : item.threadType === "channel" ? "Kênh" : "Cá nhân"} • ${escHtml(item.threadId)}</div>
          </div>
        </label>
      `;
    })
    .join("");
}

window.toggleKqxsRecipient = function (key, checked) {
  if (checked) {
    const found = getAllCandidateRecipients().find((x) => x.key === key);
    if (found) STATE.kqxsDraftSelected.set(key, found);
  } else {
    STATE.kqxsDraftSelected.delete(key);
  }
  $("kqxsSelectedCount").textContent = String(STATE.kqxsDraftSelected.size);
};

function selectFilteredKqxsRecipients(val) {
  for (const item of getFilteredKqxsCandidates()) {
    if (val) STATE.kqxsDraftSelected.set(item.key, item);
    else STATE.kqxsDraftSelected.delete(item.key);
  }
  renderKqxsRecipientList();
}

function renderKqxsLogs() {
  const box = $("kqxsLogsList");
  const logs = STATE.kqxs?.logs || [];
  if (logs.length === 0) {
    box.innerHTML = `<div style="color:var(--text-muted);padding:10px 4px;">Chưa có lịch sử gửi KQXS nào.</div>`;
    return;
  }
  box.innerHTML = logs
    .map(
      (l) => `
      <div style="padding:7px 0;border-bottom:1px solid var(--border-color);">
        <div style="display:flex;justify-content:space-between;gap:8px;">
          <strong>${escHtml(l.regionLabel || l.region)} (${escHtml(l.resultDate)})</strong>
          <span style="color:var(--text-muted);font-size:11.5px;">${escHtml(l.timeLabel || "")}</span>
        </div>
        <div style="font-size:12px;color:var(--text-secondary);margin-top:2px;">
          ${l.manual ? "Gửi thủ công" : "Tự động"} • ✅ ${l.okCount} thành công ${l.failCount ? `• ❌ ${l.failCount} lỗi` : ""}
        </div>
        ${l.errors?.length ? `<div style="font-size:11px;color:var(--danger);margin-top:2px;">${escHtml(l.errors.join(" | "))}</div>` : ""}
      </div>
    `
    )
    .join("");
}

function collectKqxsPayload() {
  const regions = Array.from(document.querySelectorAll(".kqxs-region-cb:checked")).map((cb) => cb.value);
  return {
    enabled: $("kqxsEnabledToggle").checked,
    regions: regions.length ? regions : ["mb"],
    includeLoHeadTail: $("kqxsIncludeLoToggle").checked,
    headerText: $("kqxsHeaderInput").value.trim(),
    footerText: $("kqxsFooterInput").value.trim(),
    recipients: Array.from(STATE.kqxsDraftSelected.values())
  };
}

async function saveKqxsConfig() {
  try {
    const payload = collectKqxsPayload();
    const res = await api("/api/kqxs/config", { method: "POST", body: payload });
    STATE.kqxs = res.config;
    updateKqxsBadgeUI();
    showToast(
      payload.enabled
        ? `Đã bật tự động gửi KQXS hàng ngày cho ${payload.recipients.length} người nhận!`
        : "Đã lưu cài đặt KQXS.",
      "success"
    );
  } catch (e) {
    showToast("Lỗi lưu cài đặt KQXS: " + e.message, "error");
  }
}

async function previewKqxs() {
  const region = $("kqxsPreviewRegion").value || "mb";
  const box = $("kqxsPreviewBox");
  box.textContent = "Đang tải kết quả xổ số mới nhất từ Minh Ngọc...";
  try {
    // Save formatting options quietly before preview so preview reflects header/footer/Lo toggle
    await api("/api/kqxs/config", { method: "POST", body: collectKqxsPayload() }).catch(() => {});
    const res = await api(`/api/kqxs/preview?region=${encodeURIComponent(region)}&fallback=1`);
    box.textContent = res.messageText || "Chưa có dữ liệu.";
  } catch (e) {
    box.textContent = "Lỗi tải KQXS: " + e.message;
  }
}

async function sendKqxsNow() {
  const payload = collectKqxsPayload();
  if (payload.recipients.length === 0) {
    return showToast("Hãy tick chọn ít nhất 1 người nhận/nhóm ở cột bên phải trước!", "error");
  }
  const region = $("kqxsPreviewRegion").value || payload.regions[0] || "mb";
  const btn = $("btnKqxsSendNow");
  btn.disabled = true;
  btn.textContent = "Đang gửi...";
  try {
    await api("/api/kqxs/config", { method: "POST", body: payload });
    const res = await api("/api/kqxs/send-now", {
      method: "POST",
      body: { region, allowFallbackLatest: true }
    });
    STATE.kqxs = res.config || STATE.kqxs;
    updateKqxsBadgeUI();
    renderKqxsLogs();
    showToast(
      `Đã gửi KQXS ${res.result?.regionLabel || ""} (${res.result?.date || ""}): ${res.okCount} thành công${res.failCount ? `, ${res.failCount} lỗi` : ""}`,
      res.failCount ? "info" : "success"
    );
  } catch (e) {
    showToast("Gửi KQXS thất bại: " + e.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "🚀 Gửi ngay bây giờ";
  }
}

/* ==================== CONVERSATION LABELS (ALL-IN-ONE TAGS) ==================== */
function renderLabelFilterBar() {
  const bar = $("labelFilterBar");
  if (!bar) return;
  const allChip = `<button class="label-chip ${!STATE.activeLabelFilter ? "active" : ""}" onclick="setLabelFilter('')">🏷️ Tất cả thẻ</button>`;
  const labelChips = STATE.labels
    .map(
      (l) => `
      <button class="label-chip ${STATE.activeLabelFilter === l.id ? "active" : ""}" onclick="setLabelFilter('${escHtml(l.id)}')">
        <span class="label-dot" style="background:${escHtml(l.color)};"></span>
        <span>${escHtml(l.name)}</span>
      </button>
    `
    )
    .join("");
  const addChip = `<button class="label-chip" onclick="openLabelsModal(false)" title="Quản lý thẻ phân loại">+ Thẻ</button>`;
  bar.innerHTML = allChip + labelChips + addChip;
}

window.setLabelFilter = function (labelId) {
  STATE.activeLabelFilter = STATE.activeLabelFilter === labelId ? "" : labelId;
  renderLabelFilterBar();
  renderConversationList();
};

window.openLabelsModal = function (forActiveChat = false) {
  const assignSec = $("assignLabelsSection");
  const showAssign = Boolean(forActiveChat && STATE.activeChat);
  assignSec.classList.toggle("hidden", !showAssign);
  $("labelsModalTitle").textContent = showAssign
    ? `Phân loại: ${STATE.activeChat.name}`
    : "Quản lý thẻ phân loại (Zalo & Telegram)";
  renderLabelsModalContent(showAssign);
  openModal("labelsModal");
};

function renderLabelsModalContent(showAssign) {
  if (showAssign && STATE.activeChat) {
    const key = STATE.activeChat.key;
    const assigned = new Set(STATE.conversationLabels[key] || []);
    $("assignLabelsList").innerHTML = STATE.labels
      .map(
        (l) => `
        <label style="display:flex;align-items:center;gap:10px;padding:7px 9px;border-radius:10px;background:var(--bg-app);cursor:pointer;">
          <input type="checkbox" ${assigned.has(l.id) ? "checked" : ""} onchange="toggleConvLabel('${escHtml(key)}', '${escHtml(l.id)}', this.checked)" />
          <span class="label-dot" style="background:${escHtml(l.color)};width:11px;height:11px;"></span>
          <span style="font-weight:600;">${escHtml(l.name)}</span>
        </label>
      `
      )
      .join("");
  }

  $("manageLabelsList").innerHTML = STATE.labels
    .map(
      (l, idx) => `
      <div style="display:flex;align-items:center;gap:8px;padding:7px 0;border-bottom:1px solid var(--border-color);">
        <span class="label-dot" style="background:${escHtml(l.color)};width:12px;height:12px;"></span>
        <span style="flex:1;font-weight:600;font-size:13.5px;">${escHtml(l.name)}</span>
        <button class="btn btn-danger btn-sm" onclick="deleteLabel(${idx})">Xóa</button>
      </div>
    `
    )
    .join("");
}

window.toggleConvLabel = async function (chatKey, labelId, checked) {
  const current = new Set(STATE.conversationLabels[chatKey] || []);
  if (checked) current.add(labelId);
  else current.delete(labelId);
  const res = await api("/api/conversation-labels", {
    method: "POST",
    body: { chatKey, labelIds: Array.from(current) }
  });
  STATE.conversationLabels = res.conversationLabels || {};
  renderConversationList();
  renderInfoDrawer();
};

async function addNewLabel() {
  const name = $("newLabelName").value.trim();
  const color = $("newLabelColor").value || "#0068ff";
  if (!name) return showToast("Nhập tên thẻ phân loại", "error");
  const next = [...STATE.labels, { id: `lbl_${Date.now()}`, name, color }];
  const res = await api("/api/labels", { method: "POST", body: { labels: next } });
  STATE.labels = res.labels || next;
  $("newLabelName").value = "";
  renderLabelFilterBar();
  renderLabelsModalContent(!$("assignLabelsSection").classList.contains("hidden"));
  showToast(`Đã thêm thẻ "${name}"`, "success");
}

window.deleteLabel = async function (idx) {
  const removed = STATE.labels[idx];
  const next = STATE.labels.filter((_, i) => i !== idx);
  const res = await api("/api/labels", { method: "POST", body: { labels: next } });
  STATE.labels = res.labels || next;
  STATE.conversationLabels = res.conversationLabels || STATE.conversationLabels;
  if (removed && STATE.activeLabelFilter === removed.id) STATE.activeLabelFilter = "";
  renderLabelFilterBar();
  renderConversationList();
  renderLabelsModalContent(!$("assignLabelsSection").classList.contains("hidden"));
};

/* ==================== OPTIONAL MULTI-DEVICE SYNC MODAL ==================== */
function showWebAuthGate(mode = "register") {
  setWebAuthMode(mode);
  $("webAuthGate").classList.remove("hidden");
  $("webAuthError").classList.add("hidden");
}

function setWebAuthMode(mode) {
  STATE.webAuthMode = mode;
  $("webAuthTabs").querySelectorAll(".sub-tab").forEach((b) => {
    const isAct = b.getAttribute("data-wmode") === mode;
    b.classList.toggle("active", isAct);
    b.style.background = isAct ? "var(--zalo-blue)" : "";
    b.style.color = isAct ? "#fff" : "";
  });
  $("webAuthNameWrap").classList.toggle("hidden", mode !== "register");
  $("webAuthInviteWrap").classList.toggle("hidden", !(mode === "register" && STATE.requiresInviteCode));
  $("webAuthSubmitBtn").textContent = mode === "register" ? "Lưu tài khoản đồng bộ" : "Đăng nhập tài khoản cũ";
  $("webAuthError").classList.add("hidden");
}

function updateWebUserUI() {
  if (!STATE.webUser) return;
  if (STATE.webUser.isGuest) {
    $("webUserDisplayName").textContent = "Không gian riêng trên thiết bị này";
    $("webUserHandle").textContent = "Tự động cô lập • Không cần đăng ký";
    $("btnWebLogout").classList.add("hidden");
    $("btnOpenSyncModal").textContent = "Đồng bộ sang máy khác / Đăng nhập";
  } else {
    $("webUserDisplayName").textContent = STATE.webUser.displayName || STATE.webUser.username;
    $("webUserHandle").textContent = `@${STATE.webUser.username} • Đã bật đồng bộ tài khoản`;
    $("btnWebLogout").classList.remove("hidden");
    $("btnOpenSyncModal").textContent = "Chuyển tài khoản khác";
  }
}

async function enterWorkspaceAfterAuth(user) {
  STATE.webUser = user;
  STATE.conversations = [];
  STATE.messagesByKey.clear();
  STATE.activeChat = null;
  STATE.activeLabelFilter = "";
  STATE.splitActive = { zalo: null, telegram: null };
  $("chatEmptyState").classList.remove("hidden");
  $("activeChatWrapper").classList.add("hidden");
  $("webAuthGate").classList.add("hidden");
  updateWebUserUI();
  connectWebSocket();

  const st = await api("/api/status");
  STATE.zalo = st.zalo;
  STATE.telegram = st.telegram;
  STATE.settings = { ...STATE.settings, ...(st.settings || {}) };
  STATE.quickMessages = st.quickMessages || [];
  STATE.labels = st.labels || [];
  STATE.conversationLabels = st.conversationLabels || {};
  STATE.kqxs = st.kqxs || STATE.kqxs;
  applySettingsUI();
  updateConnectionUI();
  renderLabelFilterBar();
  updateKqxsBadgeUI();
  await loadConversations();
  await loadContacts();
}

function bindWebAuthEvents() {
  $("closeWebAuthBtn").addEventListener("click", () => $("webAuthGate").classList.add("hidden"));
  $("btnOpenSyncModal").addEventListener("click", () => showWebAuthGate(STATE.webUser?.isGuest ? "register" : "login"));
  $("btnOpenPairModal").addEventListener("click", () => {
    $("pairCodeResult").classList.add("hidden");
    $("pairJoinInput").value = "";
    openModal("pairModal");
  });
  $("btnCreatePairCode").addEventListener("click", async () => {
    try {
      const res = await api("/api/auth/pair-create", { method: "POST" });
      $("pairQrBox").innerHTML = `<img src="${res.qrBase64}" alt="Pair QR" />`;
      $("pairCodeText").textContent = res.code;
      $("pairCodeResult").classList.remove("hidden");
    } catch (e) {
      showToast(e.message, "error");
    }
  });
  $("btnJoinPairCode").addEventListener("click", async () => {
    const code = $("pairJoinInput").value.trim();
    if (!code) return showToast("Nhập mã 6 số để liên kết", "error");
    try {
      const res = await api("/api/auth/pair-join", { method: "POST", body: { code } });
      closeModal("pairModal");
      await enterWorkspaceAfterAuth(res.user);
      showToast("Đã liên kết thiết bị thành công! Đang dùng chung phiên không bị đá.", "success");
    } catch (e) {
      showToast(e.message, "error");
    }
  });

  $("webAuthTabs").querySelectorAll(".sub-tab").forEach((btn) => {
    btn.addEventListener("click", () => setWebAuthMode(btn.getAttribute("data-wmode")));
  });

  $("webAuthForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errBox = $("webAuthError");
    errBox.classList.add("hidden");
    const username = $("webAuthUsername").value.trim();
    const password = $("webAuthPassword").value;
    const displayName = $("webAuthDisplayName").value.trim();
    const inviteCode = $("webAuthInvite").value.trim();

    try {
      const endpoint = STATE.webAuthMode === "register" ? "/api/auth/register" : "/api/auth/login";
      const res = await api(endpoint, {
        method: "POST",
        body: { username, password, displayName, inviteCode }
      });
      $("webAuthPassword").value = "";
      await enterWorkspaceAfterAuth(res.user);
      showToast(
        STATE.webAuthMode === "register"
          ? `Đã lưu tài khoản đồng bộ @${res.user.username}!`
          : `Đã chuyển sang tài khoản ${res.user.displayName}!`,
        "success"
      );
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
    }
  });

  $("btnWebLogout").addEventListener("click", async () => {
    const res = await api("/api/auth/logout", { method: "POST" });
    await enterWorkspaceAfterAuth(res.user);
    showToast("Đã chuyển về không gian mới sạch sẽ");
  });
}

/* ==================== PWA INSTALL SUPPORT (ANDROID CHROME & IOS) ==================== */
let deferredInstallPrompt = null;

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  const btn = $("btnInstallPwa");
  if (btn) btn.textContent = "📲 Cài đặt App ngay (1 chạm)";
});

window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  const btn = $("btnInstallPwa");
  if (btn) {
    btn.textContent = "✅ Đã cài đặt thành App";
    btn.disabled = true;
  }
  showToast("Đã cài đặt ZaloTele thành ứng dụng trên thiết bị!", "success");
});

function bindPwaInstallButton() {
  const btn = $("btnInstallPwa");
  if (!btn) return;
  const isStandalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  if (isStandalone) {
    btn.textContent = "✅ Đang chạy ở chế độ App toàn màn hình";
    btn.disabled = true;
    return;
  }
  btn.addEventListener("click", async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice.catch(() => null);
      if (choice?.outcome === "accepted") deferredInstallPrompt = null;
      return;
    }
    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
    if (isIos) {
      showToast("iPhone/iPad: Bấm nút Chia sẻ (⬆) trên Safari → chọn 'Thêm vào MH chính'", "info");
    } else {
      showToast("Chrome: Bấm dấu 3 chấm (⋮) góc trên phải → chọn 'Cài đặt ứng dụng' hoặc 'Thêm vào màn hình chính'", "info");
    }
  });
}

/* ==================== BOOTSTRAP ==================== */
(async function init() {
  initEmojiGrid();
  bindEvents();
  bindWebAuthEvents();
  bindPwaInstallButton();
  try {
    // Support 1-click QR pairing URL (?pair=123456)
    const params = new URLSearchParams(location.search);
    const pairCode = params.get("pair");
    if (pairCode) {
      try {
        const joined = await api("/api/auth/pair-join", { method: "POST", body: { code: pairCode } });
        history.replaceState({}, "", "/");
        await enterWorkspaceAfterAuth(joined.user);
        showToast("Đã liên kết thiết bị thành công — dùng chung phiên không bị đá!", "success");
        return;
      } catch (pe) {
        showToast(pe.message, "error");
      }
    }

    const me = await api("/api/auth/me");
    STATE.requiresInviteCode = Boolean(me.requiresInviteCode);
    await enterWorkspaceAfterAuth(me.user);
  } catch (e) {
    showToast("Không thể kết nối server backend", "error");
  }
})();
