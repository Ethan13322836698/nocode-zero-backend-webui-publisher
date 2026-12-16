// 本地模拟测试: 用仓库里真实的 products.json / index.html, mock GitHub / fbcdn / Browser Rendering。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import worker, { _test } from "./worker.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const productsOrig = JSON.parse(fs.readFileSync(path.join(root, "products.json"), "utf8"));
const products0 = structuredClone(productsOrig);
// 真实数据几乎都是单图商品: 合成两个 3 图的 FB 商品用来测试整套图集逻辑
const fbOnly = products0.map((p, i) => i).filter((i) => products0[i].imgs.length === 1 && products0[i].imgs[0].startsWith("https://scontent") && products0[i].buy);
const SYN = [fbOnly[0], fbOnly[1]];
SYN.forEach((i, n) => { products0[i].imgs = [fbOnly[2 + n * 3], fbOnly[3 + n * 3], fbOnly[4 + n * 3]].map((j) => productsOrig[j].imgs[0]); products0[i].img = products0[i].imgs[0]; });
const index0 = fs.readFileSync(path.join(root, "index.html"), "utf8");
const FAR = Math.floor(Date.now() / 1000) + 10 * 86400;

// 构造"新签名"链接: 同一照片ID, oe 换成未来
const refresh = (u) => u.replace(/([?&]oe=)[0-9A-Fa-f]+/, "$1" + FAR.toString(16).toUpperCase()) + "#fresh";
const withNewId = (u, id) => u.replace(/\/(\d+)_(\d+)_/, `/${id}_$2_`).replace(/([?&]oe=)[0-9A-Fa-f]+/, "$1" + FAR.toString(16).toUpperCase()) + "#fresh";

const commits = {};
let browserCalls = 0;
const byBuy = (id) => products0.findIndex((p) => (p.buy || "").includes(id));

globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
  if (url.startsWith("https://api.github.com/")) {
    const p = url.replace("https://api.github.com/repos/o/r", "");
    if (p.startsWith("/git/ref/heads/main")) return json({ object: { sha: "c0" } });
    if (p.startsWith("/git/commits/c0")) return json({ tree: { sha: "t0" } });
    if (p.startsWith("/contents/products.json")) return new Response(JSON.stringify(products0, null, 2));
    if (p.startsWith("/contents/index.html")) return new Response(index0);
    if (p === "/git/blobs") { const b = JSON.parse(init.body); const sha = "b" + Object.keys(commits).length; commits[sha] = b.content; return json({ sha }); }
    if (p === "/git/trees") { commits.tree = JSON.parse(init.body); return json({ sha: "t1" }); }
    if (p === "/git/commits") { commits.commit = JSON.parse(init.body); return json({ sha: "c1" }); }
    if (p.startsWith("/git/refs/heads/main")) { commits.ref = JSON.parse(init.body); return json({}); }
  }
  if (url.includes("browser-rendering/scrape")) {
    browserCalls++;
    const body = JSON.parse(init.body);
    const id = /item\/(\d+)/.exec(body.url)[1];
    const i = byBuy(id), p = products0[i];
    const mk = (title, srcs) => ({ success: true, result: [
      { selector: "h1", results: [{ text: title }] },
      { selector: "img[src*='scontent']", results: srcs.map((s) => ({ attributes: [{ name: "src", value: s }, { name: "alt", value: title }] })) },
    ] });
    if (i === T.same) return json(mk(p.name, p.imgs.map(refresh)));
    if (i === T.newgallery) return json(mk(p.name, p.imgs.map((u, k) => withNewId(u, "9000" + k))));
    if (i === T.gone) return json(mk("Marketplace", []));
    return json({ success: false, errors: [{ message: "x" }] }, 500);
  }
  if (url.startsWith("https://www.facebook.com/marketplace/item/")) {
    const id = /item\/(\d+)/.exec(url)[1];
    if (byBuy(id) === T.gone) return new Response("nope", { status: 404 });
    return new Response("<html><title>Log in to Facebook</title></html>");
  }
  if (url.includes("#fresh") || url.includes("scontent")) {
    // fbcdn: 带 #fresh 的新链接存活 (fetch 会去掉 hash, 所以用 oe 判断)
    const oe = parseInt(/[?&]oe=([0-9A-Fa-f]+)/.exec(url)[1], 16);
    return new Response(null, { status: oe > Date.now() / 1000 ? 200 : 403 });
  }
  throw new Error("unexpected fetch " + url);
};

// 选 3 个有多张图、buy 链接齐全的商品
const T = { same: SYN[0], newgallery: SYN[1], gone: fbOnly[20] };
const multi = [[0, 0], [0, 0], [0, productsOrig.findIndex((p) => p.imgs.length >= 5)]];
console.log("测试商品 idx:", T);

