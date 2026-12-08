/**
 * Vietnamese Lottery Results (KQXS) Fetcher & Formatter
 * Supports:
 * - XSMB (Miền Bắc - 27 prizes + optional Đầu/Đuôi Lô 0-9 table)
 * - XSMN (Miền Nam - all provinces drawing today)
 * - XSMT (Miền Trung - all provinces drawing today)
 * Always evaluates dates & drawing windows in Vietnam timezone (UTC+7).
 */

const https = require("https");

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";

// In-memory cache shared across all workspaces so we don't spam source servers
const resultCache = new Map(); // key: `${region}:${dateSlash}` -> { data, fetchedAt }

function getVietnamNow() {
  const now = new Date();
  // Shift to UTC+7 cleanly independent of server OS timezone (e.g. Render runs UTC)
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const vn = new Date(utcMs + 7 * 3600000);
  const dd = String(vn.getDate()).padStart(2, "0");
  const mm = String(vn.getMonth() + 1).padStart(2, "0");
  const yyyy = vn.getFullYear();
  return {
    date: vn,
    hour: vn.getHours(),
    minute: vn.getMinutes(),
    dateSlash: `${dd}/${mm}/${yyyy}`,
    dateDash: `${dd}-${mm}-${yyyy}`,
    timeStr: `${String(vn.getHours()).padStart(2, "0")}:${String(vn.getMinutes()).padStart(2, "0")}`
  };
}

function getPreviousDateStr(daysAgo = 1) {
  const vn = getVietnamNow();
  const prev = new Date(vn.date.getTime() - daysAgo * 24 * 3600000);
  const dd = String(prev.getDate()).padStart(2, "0");
  const mm = String(prev.getMonth() + 1).padStart(2, "0");
  const yyyy = prev.getFullYear();
  return {
    dateSlash: `${dd}/${mm}/${yyyy}`,
    dateDash: `${dd}-${mm}-${yyyy}`
  };
}

function normalizeDateInput(dateStr) {
  const vn = getVietnamNow();
  if (!dateStr) return { dateSlash: vn.dateSlash, dateDash: vn.dateDash, isToday: true };
  const s = String(dateStr).trim();
  let dd, mm, yyyy;
  if (s.includes("/")) {
    const p = s.split("/");
    if (p.length === 3) [dd, mm, yyyy] = p;
  } else if (s.includes("-")) {
    const p = s.split("-");
    if (p.length === 3) {
      if (p[0].length === 4) [yyyy, mm, dd] = p;
      else [dd, mm, yyyy] = p;
    }
  }
  if (!dd || !mm || !yyyy) return { dateSlash: vn.dateSlash, dateDash: vn.dateDash, isToday: true };
  const dSlash = `${String(Number(dd)).padStart(2, "0")}/${String(Number(mm)).padStart(2, "0")}/${Number(yyyy)}`;
  const dDash = dSlash.replace(/\//g, "-");
  return { dateSlash: dSlash, dateDash: dDash, isToday: dSlash === vn.dateSlash };
}

function httpGetText(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { "User-Agent": UA, Accept: "*/*" }, timeout: timeoutMs },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const nextUrl = res.headers.location.startsWith("http")
            ? res.headers.location
            : new URL(res.headers.location, url).toString();
          res.resume();
          return httpGetText(nextUrl, timeoutMs).then(resolve, reject);
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, finalUrl: url, body }));
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Timeout fetching KQXS"));
    });
  });
}

