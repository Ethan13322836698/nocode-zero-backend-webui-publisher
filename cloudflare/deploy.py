#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
一键把「Facebook 图片自愈」部署到 Cloudflare Worker (仅标准库, 不需要 node / wrangler)。

用法 (任选其一):
  python3 cloudflare/deploy.py
  curl -fsSL https://raw.githubusercontent.com/Ethan13322836698/nocode-zero-backend-webui-publisher/main/cloudflare/deploy.py | python3 -

会依次询问(也可用同名环境变量提前传入, 实现免交互):
  CF_API_TOKEN    必填  Cloudflare API Token, 权限: Account > Workers Scripts > Edit,
                        Account > Browser Rendering > Edit, Account > Account Settings > Read
  GITHUB_TOKEN    必填  对仓库有 Contents: Read and write 的 fine-grained token
                        (Worker 靠它把修复后的 products.json / index.html 提交回 GitHub)
  FB_COOKIE       可选  Facebook 登录 Cookie(至少含 c_user 和 xs)。不填只能修复封面图;
                        填了才能像本地 Playwright 那样拿到完整图片轮播。可写 @文件路径。
  CF_ACCOUNT_ID   可选  不填则自动识别
  REPO            默认 Ethan13322836698/nocode-zero-backend-webui-publisher
  BRANCH          默认 main
  WORKER_NAME     默认 fb-image-healer
  CRON            默认 "0 */6 * * *" (UTC, 每 6 小时一轮; 每轮只处理一批商品)
  PLAN            free / paid, 默认 paid (影响每轮子请求预算: free=45, paid=900)

