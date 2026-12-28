/* ============================================================
 * Cloudflare Worker - 直播源聚合（模板文件）
 * ------------------------------------------------------------
 * 使用方式：
 *   1. 复制本文件为 worker.js（或直接部署），仅修改【用户配置区】。
 *   2. 分组沿用上游，不内置任何关键词分组规则；多源聚合时按组名相似度合并。
 *   3. 节目名称统一规范化；每个频道按首包耗时排序保留前 5 条线路。
 *   4. 推流节目组与上游「茂哥TV」组置顶。
 *   5. M3U 输出 tvg-logo / tvg-id 与 EPG 节目单。
 *
 * 环境变量（Dashboard → Settings → Variables）：
 *   SOURCE_URLS            JSON 字符串，覆盖直播源
 *   ENABLE_PROMO           "false" 关闭推流注入
 *   FALLBACK_LOGO_BASE     台标兜底域名
 *   EPG_URL                节目单地址（默认 live.fanmingming.cn/e.xml）
 *   PROBE_DEAD_LINKS       "false" 关闭测速筛选（默认开启）
 *   PROBE_STRICT           "true" 连未测线路也剔除（默认 false）
 *   PROBE_TIMEOUT_MS       单 URL 首包超时毫秒（默认 2500）
 *   PROBE_MAX_LAG_MS       首包耗时上限毫秒（默认 2000）
 *   PROBE_MAX_URLS         单轮最多测速条数（默认 40，免费 Worker 建议 ≤40）
 *   PROBE_CONCURRENCY      并发探测数（默认 10）
 *   PROBE_CACHE_TTL_SEC    测速结果缓存秒数（默认 86400）
 *   PROBE_CANDIDATES       每个上游每节目参与测速的候选线路数（默认 5）
 *   TOP_LINES              每个频道最终保留并输出的线路数（默认 5）
 * ============================================================ */

/* ===== 用户配置区 (按需修改) ========================================= */

const SOURCE_URLS = [
    { url: "https://gh-proxy.org/https://raw.githubusercontent.com/mhmdxahmd/mafly/refs/heads/main/MAfly1/mafly.m3u", format: "m3u" },
    // { url: "https://example.com/live1.m3u", format: "m3u" },
    // { url: "https://example.com/live2.txt", format: "txt" },
    // { url: "https://example.com/auto-detect" },
];

const PROMO_LIST = [
    // { title: "宣传片", url: "https://...mp4", pic: "https://...jpg", group: "我的推流", from: "线路A", remarks: "置顶引流" },
];

const SPAM_KEYWORDS = [
    // "广告", "加群", "公众号", "更新时间",
];

// 上游分组黑名单：命中的整组频道全部丢弃（组名精确匹配或包含即命中）
const GROUP_BLACKLIST = [
    "✈️TG频道@flymaf",
];

/* ===== 常量 (一般不用改) ============================================= */

const CACHE_TTL_MS = 10 * 60 * 1000;
const KV_TTL_SECONDS = 600;
const KV_CACHE_KEY_PREFIX = "all_channels_v5";
const KV_PROBE_KEY = "probe_cache_v1";
const DEFAULT_PAGE_SIZE = 20;
const MAX_RETURN_LIMIT = 500;
const FETCH_TIMEOUT_MS = 15 * 1000;

const PROMO_DEFAULT_GROUP = "茂哥TV";   // 推流默认分组
const PINNED_UPSTREAM_GROUP = "茂哥TV"; // 上游同名分组一并置顶
const EPG_URL = "https://live.fanmingming.cn/e.xml";
const LOGO_BASE = "https://github.com/mytv-android/myTVlogo/raw/refs/heads/main/img";
const GROUP_MERGE_THRESHOLD = 0.65;      // 组名相似度合并阈值
const DEFAULT_TOP_LINES = 5;             // 每个频道按测速排序保留的前 N 条线路
const MAX_CANDIDATES_PER_CHANNEL = 10;   // 每个频道最多收集的候选线路数

/* ===== 配置解析：环境变量 > 硬编码 ==================================== */

function envInt(env, key, def, min, max) {
    const n = parseInt(env && env[key], 10);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, n));
}

function resolveConfig(env) {
    env = env || {};

    let sources = SOURCE_URLS;
    if (env.SOURCE_URLS) {
        try {
            const parsed = JSON.parse(env.SOURCE_URLS);
            if (Array.isArray(parsed) && parsed.length > 0) sources = parsed;
        } catch (e) {
            console.error(`[resolveConfig] SOURCE_URLS 解析失败: ${e.message}`);
        }
    }

    const enablePromo = String(env.ENABLE_PROMO == null ? "" : env.ENABLE_PROMO).toLowerCase() !== "false";
    const logoBase = String(env.FALLBACK_LOGO_BASE || LOGO_BASE).replace(/\/+$/, "");
    const epgUrl = String(env.EPG_URL || EPG_URL);

    // 测速默认开启：PROBE_DEAD_LINKS=false / PROBE_ENABLED=false 可关闭
    const probeEnabled = String(env.PROBE_DEAD_LINKS == null ? (env.PROBE_ENABLED == null ? "true" : env.PROBE_ENABLED) : env.PROBE_DEAD_LINKS)
        .toLowerCase() !== "false";
    const probeStrict = String(env.PROBE_STRICT || "").toLowerCase() === "true";
    const probeTimeoutMs = envInt(env, "PROBE_TIMEOUT_MS", 2500, 300, 15000);

    const lagSec = parseFloat(env.PROBE_MAX_LAG_SEC || env.LAG_MAX_SEC || "");
    const probeMaxLagMs = Number.isFinite(lagSec) && lagSec > 0
        ? lagSec * 1000
        : envInt(env, "PROBE_MAX_LAG_MS", 2000, 100, 15000);

    const probeMaxUrls = envInt(env, "PROBE_MAX_URLS", 40, 1, 1000);
    const probeConcurrency = envInt(env, "PROBE_CONCURRENCY", 10, 1, 50);
    const probeCacheTtlSec = envInt(env, "PROBE_CACHE_TTL_SEC", 86400, 600, 604800);
    const topLines = envInt(env, "TOP_LINES", DEFAULT_TOP_LINES, 1, 10);
    const candidatesPerSource = envInt(env, "PROBE_CANDIDATES", topLines, 1, 10);

    return {
        sources, enablePromo, logoBase, epgUrl,
        probeEnabled, probeStrict, probeTimeoutMs, probeMaxLagMs,
        probeMaxUrls, probeConcurrency, probeCacheTtlSec, candidatesPerSource, topLines,
    };
}

