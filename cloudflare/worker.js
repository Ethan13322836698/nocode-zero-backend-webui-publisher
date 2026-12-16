/**
 * Facebook CDN 图片自愈 Worker (fb-image-healer) —— check_fb_images.py 的 Cloudflare 版。
 *
 * 流程与本地脚本一致:
 *   读 GitHub 上的 products.json / index.html
 *   -> 找出已失效的 https://scontent... (Facebook CDN) 图片链接 (oe= 签名过期时间 + HEAD 存活检测)
 *   -> 按商品分组, 用商品的 buy 链接重新抓取 (Cloudflare Browser Rendering 渲染真实页面)
 *   -> 按「照片ID」把失效链接换成新链接, 新链接先验证存活
 *   -> 一次性 commit 回 GitHub (Git Data API, products.json + index.html 同一个提交)
 *
 * 触发方式: Cron Trigger 定时 + 手动 GET /run (需 x-trigger-key)。
 *
 * 与本地版的差异 (Worker 环境限制, 都是有意为之):
 *   1. 子请求有上限(付费版 1000/次, 免费版 50/次): 每轮只处理一批商品, 剩下的下一次 cron 接着修。
 *   2. oe= 已经早于当前时间的链接直接判定失效, 不再发 HEAD (fbcdn 对过期签名必返回 403)。
 *   3. 「标记下架」默认更保守(MARK_UNAVAILABLE=gone): 只有确认商品页已不存在(404/410 或页面明确提示
 *      不可用)才写下架图; 抓取失败/被 Facebook 拦截只记日志、下一轮重试, 因为 Cloudflare 的机房 IP
 *      比家里的树莓派更容易撞登录墙, 不能因为抓不到就把在售商品下架。设为 always 则与本地版一致。
 *   4. 不会重排 index.html 里的卡片顺序(本地版会把下架商品排到最后); 下次本地保存时会自动重排。
 *
 * 环境变量 / Secret (由 deploy.py 写入):
 *   GITHUB_TOKEN   (secret) 对目标仓库有 Contents 读写权限
 *   REPO           "owner/repo"
 *   BRANCH         默认 main
 *   CF_API_TOKEN   (secret) 调 Browser Rendering REST API 用, 需 Browser Rendering: Edit 权限
 *   CF_ACCOUNT_ID
 *   FB_COOKIE      (secret, 可选) Facebook 登录 Cookie; 没有则只能拿到封面图
 *   TRIGGER_KEY    (secret) 手动触发 /run 的口令
 *   MAX_SUBREQUESTS 默认 900 (免费版请设 45)
 *   MAX_PRODUCTS   每轮最多处理的商品数, 默认 40
 *   MARK_UNAVAILABLE gone(默认) | never | always
 *   COMMIT_PREFIX  默认 "chore(shop): "
 */

const UA_LIST = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/49.0.2623.112 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
];
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const PHOTO_ID_RE = /\/(\d+)_\d+_[a-z0-9_]*\.(?:jpg|jpeg|png|webp)/i;
const OE_RE = /[?&]oe=([0-9a-fA-F]+)/;
const FB_ITEM_RE = /marketplace\/item\/(\d+)/;
const UNAVAILABLE_IMAGE = "images/item-unavailable.svg";
const OE_PREFILTER_BUFFER = 3600; // 秒
const CIRCUIT_BREAKER_RATIO = 0.45;
const GONE_BREAKER_RATIO = 0.5;

// ------------------------- 基础工具 -------------------------
class BudgetError extends Error {}
class RateLimitError extends Error {}

class Budget {
  constructor(n) { this.left = n; this.used = 0; }
  async fetch(url, init) {
    if (this.left <= 0) throw new BudgetError("subrequest budget exhausted");
    this.left--; this.used++;
    return fetch(url, init);
  }
}

const isFbCdn = (u) => (u || "").startsWith("https://scontent");
const photoId = (u) => { const m = PHOTO_ID_RE.exec(u || ""); return m ? m[1] : null; };
const normalize = (s) => (s || "").split(/\s+/).filter(Boolean).join(" ").toLowerCase();
const itemId = (u) => { const m = FB_ITEM_RE.exec(u || ""); return m ? m[1] : null; };

function oeExpiry(u) {
  const m = OE_RE.exec(u || "");
  if (!m) return null;
  const v = parseInt(m[1], 16);
  return Number.isNaN(v) ? null : v;
}

