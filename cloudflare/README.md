# Facebook 图片自愈 · Cloudflare Worker 版

`check_fb_images.py` 的云端复刻: 定时检测 `products.json` 里过期的 Facebook CDN 图片链接,
重新抓取商品页, 按照片 ID 换成新链接, 并把 `products.json` + `index.html` 提交回 GitHub。

## 一键部署
```bash
python3 cloudflare/deploy.py            # 交互式, 依次粘贴 token
python3 cloudflare/deploy.py --dry-run  # 部署后立刻试跑一轮(不提交)
```
需要准备:
| 项 | 必填 | 说明 |
|---|---|---|
| Cloudflare API Token | ✅ | 权限: Workers Scripts:Edit、Browser Rendering:Edit、Account Settings:Read |
| GitHub Token | ✅ | fine-grained, 只授权本仓库, Contents: Read and write |
| Facebook Cookie | 可选 | 含 `c_user`、`xs`。不填只能修封面图; 填了才能拿完整图集 |

## 注意
- **推荐 Workers 付费版**: 免费版每次调用只有 50 个子请求(`PLAN=free` 时每轮只处理 5 个商品)。
- 每轮只处理一批商品(默认 40), 其余下一轮(默认每 6 小时)继续; 也可 `curl -N <url>/run` 手动触发。
- 默认 `MARK_UNAVAILABLE=gone`: 只有确认商品页 404/已删除才写下架图, 抓取失败只重试, 不会因为被 Facebook 拦截而误下架。设为 `always` 与本地版一致。
- 不会重排 `index.html` 卡片顺序(下架商品排最后是本地保存时才做的)。
- 本地测试: `node cloudflare/test.mjs` (mock GitHub / fbcdn / Browser Rendering)。