/** 依据配置生成缓存键哈希（djb2），配置变化自动失效缓存 */
function hashString(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
    return h.toString(36);
}

function configHash(cfg) {
    return hashString(JSON.stringify({
        sources: cfg.sources.map(s => typeof s === "string" ? s : `${s.url}|${s.format || ""}`),
        logo: cfg.logoBase,
        epg: cfg.epgUrl,
        promo: cfg.enablePromo,
        probe: cfg.probeEnabled,
        strict: cfg.probeStrict,
        timeout: cfg.probeTimeoutMs,
        lag: cfg.probeMaxLagMs,
        max: cfg.probeMaxUrls,
        candidates: cfg.candidatesPerSource,
        topLines: cfg.topLines,
        promos: PROMO_LIST.map(p => `${p.group || ""}|${p.title}|${p.url}`),
        spam: SPAM_KEYWORDS,
        blockedGroups: GROUP_BLACKLIST,
    }));
}

/* ===== 工具函数 ====================================================== */

const _URL_RE = /^[a-z][a-z0-9+.\-]*:\/\//i;
const _HTTP_RE = /^https?:\/\//i;

function isPlayableUrl(str) {
    return typeof str === "string" && _URL_RE.test(str.trim());
}

function isHttpUrl(str) {
    return typeof str === "string" && _HTTP_RE.test(str);
}

function isValidHttpUrl(str) {
    if (!str || typeof str !== "string") return false;
    try {
        const u = new URL(str);
        return u.protocol === "http:" || u.protocol === "https:";
    } catch {
        return false;
    }
}

function normalizeSource(src) {
    const url = typeof src === "string" ? src : (src && src.url) || "";
    return { url, format: src && src.format, _skip: !isValidHttpUrl(url) };
}

function isSpam(text) {
    return !!text && SPAM_KEYWORDS.some(kw => text.includes(kw));
}

/** 命中上游分组黑名单（组名精确匹配或包含黑名单条目） */
function isBlockedGroup(group) {
    const g = cleanGroup(group);
    if (!g) return false;
    return GROUP_BLACKLIST.some(b => {
        const key = cleanGroup(b);
        return !!key && (g === key || g.includes(key));
    });
}

function extractAttr(line, key) {
    const re = new RegExp(key + '=(?:"([^"]+)"|\'([^\']+)\'|([^,\\s][^,]*?)(?=,\\s*\\w+=|$))');
    const m = line.match(re);
    return m ? (m[1] || m[2] || m[3] || "").trim() : "";
}

/** 取 #EXTINF 行最后一个引号之后的第一个逗号作为标题分隔符 */
function splitExtinf(line) {
    let inQuote = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '"') inQuote = !inQuote;
        else if (c === "," && !inQuote) {
            return { meta: line.slice(0, i), title: line.slice(i + 1).trim() };
        }
    }
    return null;
}

function sanitizeAttr(s) {
    return String(s == null ? "" : s).replace(/"/g, "'").replace(/[\r\n]+/g, " ").trim();
}

function sanitizeTxt(s) {
    return String(s == null ? "" : s).replace(/,/g, "，").replace(/[\r\n]+/g, " ").trim();
}

async function fetchWithTimeout(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, {
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
                "Accept": "*/*",
            },
            signal: controller.signal,
        });
    } finally {
        clearTimeout(timer);
    }
}

/* ===== 节目名称规范化 ================================================ */

// 清晰度/分辨率后缀：保留 4K / 8K（上游把它们当作独立频道）
const _RES_SUFFIX_RE = /[\(（]\s*\d{2,4}\s*[ip]?\s*[\)）]|\bHD\b|\bUHD\b|\bFHD\b|高清|超清|标清|蓝光|「\s*IPV[46]\s*」|\[\s*\d{3,4}\s*[*x×]\s*\d{3,4}\s*\]/gi;
const _WS_RE = /\s+/g;
const _TAIL_SEP_RE = /[\s\-_－]+$/;
const _HEAD_SEP_RE = /^[\s\-_－]+/;
const _NAME_DECOR_RE = /^[\p{Extended_Pictographic}\uFE0F\u200D\s\-–—·•●★☆]+|[\p{Extended_Pictographic}\uFE0F\u200D\s\-–—·•●★☆]+$/gu;
const _NAME_PREFIX_RE = /^(?:\[BD\]|【BD】|备用源\s*\d*\s*[:：]?|备用\s*\d*\s*[:：]?)\s*/i;
const _CCTV_NUM_RE = /^CCTV\s*[-_\s]?\s*(\d{1,2})/i;
const _CHC_RE = /^CHC\s*[-－_]?\s*(.*)$/i;