/** 三态预分类: "dead"=oe 已过期(无需请求) / "alive"=签名还很久 / "check"=需要 HEAD 确认 */
function classifyByOe(u, now = Date.now() / 1000) {
  const exp = oeExpiry(u);
  if (exp === null) return "check";
  if (exp <= now) return "dead";
  if (exp > now + OE_PREFILTER_BUFFER) return "alive";
  return "check";
}

/** 与 Python html.escape 等价 (quote=True) */
function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}

function decodeEntities(s) {
  return s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0*39;|&#x27;/gi, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)));
}

function productImgs(p) {
  let imgs = p.imgs || [];
  if (typeof imgs === "string") imgs = [imgs];
  if (!Array.isArray(imgs)) imgs = [];
  imgs = imgs.filter((x) => typeof x === "string");
  if (!imgs.length && p.img) imgs = [p.img];
  const seen = new Set(), out = [];
  for (const im of imgs) {
    const k = im.trim();
    if (k && !seen.has(k)) { seen.add(k); out.push(im); }
  }
  return out;
}

const isExternalImg = (s) => /^(https?:)?\/\//.test(s || "");

function productUnavailable(p) {
  const imgs = productImgs(p);
  return !imgs.length || imgs.includes(UNAVAILABLE_IMAGE);
}

/** 同一张照片的不同尺寸变体按照片ID去重, 保留先出现的 (同 server._dedup_photo_urls) */
function dedupPhotoUrls(urls, limit = 40) {
  const out = [], seen = new Set();
  for (let u of urls) {
    u = (u || "").trim();
    if (!u || !u.includes("/v/") || u.includes("\\")) continue;
    if (/\/cp[0-9]+/.test(u)) continue;
    if (out.length >= limit) break;
    const m = PHOTO_ID_RE.exec(u);
    const key = m ? m[1] : u;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(u);
  }
  return out;
}

