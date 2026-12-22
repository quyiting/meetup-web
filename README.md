# 约在哪 · Where to Meet（网页版）

> 朋友各自填出发位置，推荐对大家通勤都公平的聚会地点和时间。发个链接就能拉人，不用装 App。

**在线体验：https://meetup.quyitingpipo.workers.dev**

这是微信小程序版 [meetup-coordinator](https://github.com/quyiting/meetup-coordinator) 的网页版，功能对齐、界面独立设计，部署在 Cloudflare Workers + D1（免费额度内运行）。

## 怎么玩

1. **建聚会**：选类型（吃饭/看电影/喝咖啡/玩乐）、1–3 个候选日期、时长、预计人数、地点偏好、房间保留期限，拿到分享链接和 6 位聚会码
2. **朋友加入**：点链接填名字、选头像、填出发位置（搜地址 / 地图选点 / 浏览器定位）和逐天可用时间（每天最多 5 段）
3. **自动推荐**：第 2 人加入自动生成首次推荐；按三种公平目标排序——照顾最远的人 / 总时间最短 / 大家最接近，偏好和预算参与排序
4. **投票定方案**：大家投票，房主定地点和时间；成员确认参加/待定/不参加，方案变更自动清零重确认
5. **出发**：定方案后有倒计时、当天天气、一键高德导航

## 功能

- 高德真实地点（评分/人均/营业时间）+ 逐人真实路线时间校正排序，通勤对比条形图
- 地图总览：成员位置、候选地点编号徽章、到首选地点的连线
- 时间协商：按完整聚会时长算建议时段，当天自动预留通勤时间
- 账号（可选）：用户名+密码注册登录（PBKDF2 哈希），跨设备找回聚会和身份；不登录也能用，游客身份存在本机
- 参加意向、结束聚会、再约一次、退出/删除、手动提名地点（最多 8 个）
- 首页按待填写/协商中/已确定/已结束筛选；未加入的人只能看摘要，看不到成员位置
- 高德不可用时自动回退 OpenStreetMap 估算，不白屏

## 架构

```
public/index.html   单文件前端（原生 JS + Leaflet 地图）
src/index.js        Cloudflare Worker：全部 API + 推荐计算 + 高德代理
wrangler.toml       Worker / Static Assets / D1 绑定
test-live.py        线上端到端测试（24 项检查）
```

- 存储：Cloudflare D1（`rooms` 存房间 JSON + 乐观锁版本，`tokens` 只存令牌哈希，`users`/`sessions` 存账号与登录态哈希）
- 身份：游客令牌（localStorage）或账号会话；服务端只存哈希
- 坐标：存储与地图用 WGS-84，调用高德时在 Worker 内互转 GCJ-02
- 实时：6 秒轮询

## 自己部署

```bash
npm install
npx wrangler login
npx wrangler d1 create meetup-db   # 把返回的 database_id 填进 wrangler.toml
npx wrangler deploy
```

可选：接高德真实地点和路线（不接则用 OpenStreetMap 估算）。在[高德开放平台](https://lbs.amap.com/)创建 **Web 服务** 类型的 Key，然后：

```bash
npx wrangler secret put AMAP_KEY
npx wrangler secret put AMAP_SK    # Key 开了数字签名时需要
```

## 测试

```bash
python3 test-live.py   # 对线上地址跑完整流程：建房→加入→自动推荐→投票→定方案→意向→结束→删除
```