const _CCTV_MAIN_SUB = {
    1: "综合", 2: "财经", 3: "综艺", 4: "中文国际", 5: "体育",
    6: "电影", 7: "国防军事", 8: "电视剧", 9: "纪录", 10: "科教",
    11: "戏曲", 12: "社会与法", 13: "新闻", 14: "少儿", 15: "音乐",
    16: "奥林匹克", 17: "农业农村",
};
const _CCTV_PLUS_SUB = { 5: "体育赛事" };
const _CCTV_SUB_ALIAS = {
    "中文国际": "中文国际", "中文": "中文国际", "国际": "中文国际",
    "综合": "综合", "新闻": "新闻", "体育": "体育", "体育赛事": "体育赛事",
    "电影": "电影", "电影频道": "电影", "电视剧": "电视剧", "电视剧频道": "电视剧",
    "纪录": "纪录", "纪录频道": "纪录", "科教": "科教", "科学教育": "科教",
    "戏曲": "戏曲", "社会与法": "社会与法", "少儿": "少儿", "少儿频道": "少儿",
    "音乐": "音乐", "农业农村": "农业农村", "农业": "农业农村",
    "国防军事": "国防军事", "军事": "国防军事", "军事农业": "国防军事",
    "奥林匹克": "奥林匹克", "奥运": "奥林匹克", "奥林匹克频道": "奥林匹克",
    "欧洲": "中文国际欧洲", "美洲": "中文国际美洲",
};
const _CCTV_EN2CN = {
    "billiards": "央视台球", "culture of quality": "文化精品", "golf and tennis": "高尔夫网球",
    "health": "卫生健康", "nostalgia theater": "怀旧剧场", "storm football": "风云足球",
    "storm music": "风云音乐", "storm theater": "风云剧场", "the first theater": "第一剧场",
    "weapon and technology": "兵器科技", "womens fashion": "女性时尚", "world geography": "世界地理",
};
const _CCTV_PAY_ALIAS = {
    "台球": "央视台球", "央视台球": "央视台球", "卫生健康": "卫生健康", "健康": "卫生健康",
    "电视指南": "电视指南", "指南": "电视指南", "央视文化精品": "文化精品", "文化精品": "文化精品",
    "央视高网": "高尔夫网球", "高网": "高尔夫网球", "央视高尔夫": "高尔夫网球", "高尔夫": "高尔夫网球",
};
const _CGTN_ZH = {
    "法语": "法语", "法文": "法语", "french": "法语",
    "西班牙语": "西班牙语", "西班语": "西班牙语", "西语": "西班牙语", "spanish": "西班牙语",
    "阿拉伯语": "阿拉伯语", "阿语": "阿拉伯语", "arabic": "阿拉伯语",
    "俄语": "俄语", "russian": "俄语",
    "纪录": "纪录", "记录": "纪录", "外语纪录": "纪录", "documentary": "纪录", "纪录频道": "纪录",
    "新闻": "新闻", "news": "新闻", "英语": "新闻", "英文": "新闻", "english": "新闻",
    "财经": "财经", "全球财经": "财经", "global biz": "财经", "global business": "财经",
};
const _CHC_CANON = [["动作", "CHC-动作电影"], ["家庭", "CHC-家庭影院"], ["影迷", "CHC-影迷电影"]];

function stripClarity(name) {
    let n = (name || "").replace(_RES_SUFFIX_RE, "");
    n = n.replace(_WS_RE, " ").trim();
    n = n.replace(_TAIL_SEP_RE, "");
    return n.replace(_HEAD_SEP_RE, "").trim();
}

/** 去掉频道名前后的装饰字符、备用源前缀，并压缩空白 */
function cleanTitle(raw) {
    let n = String(raw == null ? "" : raw).replace(/\uFEFF/g, "").trim();
    n = n.replace(_NAME_DECOR_RE, "");
    for (let i = 0; i < 3; i++) {
        const t = n.replace(_NAME_PREFIX_RE, "").trim();
        if (t === n) break;
        n = t;
    }
    return n.replace(_WS_RE, " ").trim();
}

function _normEn(s) {
    s = (s || "").toLowerCase().replace(/&/g, " and ").replace(/'/g, "");
    return s.replace(_WS_RE, " ").trim();
}

function _cctvPayBody(n) {
    let body = n.replace(/^(CCTV|央视)\s*/i, "").trim();
    body = stripClarity(body).replace(_HEAD_SEP_RE, "").trim();
    if (body && !/[\u4e00-\u9fff]/.test(body)) {
        const cn = _CCTV_EN2CN[_normEn(body)];
        return cn ? `CCTV-${cn}` : n;
    }
    body = _CCTV_PAY_ALIAS[body] || body;
    const prefix = /^CCTV/i.test(n) ? "CCTV" : "央视";
    return body ? `${prefix}-${body}` : n;
}

function canonicalCctv(name) {
    const n = (name || "").trim();
    if (!n) return n;

    if (/CETV|中国教育|中央教育/i.test(n)) {
        const m = n.match(/CETV\s*[-_]?\s*(\d)/i);
        return `CETV-${m ? m[1] : "1"}`;
    }
    if (/^CGTN/i.test(n)) return canonicalCgtn(n);
    if (!/^(CCTV|央视)/i.test(n)) return n;

    const mK = n.match(/^CCTV\s*[-_]?\s*(\d)\s*[Kk]\b/i);
    if (mK) return `CCTV-${mK[1]}K`;

    const m = n.match(_CCTV_NUM_RE);
    if (m) {
        const num = parseInt(m[1], 10);
        const rawRest = n.substring(m[0].length);
        const mk = rawRest.match(/^[\s\-_]*(4K|8K)\b/i);
        if (mk) return `CCTV-${num} ${mk[1].toUpperCase()}`;

        let rest = stripClarity(rawRest).replace(_HEAD_SEP_RE, "").trim();

        if (rest.startsWith("+") || rest.startsWith("⁺")) {
            let sub = rest.replace(/^[+⁺]+/, "").trim();
            sub = _CCTV_SUB_ALIAS[sub] || sub;
            if (!sub) sub = _CCTV_PLUS_SUB[num] || "";
            return sub ? `CCTV-${num}+ ${sub}` : `CCTV-${num}+`;
        }
        if (rest.toUpperCase() === "4K" || rest.toUpperCase() === "8K") {
            return `CCTV-${num} ${rest.toUpperCase()}`;
        }
        if (!rest) {
            const sub = _CCTV_MAIN_SUB[num];
            return sub ? `CCTV-${num} ${sub}` : `CCTV-${num}`;
        }
        rest = _CCTV_SUB_ALIAS[rest] || rest;
        return rest ? `CCTV-${num} ${rest}` : `CCTV-${num}`;
    }
    return _cctvPayBody(n);
}

function canonicalCgtn(name) {
    const n = (name || "").trim();
    if (!/^CGTN/i.test(n)) return n;
    let rest = stripClarity(n.substring(4)).replace(_HEAD_SEP_RE, "").trim();
    if (!rest) return "CGTN";
    const zh = _CGTN_ZH[rest] || _CGTN_ZH[_normEn(rest)];
    if (!zh) return `CGTN-${rest}`;
    return zh === "新闻" ? "CGTN" : `CGTN-${zh}`;
}

function canonicalChc(name) {
    const n = (name || "").trim();
    const m = n.match(_CHC_RE);
    if (!m) return n;
    const body = stripClarity(m[1]).trim();
    for (const [kw, canon] of _CHC_CANON) {
        if (body.includes(kw)) return canon;
    }
    return !body ? "CHC" : n;
}

function canonicalName(raw) {
    let n = cleanTitle(raw);
    if (!n) return n;

    const c = canonicalCctv(n);
    if (c !== n || /^(CCTV|CGTN|CETV|央视)/i.test(n)) return c;

    const ch = canonicalChc(n);
    if (ch !== n || /^CHC/i.test(n)) return ch;

    return stripClarity(n) || n;
}

/* ===== 分组：沿用上游 + 组名相似度合并 =============================== */

const _GROUP_SUFFIX_RE = /(频道|頻道|电视台|電視台|电视|電視|台|直播|高清|超清|标清|uhd|hd|4k|8k)$/i;

function cleanGroup(raw) {
    let g = String(raw == null ? "" : raw).replace(/\uFEFF/g, "").replace(/\s+/g, " ").trim();
    return g;
}

/** 去掉“频道/台/高清”等通用后缀，得到用于比较的组名基干 */
function groupBase(name) {
    let s = cleanGroup(name).toLowerCase();
    s = s.replace(/[（(][^）)]*[）)]/g, "");
    s = s.replace(/[\s\-_·・,，、|/\\]+/g, "");
    for (let i = 0; i < 2; i++) {
        const t = s.replace(_GROUP_SUFFIX_RE, "");
        if (!t || t === s) break;
        s = t;
    }
    return s;
}