function extractImgUrls(htmlTxt) {
  let t = (htmlTxt || "").replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  t = decodeEntities(t.replace(/\\\//g, "/"));
  return dedupPhotoUrls(t.match(/https:\/\/scontent[^"'<> )]+\.(?:jpg|jpeg|png|webp)[^"'<> )]*/gi) || []);
}

function metaTags(htmlTxt) {
  const out = {};
  for (const tag of (htmlTxt || "").match(/<meta[^>]*>/gi) || []) {
    const p = /(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag);
    const c = /content\s*=\s*["']([^"']*)["']/i.exec(tag);
    if (p && c) {
      const k = p[1].trim().toLowerCase();
      if (k && !(k in out)) out[k] = decodeEntities(c[1]);
    }
  }
  return out;
}

// ------------------------- Cookie -------------------------
/** 归一化用户粘贴的 FB Cookie, 返回 [{name,value,...}]。
 *  支持: 请求头整行 / DevTools 表格(tab 分隔) / EditThisCookie 导出的 JSON 数组 */
function parseCookies(raw) {
  raw = (raw || "").trim();
  if (!raw) return [];
  const base = { domain: ".facebook.com", path: "/", secure: true };
  if (raw[0] === "[") {
    try {
      return JSON.parse(raw).filter((c) => c && c.name && c.value !== undefined)
        .map((c) => ({ ...base, name: c.name, value: String(c.value), httpOnly: !!c.httpOnly }));
    } catch { /* 当普通文本继续 */ }
  }
  while (raw.length >= 2 && "\"'".includes(raw[0]) && raw[raw.length - 1] === raw[0]) raw = raw.slice(1, -1).trim();
  const rows = raw.split(/\r?\n/).map((r) => r.trim()).filter(Boolean);
  const pairs = [];
  if (rows.some((r) => r.includes("\t"))) {
    const skip = new Set(["name", "value", "domain", "path", "expires", "size", "httponly", "secure", "samesite", "priority", "partitionkey"]);
    for (const r of rows) {
      const cols = r.split("\t");
      if (cols.length < 2) continue;
      const n = cols[0].trim(), v = cols[1].trim();
      if (n && v && !skip.has(n.toLowerCase()) && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(n)) pairs.push([n, v]);
    }
  } else {
    for (const part of rows.map((r) => r.replace(/;+$/, "")).join("; ").split(";")) {
      const i = part.indexOf("=");
      if (i > 0) pairs.push([part.slice(0, i).trim(), part.slice(i + 1).trim()]);
    }
  }
  return pairs.map(([name, value]) => ({ ...base, name, value }));
}

// ------------------------- 存活检测 -------------------------
/** true=存活 / false=确认失效 / null=无法判断 */
async function checkLive(url, B) {
  for (const ua of UA_LIST) {
    try {
      const r = await B.fetch(url, { method: "HEAD", headers: { "User-Agent": ua }, signal: AbortSignal.timeout(8000) });
      if (r.status >= 200 && r.status < 300) return true;
      if ([403, 404, 410].includes(r.status)) return false;
      break;
    } catch (e) {
      if (e instanceof BudgetError) throw e;
    }
  }
  try {
    const r = await B.fetch(url, { headers: { "User-Agent": UA_LIST[0], Range: "bytes=0-1024" }, signal: AbortSignal.timeout(8000) });
    r.body?.cancel();
    if ((r.status >= 200 && r.status < 300) || r.status === 206) return true;
    return [403, 404, 410].includes(r.status) ? false : null;
  } catch (e) {
    if (e instanceof BudgetError) throw e;
    return null;
  }
}

// ------------------------- 抓取商品页 -------------------------
/** Cloudflare Browser Rendering: 渲染真实页面读取 h1 + 图片轮播 (对应本地 browser_extract_listing) */
async function browserListing(buy, env, B) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) return { imgs: [], error: "未配置 Browser Rendering (CF_API_TOKEN/CF_ACCOUNT_ID)" };
  const body = {
    url: buy,
    userAgent: BROWSER_UA,
    gotoOptions: { waitUntil: "domcontentloaded", timeout: 25000 },
    waitForSelector: { selector: "img[src*='scontent']", timeout: 8000 },
    elements: [{ selector: "h1" }, { selector: "img[src*='scontent']" }],
  };
  const cookies = parseCookies(env.FB_COOKIE);
  if (cookies.length) body.cookies = cookies;
  let r;
  try {
    r = await B.fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/browser-rendering/scrape`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    if (e instanceof BudgetError) throw e;
    return { imgs: [], error: "Browser Rendering 请求失败: " + e.message };
  }
  if (r.status === 429) throw new RateLimitError("Browser Rendering 被限流");
  let j;
  try { j = await r.json(); } catch { return { imgs: [], error: "Browser Rendering 返回非 JSON (HTTP " + r.status + ")" }; }
  if (!r.ok || j.success === false) {
    const msg = (j.errors && j.errors[0] && j.errors[0].message) || ("HTTP " + r.status);
    return { imgs: [], error: "Browser Rendering 失败: " + msg };
  }
  return parseBrowserResult(j.result, buy);
}

/** 解析 /scrape 返回: 取 h1 标题, 并按 alt 分组选出与标题匹配的最大一组 (同 _CAROUSEL_JS) */
function parseBrowserResult(result, buy) {
  const attr = (el, n) => {
    const a = (el.attributes || []).find((x) => x.name === n);
    return a ? a.value : "";
  };
  const sel = (s) => ((result || []).find((x) => x.selector === s) || {}).results || [];
  const titles = sel("h1").map((e) => (e.text || "").trim()).filter((t) => t && t.toLowerCase() !== "marketplace");
  if (!titles.length) {
    return { imgs: [], error: "未进入指定商品详情页（可能已下架、被重定向或需要登录）" };
  }
  const groups = new Map();
  for (const el of sel("img[src*='scontent']")) {
    const alt = (el.attributes ? attr(el, "alt") : "").trim();
    const src = attr(el, "src");
    if (!alt || !src || !titles.some((t) => alt.includes(t))) continue;
    if (!groups.has(alt)) groups.set(alt, []);
    groups.get(alt).push(src);
  }
  let best = [];
  for (const list of groups.values()) if (list.length > best.length) best = list;
  const imgs = dedupPhotoUrls(best);
  return {
    imgs, listing_name: titles[0], titles, listing_id: itemId(buy),
    error: imgs.length ? "" : "浏览器没有提取到商品图片（检查登录 Cookie 是否有效或页面结构是否变化）",
  };
}

/** 匿名 HTTP 抓取(老 UA 才能拿到 SEO 页): 只能得到封面图, 但能判断商品是否已被删除 */
async function anonymousListing(buy, B) {
  const id = itemId(buy);
  const url = `https://www.facebook.com/marketplace/item/${id}/`;
  for (const ua of UA_LIST) {
    try {
      const r = await B.fetch(url, { headers: { "User-Agent": ua, "Accept-Language": "en-US,en;q=0.9" }, signal: AbortSignal.timeout(15000) });
      if (r.status === 404 || r.status === 410) return { imgs: [], gone: true, error: "HTTP " + r.status };
      if (!r.ok) continue;
      const txt = await r.text();
      const meta = metaTags(txt);
      const title = meta["og:title"] || "";
      const hasItem = !!title && !/log\s*in|login/i.test(title);
      const imgs = hasItem ? extractImgUrls(txt) : [];
      if (hasItem && !imgs.length && meta["og:image"]) imgs.push(meta["og:image"]);
      const goneText = /(content isn['’]t available|no longer available|listing isn['’]t available|isn['’]t available anymore)/i.test(txt);
      return { imgs, gone: !hasItem && goneText, error: hasItem ? "" : "匿名页面没有商品信息" };
    } catch (e) {
      if (e instanceof BudgetError) throw e;
    }
  }
  return { imgs: [], gone: false, error: "匿名页面请求失败" };
}

// ------------------------- 修复单个商品 -------------------------
/** @returns {{action:"updated"|"unavailable"|"skip", imgs?:string[], note:string, gone?:boolean}} */
async function repairProduct(p, items, env, B, state) {
  const policy = env.MARK_UNAVAILABLE || "gone";
  const name = p.name || "?";
  const buy = (p.buy || "").trim();
  const imgs = productImgs(p);

  if (!buy || !itemId(buy)) {
    return policy === "never"
      ? { action: "skip", note: "没有有效 buy 链接, 无法重新抓取" }
      : { action: "unavailable", note: "没有有效 buy 链接" };
  }

  // 1) 浏览器渲染(完整轮播); 失败/被限流则降级到匿名 HTTP(仅封面)
  let listing = { imgs: [], error: "" };
  if (!state.browserDisabled) {
    try {
      listing = await browserListing(buy, env, B);
    } catch (e) {
      if (!(e instanceof RateLimitError)) throw e;
      state.browserDisabled = true;
      state.log("Browser Rendering 被限流, 本轮后续商品只用匿名抓取");
    }
  }
  let anon = null;
  if (!listing.imgs.length) {
    anon = await anonymousListing(buy, B);
    if (anon.imgs.length) listing = { imgs: anon.imgs, error: listing.error, anonymous: true };
  }
  const fresh = listing.imgs;
  if (!fresh.length) {
    const why = [listing.error, anon && anon.error].filter(Boolean).join("; ") || "未抓到图片";
    if (anon && anon.gone && policy !== "never") return { action: "unavailable", gone: true, note: "商品页已不存在 (" + why + ")" };
    if (policy === "always") return { action: "unavailable", note: "抓取失败 (" + why + ")" };
    return { action: "skip", note: "抓取失败, 下一轮重试 (" + why + ")" };
  }

  const freshMap = new Map();
  for (const u of fresh) { const id = photoId(u); if (id && !freshMap.has(id)) freshMap.set(id, u); }

  const fbCount = imgs.filter(isFbCdn).length;
  const unmatched = items.some(({ url }) => !freshMap.has(photoId(url)));
  const nameOk = listing.listing_name && normalize(listing.listing_name) === normalize(name);
  if (unmatched && listing.listing_name && !nameOk) {
    state.log(`商品标题不一致，需核对 buy 链接：本地=${JSON.stringify(name)}，Facebook当前=${JSON.stringify(listing.listing_name)}；不替换图集`);
  }

  // 2) 同一商品确认 + 图集稳定 -> 整体换成当前图集 (本地版 gallery_verified 分支)
  if (unmatched && nameOk && !listing.anonymous && (fresh.length >= 2 || fbCount === 1) && fresh.every(isFbCdn)) {
    // 本地版靠循环读取 3 次一致判断「稳定」; REST 一次性读取, 这里再读一次比对
    let second = null;
    try { second = await browserListing(buy, env, B); } catch (e) { if (!(e instanceof RateLimitError)) throw e; }
    const sig = (l) => (l ? l.imgs.map(photoId).join(",") : "");
    if (second && sig(second) === sig(listing)) {
      const live = [];
      for (const u of fresh) live.push(await checkLive(u, B));
      if (live.every((v) => v === true)) {
        const updated = []; let inserted = false;
        for (const u of imgs) {
          if (isFbCdn(u)) { if (!inserted) { updated.push(...fresh); inserted = true; } }
          else updated.push(u);
        }
        return { action: "updated", imgs: updated, note: `同一商品图集验证通过, FB 图片 ${fbCount} → ${fresh.length} 张, 消除 ${items.length} 张失效图` };
      }
    }
  }

  // 3) 按照片ID逐张替换
  const out = imgs.slice();
  const failed = new Set();
  let fixed = 0;
  for (const { url: old } of items) {
    const id = photoId(old);
    const nu = id ? freshMap.get(id) : null;
    if (!nu || nu === old) { failed.add(old); continue; }
    const live = await checkLive(nu, B);
    if (live !== true) { failed.add(old); continue; }
    const k = out.indexOf(old);
    if (k >= 0) out[k] = nu;
    fixed++;
  }
  if (!fixed) {
    if (policy === "always") return { action: "unavailable", note: "没有可替换的新链接" };
    const hint = state.hasCookie ? "" : "（未配置 FB_COOKIE, 只能拿到封面图; 配置后可修复整套图集）";
    return { action: "skip", note: `照片 ID 未匹配到新链接${hint}, 下一轮重试` };
  }
  const kept = out.filter((u) => !failed.has(u));
  if (!kept.length) return { action: "unavailable", note: "全部图片失效" };
  return { action: "updated", imgs: kept, note: `按照片ID替换 ${fixed} 张` + (failed.size ? `, 丢弃 ${failed.size} 张无法修复的失效图` : "") };
}

// ------------------------- index.html 打补丁 -------------------------
/** 重新生成某个商品卡片里的缩略图 + 角标 (同 server.thumb_html / render_index) */
function cardThumbInner(p) {
  const imgs = productImgs(p);
  const n = imgs.length;
  if (productUnavailable(p)) {
    return '<div class="ph unavailable-image">Item no longer available</div><span class="unavailable-badge">Unavailable</span>';
  }
  const im = imgs[0].trim();
  const src = isExternalImg(im) ? im : im.replace(/^[./]+/, "");
  const badge = n > 1 ? `<span class="thumb-count">${n}</span>` : "";
  return `<img src="${esc(src)}" alt="${esc(p.name || "")}" loading="lazy" onerror="window.showUnavailableImage(this)">${badge}`;
}

/** @returns {string|null} 新 index.html; 结构不认识时返回 null (调用方只提交 products.json) */
function patchIndex(indexHtml, products, changedIdx) {
  const startMark = "const PRODUCTS = ";
  const endMark = ";\nconst BUY_DEFAULT";
  const a = indexHtml.indexOf(startMark);
  const b = indexHtml.indexOf(endMark, a);
  if (a < 0 || b < 0) return null;
  const json = JSON.stringify(products).replace(/<\//g, "<\\/");
  let out = indexHtml.slice(0, a + startMark.length) + json + indexHtml.slice(b);

  for (const idx of changedIdx) {
    const open = `data-idx="${idx}"`;
    const at = out.indexOf(open);
    if (at < 0) continue;
    const btnStart = out.lastIndexOf('<button class="card"', at);
    const btnEnd = out.indexOf("</button>", at);
    if (btnStart < 0 || btnEnd < 0) continue;
    let seg = out.slice(btnStart, btnEnd);
    const inner = cardThumbInner(products[idx]);
    seg = seg.replace(/(<div class="card-thumb">)[\s\S]*?(<\/div>\s*<div class="card-name">)/,
      (_, h, t) => h + inner + t);
    seg = seg.replace(/ data-unavailable="true"/, "");
    if (productUnavailable(products[idx])) seg = seg.replace(open, open + ' data-unavailable="true"');
    out = out.slice(0, btnStart) + seg + out.slice(btnEnd);
  }
  return out;
}

// ------------------------- GitHub -------------------------
function gh(env, B) {
  const base = `https://api.github.com/repos/${env.REPO}`;
  const headers = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    "User-Agent": "fb-image-healer",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const call = async (path, { method = "GET", body, accept = "application/vnd.github+json" } = {}) => {
    const r = await B.fetch(base + path, {
      method, headers: { ...headers, Accept: accept, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw new Error(`GitHub ${method} ${path} -> HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r;
  };
  return {
    async head(branch) {
      const ref = await (await call(`/git/ref/heads/${branch}`)).json();
      const c = await (await call(`/git/commits/${ref.object.sha}`)).json();
      return { commit: ref.object.sha, tree: c.tree.sha };
    },
    async raw(path, sha) {
      return (await call(`/contents/${path}?ref=${sha}`, { accept: "application/vnd.github.raw+json" })).text();
    },
    async commit(branch, head, files, message) {
      const tree = [];
      for (const [path, content] of Object.entries(files)) {
        const blob = await (await call("/git/blobs", { method: "POST", body: { content, encoding: "utf-8" } })).json();
        tree.push({ path, mode: "100644", type: "blob", sha: blob.sha });
      }
      const t = await (await call("/git/trees", { method: "POST", body: { base_tree: head.tree, tree } })).json();
      const c = await (await call("/git/commits", { method: "POST", body: { message, tree: t.sha, parents: [head.commit] } })).json();
      await call(`/git/refs/heads/${branch}`, { method: "PATCH", body: { sha: c.sha, force: false } });
      return c.sha;
    },
  };
}

// ------------------------- 主流程 -------------------------
async function run(env, { dry = false, log = console.log, now = Date.now() / 1000 } = {}) {
  const B = new Budget(parseInt(env.MAX_SUBREQUESTS || "900", 10));
  const maxProducts = parseInt(env.MAX_PRODUCTS || "40", 10);
  const branch = env.BRANCH || "main";
  const state = { log: (m) => log("fb-image-check: " + m), browserDisabled: false, hasCookie: parseCookies(env.FB_COOKIE).length > 0 };
  const stats = { products: 0, fbImages: 0, checked: 0, broken: 0, inconclusive: 0, fixed: 0, unavailable: 0, skipped: 0, pending: 0, committed: null };

  if (!env.GITHUB_TOKEN || !env.REPO) throw new Error("缺少 GITHUB_TOKEN / REPO 配置");
  const G = gh(env, B);
  const head = await G.head(branch);
  const products = JSON.parse(await G.raw("products.json", head.commit));
  if (!Array.isArray(products)) throw new Error("products.json 不是数组");

  // 1) 收集候选 + 预分类 (oe 已过期的无需请求)
  const cand = []; // {pi, url, state}
  products.forEach((p, pi) => productImgs(p).forEach((u) => { if (isFbCdn(u)) cand.push({ pi, url: u, st: classifyByOe(u, now) }); }));
  stats.products = products.length; stats.fbImages = cand.length;
  const toCheck = cand.filter((c) => c.st === "check");
  state.log(`商品=${products.length} FB图片=${cand.length} oe已过期=${cand.filter((c) => c.st === "dead").length} 待HEAD检测=${toCheck.length}`);

  // 2) 对「临近过期/无 oe」的链接做 HEAD (并发 10), 预算不足时只检测一部分
  const results = new Map();
  let idx = 0;
  const worker = async () => {
    while (idx < toCheck.length) {
      const c = toCheck[idx++];
      if (results.has(c.url)) continue;
      try { results.set(c.url, await checkLive(c.url, B)); }
      catch (e) { if (e instanceof BudgetError) { idx = toCheck.length; return; } results.set(c.url, null); }
    }
  };
  // 给后面抓取留预算: HEAD 检测最多占用一半
  const reserve = B.left; B.left = Math.floor(B.left / 2);
  await Promise.all(Array.from({ length: 10 }, worker));
  B.left += reserve - Math.floor(reserve / 2);
  stats.checked = results.size;
  stats.inconclusive = [...results.values()].filter((v) => v === null).length;
  if (stats.checked && stats.inconclusive / stats.checked > CIRCUIT_BREAKER_RATIO) {
    state.log(`熔断 - ${stats.inconclusive}/${stats.checked} 张判不出结果, 疑似网络或被 CDN 限流, 本轮跳过`);
    return stats;
  }

  // 3) 汇总失效链接, 按商品分组 (失效最早的商品优先)
  const brokenBy = new Map();
  for (const c of cand) {
    const dead = c.st === "dead" || (c.st === "check" && results.get(c.url) === false);
    if (!dead) continue;
    stats.broken++;
    if (!brokenBy.has(c.pi)) brokenBy.set(c.pi, []);
    brokenBy.get(c.pi).push({ url: c.url });
  }
  const order = [...brokenBy.keys()].sort((x, y) => x - y);
  stats.pending = Math.max(0, order.length - maxProducts);
  state.log(`失效图片=${stats.broken}, 涉及商品=${order.length}, 本轮最多处理 ${maxProducts} 个`);

  // 4) 逐商品修复
  const decisions = []; // {pi, res}
  let scraped = 0, goneCount = 0;
  try {
    for (const pi of order.slice(0, maxProducts)) {
      const p = products[pi];
      const items = brokenBy.get(pi);
      state.log(`重新抓取商品 ${JSON.stringify(p.name || "?")}，失效图片=${items.length}`);
      const res = await repairProduct(p, items, env, B, state);
      scraped++;
      if (res.gone) goneCount++;
      state.log(`  -> ${res.action}: ${res.note}`);
      decisions.push({ pi, res, n: items.length });
    }
  } catch (e) {
    if (!(e instanceof BudgetError)) throw e;
    state.log("子请求预算用完, 剩余商品留到下一轮");
  }
  stats.pending = Math.max(0, order.length - decisions.length);

  // 「已下架」熔断: 大部分商品同时被判已下架, 更可能是被 Facebook 拦截而不是真的下架
  const goneGuard = scraped >= 4 && goneCount / scraped > GONE_BREAKER_RATIO;
  if (goneGuard) state.log(`熔断 - ${goneCount}/${scraped} 个商品被判已下架, 疑似被 Facebook 拦截, 本轮不写下架图`);

  const changed = [];
  for (const { pi, res, n } of decisions) {
    const p = products[pi];
    if (res.action === "updated") {
      p.imgs = res.imgs; p.img = res.imgs[0]; stats.fixed += n; changed.push(pi);
    } else if (res.action === "unavailable" && !(goneGuard && res.gone)) {
      p.imgs = [UNAVAILABLE_IMAGE]; p.img = UNAVAILABLE_IMAGE; stats.unavailable++; changed.push(pi);
    } else stats.skipped++;
  }

  // 5) 提交
  if (!changed.length) { state.log("没有可提交的修改"); return stats; }
  if (dry) { state.log(`DRY RUN - 会修改 ${changed.length} 个商品, 本次不提交`); return stats; }

  const files = { "products.json": JSON.stringify(products, null, 2) };
  const idxHtml = await G.raw("index.html", head.commit);
  const patched = patchIndex(idxHtml, products, changed);
  if (patched) files["index.html"] = patched;
  else state.log("警告: index.html 结构无法识别, 只提交 products.json (本地下次保存时会重新生成首页)");

  const msg = `${env.COMMIT_PREFIX ?? "chore(shop): "}fb-image-check: refreshed ${stats.fixed} expired photo URL(s) across ${changed.length} product(s) [cloudflare worker]`;
  stats.committed = await G.commit(branch, head, files, msg);
  state.log(`已提交 ${stats.committed}`);
  return stats;
}

function summary(s) {
  return `fb-image-check: checked=${s.checked} broken=${s.broken} fixed=${s.fixed} unavailable=${s.unavailable} skipped=${s.skipped} pending=${s.pending} committed=${s.committed || false}`;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      try { console.log(summary(await run(env))); }
      catch (e) { console.error("fb-image-check 失败:", e.message); throw e; }
    })());
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/run") return new Response("fb-image-healer ok\n");
    const key = request.headers.get("x-trigger-key") || url.searchParams.get("key") || "";
    if (!env.TRIGGER_KEY || key !== env.TRIGGER_KEY) return new Response("forbidden\n", { status: 403 });
    const dry = url.searchParams.get("dry") === "1";
    // 流式输出日志, 连接保持期间 Worker 持续运行 (避免 waitUntil 30 秒限制)
    const { readable, writable } = new TransformStream();
    const w = writable.getWriter(); const enc = new TextEncoder();
    const log = (m) => w.write(enc.encode(m + "\n")).catch(() => {});
    (async () => {
      try { log(summary(await run(env, { dry, log }))); }
      catch (e) { log("失败: " + e.message); }
      finally { w.close().catch(() => {}); }
    })();
    return new Response(readable, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  },
};

export const _test = { classifyByOe, parseCookies, parseBrowserResult, patchIndex, run, repairProduct, extractImgUrls, esc, photoId, cardThumbInner };