重复运行 = 更新部署 (Secret 会被重新写入)。加 --dry-run 部署后立刻试跑一轮(不提交)。
"""
import getpass
import json
import os
import re
import secrets
import sys
import urllib.error
import urllib.request
import uuid

API = "https://api.cloudflare.com/client/v4"
RAW_BASE = "https://raw.githubusercontent.com/Ethan13322836698/nocode-zero-backend-webui-publisher/main/cloudflare/"
HERE = os.path.dirname(os.path.abspath(__file__)) if "__file__" in globals() else os.getcwd()


def die(msg):
    print("\n[错误] " + msg)
    sys.exit(1)


def ask(name, label, secret=False, default="", required=False):
    v = os.environ.get(name, "").strip()
    if v:
        return v
    # curl | python3 时 stdin 是脚本本身, 交互输入必须走 /dev/tty
    prompt = "%s%s: " % (label, " [%s]" % default if default else "")
    try:
        if secret:
            v = getpass.getpass(prompt)
        else:
            with open("/dev/tty", "r+") as tty:
                tty.write(prompt)
                tty.flush()
                v = tty.readline()
    except (OSError, EOFError):
        v = ""
    v = (v or "").strip() or default
    if required and not v:
        die("缺少 %s (也可用环境变量 %s 传入)" % (label, name))
    return v


def http(method, url, headers=None, body=None, timeout=60):
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except urllib.error.URLError as e:
        die("网络错误: %s" % e.reason)


def cf(token, method, path, payload=None):
    h = {"Authorization": "Bearer " + token}
    body = None
    if payload is not None:
        h["Content-Type"] = "application/json"
        body = json.dumps(payload).encode()
    code, raw = http(method, API + path, h, body)
    try:
        j = json.loads(raw)
    except ValueError:
        j = {"success": False, "errors": [{"message": raw[:200].decode("utf-8", "replace")}]}
    return code, j


def cf_err(j):
    return "; ".join(e.get("message", "?") for e in (j.get("errors") or [])) or "未知错误"


def load_worker_source():
    p = os.path.join(HERE, "worker.js")
    if os.path.exists(p):
        with open(p, "rb") as f:
            return f.read()
    print("本地没有 worker.js, 从 GitHub 下载 ...")
    code, raw = http("GET", RAW_BASE + "worker.js")
    if code != 200:
        die("下载 worker.js 失败 (HTTP %s)" % code)
    return raw


def multipart(parts):
    """parts: [(name, filename|None, content_type, bytes)]"""
    boundary = "----fbhealer" + uuid.uuid4().hex
    out = []
    for name, filename, ctype, data in parts:
        disp = 'form-data; name="%s"' % name + ('; filename="%s"' % filename if filename else "")
        out.append(("--%s\r\nContent-Disposition: %s\r\nContent-Type: %s\r\n\r\n" % (boundary, disp, ctype)).encode() + data + b"\r\n")
    out.append(("--%s--\r\n" % boundary).encode())
    return boundary, b"".join(out)


def main():
    dry_run = "--dry-run" in sys.argv
    print("== Facebook 图片自愈 → Cloudflare Worker 一键部署 ==\n")

    cf_token = ask("CF_API_TOKEN", "Cloudflare API Token", secret=True, required=True)
    gh_token = ask("GITHUB_TOKEN", "GitHub Token (仓库 Contents 读写)", secret=True, required=True)
    fb_cookie = ask("FB_COOKIE", "Facebook Cookie (可选, 回车跳过; 不填只能修封面图)", secret=True)
    if fb_cookie.startswith("@"):
        with open(os.path.expanduser(fb_cookie[1:]), "r", encoding="utf-8") as f:
            fb_cookie = f.read().strip()
    repo = os.environ.get("REPO", "Ethan13322836698/nocode-zero-backend-webui-publisher")
    branch = os.environ.get("BRANCH", "main")
    name = os.environ.get("WORKER_NAME", "fb-image-healer")
    cron = os.environ.get("CRON", "0 */6 * * *")
    plan = os.environ.get("PLAN", "paid").lower()
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        die("REPO 格式应为 owner/repo")

    # 1) 校验 GitHub token
    print("\n[1/5] 校验 GitHub Token ...")
    code, raw = http("GET", "https://api.github.com/repos/" + repo, {
        "Authorization": "Bearer " + gh_token, "User-Agent": "fb-image-healer-deploy",
        "Accept": "application/vnd.github+json"})
    if code != 200:
        die("GitHub Token 无法访问 %s (HTTP %s), 请确认 token 已授权该仓库" % (repo, code))
    if not (json.loads(raw).get("permissions") or {}).get("push"):
        die("GitHub Token 对 %s 没有写权限, Worker 无法提交修复结果 (需要 Contents: Read and write)" % repo)
    print("      OK: %s 可写" % repo)

    # 2) Cloudflare 账号
    print("[2/5] 校验 Cloudflare Token ...")
    account = os.environ.get("CF_ACCOUNT_ID", "").strip()
    if not account:
        code, j = cf(cf_token, "GET", "/accounts")
        if code != 200 or not j.get("success"):
            die("Cloudflare Token 无效或缺少 Account Settings: Read 权限 (%s)。也可设置 CF_ACCOUNT_ID 跳过自动识别" % cf_err(j))
        accts = j.get("result") or []
        if not accts:
            die("这个 Token 下没有可用的 Cloudflare 账号")
        if len(accts) > 1:
            print("      该 Token 可访问多个账号, 默认用第一个: %s (用 CF_ACCOUNT_ID 指定其它)" % accts[0].get("name"))
        account = accts[0]["id"]
    print("      OK: account %s…" % account[:6])

    # 3) 上传 Worker
    print("[3/5] 上传 Worker '%s' ..." % name)
    trigger_key = secrets.token_urlsafe(24)
    binds = [
        {"type": "plain_text", "name": "REPO", "text": repo},
        {"type": "plain_text", "name": "BRANCH", "text": branch},
        {"type": "plain_text", "name": "CF_ACCOUNT_ID", "text": account},
        {"type": "plain_text", "name": "MAX_SUBREQUESTS", "text": "45" if plan == "free" else "900"},
        {"type": "plain_text", "name": "MAX_PRODUCTS", "text": "5" if plan == "free" else "40"},
        {"type": "plain_text", "name": "MARK_UNAVAILABLE", "text": os.environ.get("MARK_UNAVAILABLE", "gone")},
        {"type": "secret_text", "name": "GITHUB_TOKEN", "text": gh_token},
        {"type": "secret_text", "name": "CF_API_TOKEN", "text": cf_token},
        {"type": "secret_text", "name": "TRIGGER_KEY", "text": trigger_key},
    ]
    if fb_cookie:
        binds.append({"type": "secret_text", "name": "FB_COOKIE", "text": fb_cookie})
    meta = {"main_module": "worker.js", "compatibility_date": "2025-01-01", "bindings": binds}
    boundary, body = multipart([
        ("metadata", None, "application/json", json.dumps(meta).encode()),
        ("worker.js", "worker.js", "application/javascript+module", load_worker_source()),
    ])
    code, raw = http("PUT", "%s/accounts/%s/workers/scripts/%s" % (API, account, name), {
        "Authorization": "Bearer " + cf_token,
        "Content-Type": "multipart/form-data; boundary=" + boundary}, body)
    j = json.loads(raw or b"{}")
    if code != 200 or not j.get("success"):
        die("上传 Worker 失败: %s (Token 需要 Workers Scripts: Edit)" % cf_err(j))
    print("      OK")

    # 4) Cron + workers.dev 地址
    print("[4/5] 设置定时任务 (%s UTC) ..." % cron)
    code, j = cf(cf_token, "PUT", "/accounts/%s/workers/scripts/%s/schedules" % (account, name), [{"cron": cron}])
    if code != 200 or not j.get("success"):
        die("设置 Cron 失败: " + cf_err(j))
    print("      OK")

    print("[5/5] 开启 workers.dev 手动触发地址 ...")
    code, j = cf(cf_token, "GET", "/accounts/%s/workers/subdomain" % account)
    sub = (j.get("result") or {}).get("subdomain") if code == 200 else None
    if not sub:
        sub = "fbhealer-" + secrets.token_hex(3)
        code, j = cf(cf_token, "PUT", "/accounts/%s/workers/subdomain" % account, {"subdomain": sub})
        if code != 200 or not j.get("success"):
            sub = None
            print("      跳过: 无法创建 workers.dev 子域 (%s); 定时任务不受影响, 只是不能手动触发" % cf_err(j))
    url = None
    if sub:
        code, j = cf(cf_token, "POST", "/accounts/%s/workers/scripts/%s/subdomain" % (account, name), {"enabled": True})
        if code == 200 and j.get("success"):
            url = "https://%s.%s.workers.dev" % (name, sub)
            print("      OK: " + url)
        else:
            print("      跳过: " + cf_err(j))

    print("\n部署完成 ✅")
    print("  定时: %s (UTC), 每轮最多处理 %s 个商品, 剩余的下一轮继续" % (cron, "5" if plan == "free" else "40"))
    if not fb_cookie:
        print("  ⚠ 未配置 FB_COOKIE: 只能修复封面图; 多图商品的整套图集需要重新运行本脚本并提供 Cookie")
    if url:
        print("\n手动触发 (先 dry-run 看会改什么, 不提交):")
        print('  curl -N "%s/run?dry=1" -H "x-trigger-key: %s"' % (url, trigger_key))
        print("正式运行(会 commit 到 %s@%s):" % (repo, branch))
        print('  curl -N "%s/run" -H "x-trigger-key: %s"' % (url, trigger_key))
        print("（trigger key 只显示这一次, 丢了重跑本脚本即可重新生成）")
        if dry_run:
            print("\n--- 立即试跑一轮 (dry-run) ---")
            req = urllib.request.Request(url + "/run?dry=1", headers={"x-trigger-key": trigger_key})
            try:
                with urllib.request.urlopen(req, timeout=600) as r:
                    for line in r:
                        print(line.decode("utf-8", "replace"), end="")
            except Exception as e:
                print("试跑失败: %s (workers.dev 刚开通时可能要等约 1 分钟生效, 稍后手动执行上面的 curl)" % e)


if __name__ == "__main__":
    main()