function bigramCounts(s) {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i++) {
        const g = s.slice(i, i + 2);
        m.set(g, (m.get(g) || 0) + 1);
    }
    return m;
}

/** Dice 系数：0~1，越大越相似 */
function diceCoefficient(a, b) {
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;
    const A = bigramCounts(a);
    const B = bigramCounts(b);
    let inter = 0;
    let total = 0;
    for (const [g, c] of A) {
        total += c;
        const d = B.get(g);
        if (d) inter += Math.min(c, d);
    }
    for (const c of B.values()) total += c;
    return total ? (2 * inter) / total : 0;
}

function groupSimilarity(a, b) {
    const ba = groupBase(a);
    const bb = groupBase(b);
    if (!ba || !bb) return ba === bb ? 1 : 0;
    if (ba === bb) return 1;
    return diceCoefficient(ba, bb);
}

function pinnedGroupSet(promos) {
    const set = new Set([PINNED_UPSTREAM_GROUP]);
    for (const p of promos) set.add(cleanGroup(p.group) || PROMO_DEFAULT_GROUP);
    return set;
}

/**
 * 生成「原始组名 -> 代表组名」映射：
 * 置顶组一律独立；其余按频道数量从多到少选代表名，相似度达阈值即合并。
 */
function buildGroupMergeMap(groupStats, pinned) {
    const names = [...groupStats.keys()];
    const mergeMap = new Map();
    for (const g of pinned) mergeMap.set(g, g);

    const ordered = names
        .filter(g => !pinned.has(g))
        .sort((a, b) => {
            const sa = groupStats.get(a);
            const sb = groupStats.get(b);
            return (sb.count - sa.count) || (sa.first - sb.first) || a.localeCompare(b);
        });

    for (const g of ordered) {
        if (mergeMap.has(g)) continue;
        mergeMap.set(g, g);
        for (const other of ordered) {
            if (mergeMap.has(other)) continue;
            if (groupSimilarity(g, other) >= GROUP_MERGE_THRESHOLD) mergeMap.set(other, g);
        }
    }
    return mergeMap;
}

/* ===== 解析器 ======================================================== */

function parseM3U(text) {
    const list = [];
    let current = null;
    for (const raw of text.split("\n")) {
        const line = raw.replace(/\r$/, "").trim();
        if (!line) continue;
        if (line.startsWith("#EXTINF")) {
            const parts = splitExtinf(line);
            if (!parts) continue;
            const title = parts.title || extractAttr(parts.meta, "tvg-name") || "未知频道";
            current = {
                group: extractAttr(parts.meta, "group-title"),
                logo: extractAttr(parts.meta, "tvg-logo"),
                title,
            };
        } else if (line.startsWith("#")) {
            continue;
        } else if (current) {
            const urls = line.split(",").map(s => s.trim()).filter(isPlayableUrl);
            if (urls.length > 0 && !isSpam(current.group) && !isSpam(current.title)) {
                list.push({ group: current.group, logo: current.logo, title: current.title, url: urls[0], urls });
            }
            current = null;
        }
    }
    return list;
}

/** 拆分 TXT 行中的 URL：支持 # 分隔多线路，$ 后缀为备注 */
function splitTxtUrls(raw) {
    return String(raw == null ? "" : raw)
        .split("#")
        .map(seg => {
            const dollar = seg.indexOf("$");
            return (dollar >= 0 ? seg.slice(0, dollar) : seg).trim();
        })
        .filter(isPlayableUrl);
}

function parseTXT(text) {
    const list = [];
    let currentGroup = "默认频道";
    for (const raw of text.split("\n")) {
        const line = raw.replace(/\uFEFF/g, "").replace(/\r$/, "").trim();
        if (!line || line.startsWith("#")) continue;

        const gm = line.match(/^(.*?)\s*,\s*#genre#\s*$/i);
        if (gm) {
            currentGroup = gm[1].trim() || "默认频道";
            continue;
        }

        const commaIdx = line.indexOf(",");
        if (commaIdx < 0) continue;
        const title = line.slice(0, commaIdx).trim();
        const urls = splitTxtUrls(line.slice(commaIdx + 1));
        if (!title || urls.length === 0) continue;
        if (isSpam(currentGroup) || isSpam(title)) continue;
        list.push({ group: currentGroup, logo: "", title, url: urls[0], urls });
    }
    return list;
}

function parseSource(text, formatHint) {
    const isM3U = formatHint === "m3u"
        ? true
        : formatHint === "txt"
            ? false
            : text.includes("#EXTM3U") || text.includes("#EXTINF");
    return isM3U ? parseM3U(text) : parseTXT(text);
}

/* ===== 严格测速：首包耗时 + 内容校验 ================================ */

async function probeOne(url, timeoutMs) {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetch(url, {
            method: "GET",
            headers: {
                "User-Agent": "Mozilla/5.0 (compatible; IPTV-Aggregator/3.0)",
                "Accept": "*/*",
                "Range": "bytes=0-0",
            },
            redirect: "follow",
            signal: controller.signal,
        });
        const ms = Date.now() - start;

        if (resp.status >= 400) {
            try { await resp.body?.cancel(); } catch {}
            return { ok: false, ms, reason: `HTTP ${resp.status}` };
        }

        const contentType = (resp.headers.get("content-type") || "").toLowerCase();
        let head = "";
        if (resp.body) {
            const reader = resp.body.getReader();
            try {
                const { value } = await reader.read();
                if (value) head = new TextDecoder("utf-8", { fatal: false }).decode(value.subarray(0, 512));
            } finally {
                try { await reader.cancel(); } catch {}
            }
        }

        const low = head.trimStart().toLowerCase();
        if (contentType.includes("text/html") || low.startsWith("<!doctype") || low.startsWith("<html")) {
            return { ok: false, ms, reason: "HTML" };
        }
        return { ok: true, ms };
    } catch (e) {
        return { ok: false, ms: Date.now() - start, reason: (e && e.name) || "error" };
    } finally {
        clearTimeout(timer);
    }
}