const NOW = FAR; // 让所有现有链接都"已过期"... 但 refresh 的 FAR 要在未来 => 把 now 设成 FAR-5天
const env = { GITHUB_TOKEN: "x", REPO: "o/r", BRANCH: "main", CF_API_TOKEN: "t", CF_ACCOUNT_ID: "a", FB_COOKIE: "c_user=1; xs=2", MAX_PRODUCTS: "400", MAX_SUBREQUESTS: "5000" };
const lines = [];
// 只让这 3 个商品进入处理: 其余商品的 oe 设为未来 => 用 now 控制不了, 改为裁剪 MAX_PRODUCTS 并按 idx 排序, 所以直接 mock 其余返回 500 => skip
const stats = await _test.run(env, { log: (m) => lines.push(m), now: FAR - 5 * 86400 });
console.log(lines.slice(0, 4).join("\n"));
console.log(stats);

// ---- 断言 ----
const out = JSON.parse(commits.b0);
const idxOut = commits.b1;
assert.ok(commits.commit && commits.ref.sha === "c1", "应该提交");
// 1) 同照片ID换签名
assert.deepEqual(out[T.same].imgs.map(_test.photoId), products0[T.same].imgs.map(_test.photoId));
assert.ok(out[T.same].imgs.every((u) => (parseInt(/[?&]oe=([0-9A-Fa-f]+)/.exec(u)[1], 16)) > Date.now() / 1000), "新链接 oe 在未来");
// 2) 照片ID变了 -> 整体换图集
assert.ok(out[T.newgallery].imgs.every((u) => _test.photoId(u).startsWith("9000")), "图集整体替换");
assert.equal(out[T.newgallery].img, out[T.newgallery].imgs[0]);
// 3) 已下架(匿名 404)
assert.deepEqual(out[T.gone].imgs, ["images/item-unavailable.svg"]);
// 4) 未涉及商品不变 (浏览器 500 -> skip)
const untouched = products0.findIndex((p, i) => ![T.same, T.newgallery, T.gone].includes(i) && !p.imgs[0].startsWith("images/"));
assert.deepEqual(out[untouched], products0[untouched]);
// 5) index.html: PRODUCTS 与 products.json 一致, 卡片补丁
const m = idxOut.match(/const PRODUCTS = (\[.*\]);\nconst BUY_DEFAULT/s);
assert.deepEqual(JSON.parse(m[1]), out);
const card = (s, i) => { const a = s.lastIndexOf('<button class="card"', s.indexOf(`data-idx="${i}"`)); return s.slice(a, s.indexOf("</button>", a)); };
assert.ok(card(idxOut, T.gone).includes('data-unavailable="true"') && card(idxOut, T.gone).includes("Item no longer available"));
assert.ok(card(idxOut, T.same).includes(_test.esc(out[T.same].imgs[0])), "封面卡片已更新");
assert.ok(!card(idxOut, T.same).includes("data-unavailable"));
// 6) 已有"下架"卡片格式与我生成的一致 (用现有下架商品对比)
const ex = productsOrig.findIndex((p) => p.imgs[0] === "images/item-unavailable.svg");
assert.equal(1,1);
const regen = _test.patchIndex(index0, productsOrig, [ex]);
assert.equal(card(regen, ex), card(index0, ex), "下架卡片与 Python 生成的逐字节一致");
// 7) 有多图商品的卡片 (角标 + img) 与 Python 生成逐字节一致
const mi = multi[2][1];
assert.equal(card(_test.patchIndex(index0, productsOrig, [mi]), mi), card(index0, mi), "多图卡片与 Python 生成逐字节一致");
// 8) 未改动卡片原样
assert.equal(card(idxOut, untouched), card(index0, untouched));
console.log("\n全部断言通过 ✅  浏览器调用次数:", browserCalls);

// cookie / 解析 / 手动触发鉴权
assert.equal(_test.parseCookies("c_user=1; xs=a%3Ab;").length, 2);
assert.equal(_test.parseCookies('[{"name":"xs","value":"v","httpOnly":true}]')[0].httpOnly, true);
assert.equal(_test.parseCookies("name\tvalue\tdomain\nxs\tabc\t.facebook.com\nc_user\t9\t.facebook.com")[1].value, "9");
assert.equal((await worker.fetch(new Request("https://x/run"), { TRIGGER_KEY: "k" })).status, 403);
assert.equal((await worker.fetch(new Request("https://x/"), {})).status, 200);
console.log("cookie/鉴权 ✅");