function stripTags(html) {
  return String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractNumbers(html) {
  const txt = stripTags(html);
  return txt.match(/\b\d{2,6}\b/g) || [];
}

function extractMinhNgocLiveTable(jsContent) {
  const regex = /\$\("#box_kqxs_minhngoc"\)\.append\('([\s\S]*?)'\);/g;
  let m;
  while ((m = regex.exec(jsContent)) !== null) {
    const chunk = m[1].replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\//g, "/");
    if (chunk.includes("giaidb") || chunk.includes("bkqtinh") || chunk.includes("box_kqxs")) {
      return chunk;
    }
  }
  return "";
}

function extractDateFromHtml(html) {
  let m = html.match(/class=['"](?:t?ngay)['"][^>]*>[\s\S]*?(\d{1,2})[-/](\d{1,2})[-/](\d{4})/i);
  if (!m) m = html.match(/(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (!m) return "";
  return `${String(Number(m[1])).padStart(2, "0")}/${String(Number(m[2])).padStart(2, "0")}/${Number(m[3])}`;
}

function parseXsmbTable(html) {
  const classes = ["giaidb", "giai1", "giai2", "giai3", "giai4", "giai5", "giai6", "giai7"];
  const byTier = {};
  const allPrizes = [];

  for (const cls of classes) {
    const tdRegex = new RegExp(`<td[^>]*class=["'][^"']*\\b${cls}\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/td>`, "gi");
    const nums = [];
    let match;
    while ((match = tdRegex.exec(html)) !== null) {
      nums.push(...extractNumbers(match[1]));
    }
    byTier[cls] = nums;
    allPrizes.push(...nums);
  }

  const db = byTier.giaidb?.[0] || "";
  const isComplete = allPrizes.length >= 27 && Boolean(db);
  return {
    db,
    tiers: {
      db: byTier.giaidb?.slice(0, 1) || [],
      g1: byTier.giai1?.slice(0, 1) || [],
      g2: byTier.giai2?.slice(0, 2) || [],
      g3: byTier.giai3?.slice(0, 6) || [],
      g4: byTier.giai4?.slice(0, 4) || [],
      g5: byTier.giai5?.slice(0, 6) || [],
      g6: byTier.giai6?.slice(0, 3) || [],
      g7: byTier.giai7?.slice(0, 4) || []
    },
    prizes: allPrizes.slice(0, 27),
    isComplete
  };
}

function parseMultiProvinceTable(html) {
  // Used for Miền Nam & Miền Trung (multiple rightcl province tables inside one box)
  const provinces = [];
  const tableRegex = /<table[^>]*class=["'][^"']*rightcl[^"']*["'][^>]*>([\s\S]*?)<\/table>/gi;
  let tm;
  while ((tm = tableRegex.exec(html)) !== null) {
    const tbl = tm[1];
    const nameMatch = tbl.match(/class=["'][^"']*tinh[^"']*["'][^>]*>([\s\S]*?)<\/td>/i);
    const name = stripTags(nameMatch ? nameMatch[1] : "") || `Đài ${provinces.length + 1}`;
    const tiers = {};
    let totalCount = 0;
    for (const cls of ["giai8", "giai7", "giai6", "giai5", "giai4", "giai3", "giai2", "giai1", "giaidb"]) {
      const r = new RegExp(`<td[^>]*class=["'][^"']*\\b${cls}\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/td>`, "i");
      const m = tbl.match(r);
      const nums = m ? extractNumbers(m[1]) : [];
      tiers[cls] = nums;
      totalCount += nums.length;
    }
    if (totalCount > 0) {
      provinces.push({
        name,
        db: tiers.giaidb?.[0] || "",
        g8: tiers.giai8?.[0] || "",
        tiers,
        isComplete: totalCount >= 18 && Boolean(tiers.giaidb?.[0])
      });
    }
  }
  const isComplete = provinces.length > 0 && provinces.every((p) => p.isComplete);
  return { provinces, isComplete };
}

async function fetchRegionKqxs(region = "mb", dateStr = null, { allowFallbackLatest = false } = {}) {
  const cleanRegion = ["mb", "mt", "mn"].includes(String(region).toLowerCase())
    ? String(region).toLowerCase()
    : "mb";
  const slugMap = { mb: "mien-bac", mt: "mien-trung", mn: "mien-nam" };
  const labelMap = { mb: "MIỀN BẮC", mt: "MIỀN TRUNG", mn: "MIỀN NAM" };
  const slug = slugMap[cleanRegion];

  const { dateSlash, dateDash, isToday } = normalizeDateInput(dateStr);
  const cacheKey = `${cleanRegion}:${dateSlash}`;
  const cached = resultCache.get(cacheKey);
  if (cached && cached.data?.isComplete) {
    return cached.data;
  }
  // Cache incomplete checks for 20s to avoid burst requests
  if (cached && Date.now() - cached.fetchedAt < 20000 && !allowFallbackLatest) {
    return cached.data;
  }

  let foundDate = "";
  let parsed = null;

  // 1. Live JS feed (best for today / latest drawing)
  if (isToday || allowFallbackLatest) {
    try {
      const liveUrl = `https://www.minhngoc.net.vn/getkqxs/${slug}.js?t=${Date.now()}`;
      const resp = await httpGetText(liveUrl, 9000);
      const tableChunk = extractMinhNgocLiveTable(resp.body);
      if (tableChunk) {
        foundDate = extractDateFromHtml(tableChunk);
        if (foundDate && (foundDate === dateSlash || allowFallbackLatest)) {
          parsed = cleanRegion === "mb" ? parseXsmbTable(tableChunk) : parseMultiProvinceTable(tableChunk);
          if (parsed.isComplete) {
            const out = {
              success: true,
              region: cleanRegion,
              regionLabel: labelMap[cleanRegion],
              date: foundDate,
              requestedDate: dateSlash,
              isTodayResult: foundDate === getVietnamNow().dateSlash,
              isComplete: true,
              ...parsed
            };
            resultCache.set(`${cleanRegion}:${foundDate}`, { data: out, fetchedAt: Date.now() });
            return out;
          }
        }
      }
    } catch (_) {}
  }

  // 2. Archive HTML page for specific date
  try {
    const archiveUrl = `https://www.minhngoc.net.vn/ket-qua-xo-so/${slug}/${dateDash}.html?t=${Date.now()}`;
    const resp = await httpGetText(archiveUrl, 10000);
    if (resp.finalUrl.includes(dateDash)) {
      const boxMatch = resp.body.match(/<div[^>]*class="[^"]*box_kqxs[^"]*"[^>]*>[\s\S]*?(?=<div[^>]*class="[^"]*box_kqxs[^"]*"|$)/i);
      const chunk = boxMatch ? boxMatch[0] : resp.body;
      const dFound = extractDateFromHtml(chunk);
      if (!dFound || dFound === dateSlash) {
        const p2 = cleanRegion === "mb" ? parseXsmbTable(chunk) : parseMultiProvinceTable(chunk);
        if (p2.isComplete) {
          const out = {
            success: true,
            region: cleanRegion,
            regionLabel: labelMap[cleanRegion],
            date: dateSlash,
            requestedDate: dateSlash,
            isTodayResult: dateSlash === getVietnamNow().dateSlash,
            isComplete: true,
            ...p2
          };
          resultCache.set(cacheKey, { data: out, fetchedAt: Date.now() });
          return out;
        }
      }
    }
  } catch (_) {}

  // If preview requested and today has no result yet, try yesterday automatically
  if (allowFallbackLatest && isToday) {
    const yest = getPreviousDateStr(1);
    return fetchRegionKqxs(cleanRegion, yest.dateSlash, { allowFallbackLatest: false });
  }

  const notReady = {
    success: false,
    region: cleanRegion,
    regionLabel: labelMap[cleanRegion],
    date: dateSlash,
    requestedDate: dateSlash,
    isComplete: false,
    error: `Chưa có kết quả xổ số ${labelMap[cleanRegion]} đầy đủ ngày ${dateSlash}.`
  };
  resultCache.set(cacheKey, { data: notReady, fetchedAt: Date.now() });
  return notReady;
}

function buildHeadTailTable(prizes) {
  const buckets = Array.from({ length: 10 }, () => []);
  for (const p of prizes || []) {
    if (p.length < 2) continue;
    const last2 = p.slice(-2);
    const head = Number(last2[0]);
    const tail = last2[1];
    if (head >= 0 && head <= 9) buckets[head].push(tail);
  }
  const lines = ["📊 ĐẦU - ĐUÔI LÔ 2 SỐ:"];
  for (let i = 0; i <= 9; i++) {
    const sorted = buckets[i].sort((a, b) => Number(a) - Number(b));
    lines.push(`${i} | ${sorted.length ? sorted.join(", ") : "-"}`);
  }
  return lines.join("\n");
}

function formatKqxsMessage(result, opts = {}) {
  if (!result || !result.success) return result?.error || "Chưa có kết quả xổ số.";
  const lines = [];
  if (opts.headerText && String(opts.headerText).trim()) {
    lines.push(String(opts.headerText).trim());
    lines.push("");
  }

  lines.push(`🎰 KẾT QUẢ XỔ SỐ ${result.regionLabel} — ${result.date}`);
  lines.push("━━━━━━━━━━━━━━━━━━━━");

  if (result.region === "mb") {
    const t = result.tiers || {};
    const db = result.db || t.db?.[0] || "";
    const de2 = db.length >= 2 ? db.slice(-2) : "";
    lines.push(`🏆 ĐB: ${db}${de2 ? ` (Đề: ${de2})` : ""}`);
    lines.push(`G1: ${(t.g1 || []).join(" - ")}`);
    lines.push(`G2: ${(t.g2 || []).join(" - ")}`);
    lines.push(`G3: ${(t.g3 || []).slice(0, 3).join(" - ")}`);
    if ((t.g3 || []).length > 3) lines.push(`    ${(t.g3 || []).slice(3).join(" - ")}`);
    lines.push(`G4: ${(t.g4 || []).join(" - ")}`);
    lines.push(`G5: ${(t.g5 || []).slice(0, 3).join(" - ")}`);
    if ((t.g5 || []).length > 3) lines.push(`    ${(t.g5 || []).slice(3).join(" - ")}`);
    lines.push(`G6: ${(t.g6 || []).join(" - ")}`);
    lines.push(`G7: ${(t.g7 || []).join(" - ")}`);

    if (opts.includeLoHeadTail !== false && result.prizes?.length) {
      lines.push("━━━━━━━━━━━━━━━━━━━━");
      lines.push(buildHeadTailTable(result.prizes));
    }
  } else {
    for (const prov of result.provinces || []) {
      const db2 = prov.db && prov.db.length >= 2 ? prov.db.slice(-2) : "";
      lines.push(`📍 ${prov.name.toUpperCase()}`);
      lines.push(`   🏆 ĐB: ${prov.db}${db2 ? ` (${db2})` : ""} | G8: ${prov.g8}`);
      lines.push(`   G1: ${(prov.tiers.giai1 || []).join(" - ")} | G2: ${(prov.tiers.giai2 || []).join(" - ")}`);
      lines.push(`   G3: ${(prov.tiers.giai3 || []).join(" - ")}`);
      lines.push(`   G4: ${(prov.tiers.giai4 || []).join(" - ")}`);
      lines.push(`   G5: ${(prov.tiers.giai5 || []).join(" - ")} | G6: ${(prov.tiers.giai6 || []).join(" - ")}`);
      lines.push(`   G7: ${(prov.tiers.giai7 || []).join(" - ")}`);
    }
  }

  if (opts.footerText && String(opts.footerText).trim()) {
    lines.push("━━━━━━━━━━━━━━━━━━━━");
    lines.push(String(opts.footerText).trim());
  }

  return lines.join("\n");
}

function isWithinDrawingWindow(region, vnNow) {
  const mins = vnNow.hour * 60 + vnNow.minute;
  if (region === "mn") return mins >= 16 * 60 + 30 && mins <= 20 * 60; // 16:30 - 20:00
  if (region === "mt") return mins >= 17 * 60 + 30 && mins <= 20 * 60 + 30; // 17:30 - 20:30
  return mins >= 18 * 60 + 25 && mins <= 22 * 60; // MB: 18:25 - 22:00
}

module.exports = {
  getVietnamNow,
  fetchRegionKqxs,
  formatKqxsMessage,
  isWithinDrawingWindow
};