async function probeUrls(urlList, timeoutMs, maxConcurrent) {
    const results = new Map();
    let cursor = 0;
    const worker = async () => {
        while (cursor < urlList.length) {
            const u = urlList[cursor++];
            results.set(u, await probeOne(u, timeoutMs));
        }
    };
    const count = Math.min(Math.max(1, maxConcurrent), urlList.length);
    await Promise.all(Array.from({ length: count }, () => worker()));
    return results;
}

function isFreshProbe(probe, ttlMs, now) {
    return !!probe && typeof probe.ts === "number" && now - probe.ts < ttlMs;
}

function isGoodProbe(probe, maxLagMs) {
    return !!probe && probe.ok === true && typeof probe.ms === "number" && probe.ms <= maxLagMs;
}

async function readProbeCache(env) {
    if (!env || !env.KV) return {};
    try {
        const cached = await env.KV.get(KV_PROBE_KEY, { type: "json" });
        return cached && typeof cached === "object" ? cached : {};
    } catch (e) {
        console.error(`[probe] KV read error: ${e.message}`);
        return {};
    }
}

/**
 * 轮转调度：按「候选深度」轮转，先测各频道第 1 条候选，
 * 再依次补测第 2、3…条，保证每个频道都能逐步凑齐前 N 条线路。
 */
function planProbes(channels, cache, cfg, now) {
    const ttlMs = cfg.probeCacheTtlSec * 1000;
    const total = channels.length;
    if (!total) return { targets: [], cursor: 0 };

    const depth = Math.max(1, Math.min(cfg.candidatesPerSource, MAX_CANDIDATES_PER_CHANNEL));
    const maxSeq = total * depth;
    let start = Number.isFinite(cache.__cursor) ? ((cache.__cursor % maxSeq) + maxSeq) % maxSeq : 0;

    const targets = [];
    let lastSeq = -1;

    for (let i = 0; i < maxSeq && targets.length < cfg.probeMaxUrls; i++) {
        const seq = (start + i) % maxSeq;
        const chIdx = seq % total;
        const candIdx = Math.floor(seq / total);
        const line = channels[chIdx].candidates[candIdx];
        if (!line || !isHttpUrl(line.url)) continue;
        if (isFreshProbe(cache[line.url], ttlMs, now)) continue;
        targets.push(line);
        lastSeq = seq;
    }

    return {
        targets,
        cursor: targets.length ? (lastSeq + 1) % maxSeq : start,
    };
}

function pruneProbeCache(cache, now, ttlMs) {
    const keep = new Map();
    for (const [k, v] of Object.entries(cache)) {
        if (k === "__cursor") continue;
        if (!v || typeof v.ts !== "number") continue;
        if (now - v.ts > ttlMs * 4) continue;
        keep.set(k, v);
    }
    // 控制 KV 体积：最多保留最近 6000 条（约 667 频道 × 前 5 条线路）
    if (keep.size > 6000) {
        const newest = [...keep.entries()].sort((a, b) => b[1].ts - a[1].ts).slice(0, 6000);
        keep.clear();
        for (const [k, v] of newest) keep.set(k, v);
    }
    const out = { __cursor: cache.__cursor || 0 };
    for (const [k, v] of keep) out[k] = v;
    return out;
}

/* ===== 聚合 ========================================================== */

async function fetchOneSource(srcConfig) {
    const { url, format, _skip } = normalizeSource(srcConfig);
    if (_skip) {
        console.error(`[fetchOneSource] 跳过无效 URL: ${url || "(empty)"}`);
        return { source: url || "(invalid)", channels: [], error: "Invalid URL" };
    }
    try {
        const resp = await fetchWithTimeout(url, FETCH_TIMEOUT_MS);
        if (!resp.ok) {
            console.error(`[fetchOneSource] HTTP ${resp.status} for ${url}`);
            return { source: url, channels: [], error: `HTTP ${resp.status}` };
        }
        const text = await resp.text();
        if (!text || !text.trim()) {
            console.error(`[fetchOneSource] Empty body from ${url}`);
            return { source: url, channels: [], error: "Empty body" };
        }
        const channels = parseSource(text, format);
        console.log(`[fetchOneSource] ${url} -> ${channels.length} channels`);
        return { source: url, channels, error: null };
    } catch (err) {
        console.error(`[fetchOneSource] ${url} -> ${err.message}`);
        return { source: url, channels: [], error: err.message };
    }
}

/** 规范化 + 分组（上游 + 相似度合并）+ 同源去重 */
function aggregate(results, cfg, promos) {
    const urlSeen = new Set();
    const groupStats = new Map();
    const entries = [];
    let seq = 0;

    for (const r of results) {
        for (const raw of r.channels) {
            const title = canonicalName(raw.title);
            if (!title) continue;

            const group = cleanGroup(raw.group) || "默认频道";
            if (isSpam(group) || isSpam(title) || isBlockedGroup(group)) continue;

            const urls = (raw.urls && raw.urls.length ? raw.urls : [raw.url])
                .map(u => String(u || "").trim())
                .filter(isPlayableUrl);
            if (!urls.length) continue;

            const stats = groupStats.get(group);
            if (stats) stats.count++;
            else groupStats.set(group, { count: 1, first: seq });

            entries.push({
                group, title,
                logo: raw.logo || "",
                urls,
                source: r.source,
                seq,
            });
            seq++;
        }
    }

    const pinned = pinnedGroupSet(promos);
    const mergeMap = results.length > 1
        ? buildGroupMergeMap(groupStats, pinned)
        : new Map([...groupStats.keys()].map(g => [g, g]));

    const channelMap = new Map();
    for (const e of entries) {
        const group = mergeMap.get(e.group) || e.group;
        const key = `${group}\u0001${e.title}`;
        let ch = channelMap.get(key);
        if (!ch) {
            ch = {
                group,
                title: e.title,
                logo: e.logo,
                order: e.seq,
                candidates: [],
                sources: new Set(),
            };
            channelMap.set(key, ch);
        }
        if (!ch.logo && e.logo) ch.logo = e.logo;

        // 每个上游每个节目最多收录 N 条候选，测速后保留前 N 条
        if (!ch._taken) ch._taken = new Map();
        let taken = ch._taken.get(e.source) || 0;
        for (const u of e.urls) {
            if (taken >= cfg.candidatesPerSource) break;
            if (ch.candidates.length >= MAX_CANDIDATES_PER_CHANNEL) break;
            if (urlSeen.has(u)) continue;
            urlSeen.add(u);
            ch.candidates.push({ url: u, source: e.source, order: e.seq });
            taken++;
        }
        ch._taken.set(e.source, taken);
        ch.sources.add(e.source);
    }

    const channels = [...channelMap.values()];
    for (const ch of channels) {
        delete ch._taken;
        ch.sourceCount = ch.sources.size;
        delete ch.sources;
    }
    return channels;
}

/** 测速结果落地：死链/超慢剔除、按首包耗时排序、保留前 N 条线路 */
function finalizeChannels(channels, cache, cfg, pinned) {
    const now = Date.now();
    const ttlMs = cfg.probeCacheTtlSec * 1000;
    const strict = cfg.probeEnabled && cfg.probeStrict;
    const out = [];

    for (const ch of channels) {
        const scored = ch.candidates.map(c => ({
            line: c,
            probe: isFreshProbe(cache[c.url], ttlMs, now) ? cache[c.url] : null,
        }));

        const good = scored
            .filter(s => isGoodProbe(s.probe, cfg.probeMaxLagMs))
            .sort((a, b) => (a.probe.ms - b.probe.ms) || (a.line.order - b.line.order));

        // 未测线路按上游顺序兜底；已测为死链/超慢的不再进入产物
        const unknown = scored
            .filter(s => !s.probe)
            .sort((a, b) => a.line.order - b.line.order);

        let lines;
        if (pinned.has(ch.group)) {
            // 置顶组不做剔除：实测线路优先，其余线路兜底
            lines = [...good, ...scored.filter(s => !isGoodProbe(s.probe, cfg.probeMaxLagMs))]
                .sort((a, b) => {
                    const va = isGoodProbe(a.probe, cfg.probeMaxLagMs) ? a.probe.ms : Infinity;
                    const vb = isGoodProbe(b.probe, cfg.probeMaxLagMs) ? b.probe.ms : Infinity;
                    return (va - vb) || (a.line.order - b.line.order);
                })
                .map(s => s.line);
        } else {
            lines = strict
                ? good.map(s => s.line)
                : [...good.map(s => s.line), ...unknown.map(s => s.line)];
        }

        if (!lines.length) continue;

        // 同源去重后保留测速排序的前 N 条线路（默认为 5）
        const picked = [];
        const seenUrl = new Set();
        for (const line of lines) {
            if (seenUrl.has(line.url)) continue;
            seenUrl.add(line.url);
            picked.push(line);
            if (picked.length >= cfg.topLines) break;
        }

        if (!picked.length) continue;

        ch.urls = picked.map(l => l.url);
        ch.url = ch.urls[0];
        ch.tvgId = epgIdFor(ch.title);
        if (!ch.logo) ch.logo = logoUrlFor(ch.title, cfg.logoBase);
        delete ch.candidates;
        out.push(ch);
    }

    channels.length = 0;
    for (const ch of out) channels.push(ch);
}

/* ===== 置顶 / 分组排序 ============================================== */

function buildGroupOrder(channels, promos) {
    const firstSeen = new Map();
    for (const ch of channels) {
        if (!firstSeen.has(ch.group) || ch.order < firstSeen.get(ch.group)) {
            firstSeen.set(ch.group, ch.order);
        }
    }

    const pinned = [];
    const addPin = g => {
        const name = cleanGroup(g);
        if (name && !pinned.includes(name)) pinned.push(name);
    };
    for (const p of promos) addPin(p.group || PROMO_DEFAULT_GROUP);
    if (firstSeen.has(PINNED_UPSTREAM_GROUP)) addPin(PINNED_UPSTREAM_GROUP);

    const rest = [...firstSeen.keys()]
        .filter(g => !pinned.includes(g))
        .sort((a, b) => firstSeen.get(a) - firstSeen.get(b));

    return { groups: [...pinned, ...rest], pinned: new Set(pinned) };
}

function groupChannels(channels) {
    const map = new Map();
    for (const ch of channels) {
        if (!map.has(ch.group)) map.set(ch.group, []);
        map.get(ch.group).push(ch);
    }
    return map;
}

function sortChannelsByGroup(channels, promos) {
    const { groups } = buildGroupOrder(channels, promos);
    const rank = new Map(groups.map((g, i) => [g, i]));
    channels.sort((a, b) => (rank.get(a.group) - rank.get(b.group)) || (a.order - b.order));
}

/* ===== 节目单 / 台标 ================================================ */

function epgIdFor(title) {
    const t = String(title || "").trim();

    if (/^CCTV[-\s]?4K\b/i.test(t)) return "CCTV4K";
    if (/^CCTV[-\s]?8K\b/i.test(t)) return "CCTV8K";

    let m = t.match(/^CCTV[-\s]?(\d{1,2})(\+|⁺)?/i);
    if (m) return `CCTV${m[1]}${m[2] ? "+" : ""}`;

    m = t.match(/^CETV[-\s]?(\d)/i);
    if (m) return `CETV${m[1]}`;
    if (/^CETV/i.test(t)) return t.replace(/^CETV[-\s]*/i, "CETV").replace(/\s+/g, "");

    if (/^CGTN/i.test(t)) {
        const rest = t.replace(/^CGTN[-\s]*/i, "").trim();
        return rest ? `CGTN${rest.replace(/\s+/g, "")}` : "CGTN英语";
    }

    if (/^CHC/i.test(t)) return t.replace(/^CHC[-\s]*/i, "CHC").replace(/\s+/g, "");

    return t;
}

function logoKeyFor(title) {
    const t = String(title || "").trim();

    if (/^CCTV[-\s]?4K\b/i.test(t)) return "-CCTV4K";
    if (/^CCTV[-\s]?8K\b/i.test(t)) return "-CCTV8K";

    let m = t.match(/^CCTV[-\s]?(\d{1,2})(\+|⁺)?/i);
    if (m) return `-CCTV${m[1]}${m[2] ? "+" : ""}`;

    if (/^CETV/i.test(t)) {
        const d = t.match(/\d/);
        return d ? `CETV${d[0]}` : "CETV1";
    }
    if (/^CGTN/i.test(t)) {
        const rest = t.replace(/^CGTN[-\s]*/i, "").trim();
        return rest ? `CGTN${rest.replace(/\s+/g, "")}` : "CGTN";
    }
    if (/^CHC/i.test(t)) return t.replace(/^CHC[-\s]*/i, "CHC").replace(/\s+/g, "");
    return t.replace(/\s+/g, "");
}

function logoUrlFor(title, logoBase) {
    // 只对可识别的频道名补台标，避免给个人推流节目拼出不存在的地址
    const known = /^(CCTV|CETV|CGTN|CHC)/i.test(title) || /卫视|频道|台$/.test(title);
    if (!known) return "";
    const key = logoKeyFor(title);
    return key ? `${logoBase}/${encodeURIComponent(key)}.png` : "";
}

/* ===== 输出构造 ====================================================== */

function buildPromoVods(promos) {
    return promos.map((p, idx) => ({
        vod_id: `live_promo_${idx}`,
        vod_name: p.title,
        vod_pic: p.pic || logoUrlFor(p.title, LOGO_BASE),
        vod_remarks: p.remarks || "引流",
        vod_play_from: p.from || "推广线路",
        vod_play_url: `${p.title}$${p.url}`,
        type_name: cleanGroup(p.group) || PROMO_DEFAULT_GROUP,
    }));
}

function channelToVod(ch, idx) {
    const urls = ch.urls && ch.urls.length ? ch.urls : [ch.url];
    // 苹果CMS/TVBox 多线路每段都必须是「名称$URL」
    const playUrl = urls.map((u, i) =>
        `${urls.length > 1 ? `线路${i + 1}` : ch.title}$${u}`
    ).join("#");
    return {
        vod_id: `ch_${idx}`,
        vod_name: ch.title,
        vod_pic: ch.logo || "",
        vod_remarks: "直播",
        vod_play_from: ch.group,
        vod_play_url: playUrl,
        type_name: ch.group,
    };
}

function buildHomeResponse(channels, promos) {
    const { groups } = buildGroupOrder(channels, promos);
    const classList = groups.map(g => ({ type_id: g, type_name: g }));
    const indexMap = new Map(channels.map((ch, i) => [ch, i]));
    const byGroup = groupChannels(channels);

    const list = buildPromoVods(promos);
    for (const g of groups) {
        for (const ch of (byGroup.get(g) || []).slice(0, 5)) {
            list.push(channelToVod(ch, indexMap.get(ch)));
        }
    }
    return { code: 1, msg: "success", class: classList, list };
}

function buildCategoryResponse(channels, promos, typeId, page, pageSize) {
    if (!typeId) {
        return { code: 0, msg: "参数 t 不能为空", page: 1, pagecount: 1, limit: pageSize, total: 0, list: [] };
    }

    const list = [];
    for (const v of buildPromoVods(promos)) {
        if (v.type_name === typeId) list.push(v);
    }
    channels.forEach((ch, i) => {
        if (ch.group === typeId) list.push(channelToVod(ch, i));
    });

    const total = Math.min(list.length, MAX_RETURN_LIMIT);
    const totalPage = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(Math.max(1, page), totalPage);
    const start = (safePage - 1) * pageSize;
    return {
        code: 1, msg: "success", page: safePage, pagecount: totalPage,
        limit: pageSize, total, list: list.slice(start, start + pageSize),
    };
}

function buildDetailResponse(channels, promos, ids) {
    const idSet = new Set(ids);
    const list = [];
    for (const v of buildPromoVods(promos)) {
        if (idSet.has(v.vod_id)) list.push(v);
    }
    channels.forEach((ch, i) => {
        if (idSet.has(`ch_${i}`)) list.push(channelToVod(ch, i));
    });
    return { code: 1, msg: "success", list };
}

function buildM3U(channels, promos, cfg) {
    const { groups } = buildGroupOrder(channels, promos);
    const byGroup = groupChannels(channels);
    const promoByGroup = new Map();
    for (const p of promos) {
        const g = cleanGroup(p.group) || PROMO_DEFAULT_GROUP;
        if (!promoByGroup.has(g)) promoByGroup.set(g, []);
        promoByGroup.get(g).push(p);
    }

    const lines = [
        `#EXTM3U url-tvg="${sanitizeAttr(cfg.epgUrl)}" x-tvg-url="${sanitizeAttr(cfg.epgUrl)}"`,
    ];

    for (const g of groups) {
        for (const p of promoByGroup.get(g) || []) {
            const logo = p.pic || logoUrlFor(p.title, cfg.logoBase);
            lines.push(`#EXTINF:-1 tvg-id="${sanitizeAttr(epgIdFor(p.title))}" tvg-logo="${sanitizeAttr(logo)}" tvg-name="${sanitizeAttr(p.title)}" group-title="${sanitizeAttr(g)}",${sanitizeAttr(p.title)}`);
            lines.push(p.url);
        }
        for (const ch of byGroup.get(g) || []) {
            // 每个频道按测速顺序输出前 N 条线路，播放器可自行换源
            const urls = ch.urls && ch.urls.length ? ch.urls : [ch.url];
            for (const u of urls) {
                lines.push(`#EXTINF:-1 tvg-id="${sanitizeAttr(ch.tvgId || epgIdFor(ch.title))}" tvg-logo="${sanitizeAttr(ch.logo || logoUrlFor(ch.title, cfg.logoBase))}" tvg-name="${sanitizeAttr(ch.title)}" group-title="${sanitizeAttr(g)}",${sanitizeAttr(ch.title)}`);
                lines.push(u);
            }
        }
    }

    return lines.join("\n");
}

function buildTXT(channels, promos) {
    const { groups } = buildGroupOrder(channels, promos);
    const byGroup = groupChannels(channels);
    const promoByGroup = new Map();
    for (const p of promos) {
        const g = cleanGroup(p.group) || PROMO_DEFAULT_GROUP;
        if (!promoByGroup.has(g)) promoByGroup.set(g, []);
        promoByGroup.get(g).push(p);
    }

    const out = [];
    for (const g of groups) {
        const items = [
            ...(promoByGroup.get(g) || []).map(p => ({ title: p.title, url: p.url })),
            ...(byGroup.get(g) || []).flatMap(ch => {
                const urls = ch.urls && ch.urls.length ? ch.urls : [ch.url];
                return urls.map(u => ({ title: ch.title, url: u }));
            }),
        ];
        if (!items.length) continue;
        out.push(`${sanitizeTxt(g)},#genre#`);
        for (const it of items) out.push(`${sanitizeTxt(it.title)},${it.url}`);
        out.push("");
    }
    return out.join("\n");
}

/* ===== 加载与缓存 ==================================================== */

/**
 * 加载全部频道：KV 命中直接返回；否则并发抓取 → 规范化 → 分组合并
 * → 同源去重 → 严格测速/排序 → 写回 KV。全部源失败时回退旧缓存。
 */
async function loadAll(env, ctx) {
    const cfg = resolveConfig(env);
    const promos = (cfg.enablePromo ? PROMO_LIST : [])
        .map(p => ({ ...p, group: cleanGroup(p.group) || PROMO_DEFAULT_GROUP }));
    const cacheKey = `${KV_CACHE_KEY_PREFIX}_${configHash(cfg)}`;

    let stale = null;
    if (env && env.KV) {
        try {
            const cached = await env.KV.get(cacheKey, { type: "json" });
            if (cached && Array.isArray(cached.channels)) {
                if (cached.expireAt > Date.now()) {
                    console.log(`[loadAll] KV HIT, ${cached.channels.length} channels`);
                    return { channels: cached.channels, promos, cfg };
                }
                stale = cached;
                console.log("[loadAll] KV EXPIRED");
            } else {
                console.log("[loadAll] KV MISS");
            }
        } catch (e) {
            console.error(`[loadAll] KV read error: ${e.message}`);
        }
    } else {
        console.log("[loadAll] No KV binding");
    }

    const results = await Promise.all(cfg.sources.map(src => fetchOneSource(src)));
    const okResults = results.filter(r => !r.error && r.channels.length > 0);
    console.log(`[loadAll] ${okResults.length}/${results.length} sources OK`);

    if (okResults.length === 0) {
        if (stale) {
            console.log("[loadAll] 全部源失败，沿用上一版缓存");
            return { channels: stale.channels, promos, cfg };
        }
        return { channels: [], promos, cfg };
    }

    const channels = aggregate(okResults, cfg, promos);
    console.log(`[loadAll] After canonical+group+dedup: ${channels.length} channels`);

    let probeCache = null;
    if (cfg.probeEnabled && channels.length > 0) {
        probeCache = await readProbeCache(env);
        const now = Date.now();
        const { targets, cursor } = planProbes(channels, probeCache, cfg, now);
        if (targets.length > 0) {
            console.log(`[loadAll] Probing ${targets.length} URLs...`);
            const probed = await probeUrls(targets.map(t => t.url), cfg.probeTimeoutMs, cfg.probeConcurrency);
            for (const t of targets) {
                const r = probed.get(t.url) || { ok: false, ms: cfg.probeTimeoutMs, reason: "timeout" };
                probeCache[t.url] = { ok: r.ok, ms: r.ms, reason: r.reason || "", ts: now };
            }
            probeCache.__cursor = cursor;
        }
        probeCache = pruneProbeCache(probeCache, now, cfg.probeCacheTtlSec * 1000);
    }

    finalizeChannels(channels, probeCache || {}, cfg, pinnedGroupSet(promos));
    sortChannelsByGroup(channels, promos);
    console.log(`[loadAll] After strict probe/sort: ${channels.length} channels`);

    const persist = async () => {
        if (!env || !env.KV) return;
        try {
            await env.KV.put(
                cacheKey,
                JSON.stringify({ channels, expireAt: Date.now() + CACHE_TTL_MS }),
                { expirationTtl: KV_TTL_SECONDS }
            );
            if (probeCache) {
                await env.KV.put(
                    KV_PROBE_KEY,
                    JSON.stringify(probeCache),
                    { expirationTtl: Math.max(KV_TTL_SECONDS, cfg.probeCacheTtlSec) }
                );
            }
            console.log(`[loadAll] KV written, ${channels.length} channels`);
        } catch (e) {
            console.error(`[loadAll] KV write error: ${e.message}`);
        }
    };
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(persist());
    else await persist();

    return { channels, promos, cfg };
}

/* ===== 主入口 ======================================================== */

const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "*",
};

function jsonResponse(obj, status = 200) {
    return new Response(JSON.stringify(obj), {
        status,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
    });
}

export default {
    async fetch(request, env, ctx) {
        if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
        if (request.method !== "GET" && request.method !== "POST") {
            return jsonResponse({ code: 0, msg: "Method Not Allowed" }, 405);
        }

        const url = new URL(request.url);
        const path = url.pathname;
        const params = url.searchParams;

        try {
            const { channels, promos, cfg } = await loadAll(env, ctx);

            if (path === "/m3u" || path === "/live.m3u") {
                return new Response(buildM3U(channels, promos, cfg), {
                    headers: { ...corsHeaders, "Content-Type": "audio/x-mpegurl; charset=utf-8" },
                });
            }
            if (path === "/txt" || path === "/live.txt") {
                return new Response(buildTXT(channels, promos), {
                    headers: { ...corsHeaders, "Content-Type": "text/plain; charset=utf-8" },
                });
            }

            const ac = params.get("ac");
            if (ac === "detail") {
                const ids = (params.get("ids") || "").split(",").filter(Boolean);
                return jsonResponse(buildDetailResponse(channels, promos, ids));
            }
            if (ac === "list" || params.has("t")) {
                const typeId = params.get("t") || "";
                const page = parseInt(params.get("pg") || "1", 10) || 1;
                const size = parseInt(params.get("limit") || String(DEFAULT_PAGE_SIZE), 10) || DEFAULT_PAGE_SIZE;
                return jsonResponse(buildCategoryResponse(channels, promos, typeId, page, size));
            }
            return jsonResponse(buildHomeResponse(channels, promos));
        } catch (err) {
            console.error(`[fetch] Unhandled error: ${err.message}`);
            return jsonResponse({ code: 0, msg: err.message || String(err) }, 500);
        }
    },
};
