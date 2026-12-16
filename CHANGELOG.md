# CHANGELOG

> 由 agent 在每次反馈修复发布后维护（来源：QQ 群收集表 / 问题反馈入口）。最新在上。

## 2026-12-16

### 紧急维护：公开文档被「设为公开」删目录的修复 + 磁盘/备份护栏

- **修复公开文档被同值 `visibility` 调用删掉实体目录（数据丢失）**：`migrateDoc()` 原先在
  `visibility === 'public'` 时先 `rmSync(site/d/<id>)`，再发现 `data/private/<id>` 没有源目录
  直接返回。对已公开文档再次发 `{visibility:'public'}`（批量「设为公开」会这样）→ 目录消失、
  meta 还在。12-15 的 `无限流trpg正式版3-25-2-e7e805` 和 11-17 的 `e5072a_help-4b9d17` 因此
  丢失实体（无法恢复，需上传者重传）。现在：`migrateDoc` 先确认源目录存在才做迁移；接口层
  visibility 未变化时直接返回 `unchanged: true`，不迁移不重建壳。
- **磁盘 99% 应急**：删除最旧 3 份备份（12-02/03/04）→ 释放约 4.6GB（459MB → 5.1GB）。
- **备份脚本空间护栏**：`backup.sh` 开写前按「最近一份 ×1.2 + CHM_BACKUP_MIN_FREE_BYTES」判断
  空间，不足先删最旧（至少留 1 份）；生产 wrapper 设 `CHM_BACKUP_KEEP=10`、最小余量 5GiB。
- **修复快照版 backup.sh 会漏私密文档**：原 staging 只放了 `app.db` → 漏掉 `private/` 等；
  改为 `cp -al` 硬链接整个 DATA 树后再用 SQLite 在线快照替换 `app.db`（装配前在 /tmp 做过
  临时目录实测）。
- **服务器装配**：`/root/backup.sh` 换成调用 `/root/app/.deploy-tools/backup.sh` 的 wrapper；
  实跑新备份 `chm-web-20261216-002437.tar.gz` 成功，快照 `integrity_check=ok`、`meta=67`、
  `users=69`，archive 含 `data/private/` 与 `app.db`；现 10 份 / 16.4GiB，盘 83% 用、余 6.4GB。
- **告警补盲区**：`storage-report.js` 增加磁盘 `freeBytes`（<4GiB 告警）与备份总量
  （>20GiB 告警）/count；`test-ops-tools.js` 增补磁盘余量、备份总量正反向用例；`test-auth.js`
  增补同值重复 public/private 不丢实体的回归。按 CI 流程 20 项全过。
- **未完成**：`ALERT_WEBHOOK_URL` 仍未配置（告警只写日志，无外发通知）；丢失的 2 篇文档
  本轮未恢复（备份早于上传，无可用源）。

### 上限提示 UI：上传前提示 + 导出预检自动切换

- 新增 `GET /api/config`（公开只读）：前端动态读取 `maxUploadBytes` / `exportMaxBytes` /
  `exportJsonMaxBytes` / `exportSiteMaxBytes` 等上限。上传页现在显示「单个 .chm 最大 200 MB」，
  并提醒解包后占用可能更大；「我的文档」显示页面打包 60 MB / 直接下载 150 MB 的说明。
- 上传页选文件时按 `file.size` 预检：超限文件不进列表、不发起上传，并显示实测大小；已选列表
  也显示每个文件大小。`xhr.status===413` 且响应不是 JSON（nginx 层）时，不再显示「未知错误」，
  而是提示「文件过大：超过单个 .chm 上限 200 MB」。
- 新增 `GET /api/export-preflight?ids=...`（与导出共用限流）：按解包后的目录体积返回
  `count/totalBytes/postAllowed/getAllowed/postMaxBytes/getMaxBytes`，不生成 zip。
  「我的文档」的批量导出和上传页的「打包成 zip」都先调预检：POST 超 60 MB 但 ≤150 MB 时
  **自动改走 GET 直接下载**；>150 MB 时直接提示总大小并让分批；POST 仍遇到 413 时也会兜底走 GET。
- **顺带修复一个 8-20 起潜伏的页面脚本 bug**：`1f39306` 把 `function batchExport(){` 函数头
  弄丢、`manageShare` 又少一个右花括号（花括号被后面的函数体巧合闭合成合法语法，语法检查抓不到）。
  结果「导出选中」按钮调不到函数、点「管理分享链接」还会顺带走到批量导出逻辑。
  已补回 `batchExport` 函数与 `manageShare` 的 `}`。
- 新增 `test-pages.js`：对 landing.build 生成的全部页面内联 `<script>` 做语法解析，并断言
  上限提示、`/api/config`、`/api/export-preflight`、`function batchExport(){` 等关键点存在；
  接入 `npm test` 与 GitHub Actions。本地按 CI 流程 20 项 + test-pages 全过。
- 线上验证：`/api/config` 返回 200；upload.html 动态文案显示「单个 .chm 最大 200 MB」；
  preflight 对 141.5 MiB 的《无限TRPG核心规则RM2.5新年贺岁篇》返回 postAllowed=false /
  getAllowed=true（自动 GET），对 153.6 MiB 的《无限流TRPG正式版3.25(2)》两者 false（提示分批）。

### 导出流式化：GET 不再内存拼 zip，上限 150 MiB → 4 GiB

- 新增 `src/lib/zip-stream.js`：逐文件 `createReadStream → Transform(增量 CRC) → zlib.createDeflateRaw`
  → **data descriptor**；中央目录最后写。条目数 ≥65,535 时写 **Zip64 EOCD**（站点已有 64,975 个
  文件、私有区 92,749 个文件，旧 16 位 count 马上/已经溢出）。
- 新增 `exportDocsStream` / `exportDocDirsStream` / `exportSiteStream`；`GET /api/export-docs` 与
  `/site-export.zip` 切为流式响应（chunked、无 Content-Length）。旧 `exportDocs` 等同步函数保留
  给 CLI / 单元测试。
- GET 导出支持**私有文档**（owner / EXPORT_TOKEN 校验，走 exportDocDirsStream）；抽出公共
  `buildExportDirs`；修 `ids` 非空但全部无效时 `exportDocs` 退化成「全选」、会误打包整站公开
  文档的 bug。
- 默认上限：`EXPORT_MAX_BYTES` / `EXPORT_SITE_MAX_BYTES` 150 MiB → **4 GiB**；
  `EXPORT_JSON_MAX_BYTES`（POST base64 旧路径）仍 60 MiB，仅兼容旧客户端。新增
  `MAX_CONCURRENT_STREAM_EXPORTS=2`，流式导出并发超限回 429。
- 前端：预检 `getAllowed` 后**统一走 GET 直下**（不再 POST base64），上传页 / 我的文档文案
  变成「单次导出上限 4 GB」；`fmtLimit`/`fmtSize` 支持 GB。
- 测试：新增 `test-zip-stream.js`（流式 zip 内容/CRC、exportDocsStream、exportSiteStream、
  65,536 条 Zip64、7z t 验证）；`test-auth` 增私有文档 GET 导出 owner 200 / 匿名 403；
  `package.json` 与 GitHub Actions 已接入。
- 线上验证：GET 导出 161,035,193B 的《无限流TRPG正式版3.25(2)》→ 15,204,434B zip / 3.4s /
  1579 文件；176,979,958B 的 Pathfinder → 64,386,867B / 11.9s / 2670 文件；本地 `7z t` 两包
  全 `Everything is Ok`。两次导出后进程 VmHWM 都是 529,504 kB（未观察到增长）；cgroup
  MemoryPeak 558.8→587.7MB、MemoryCurrent 升高来自页缓存。

## 2026-09-29

### 第二批：上传上限提高 + 导出 OOM 护栏（同日）

- **定位两次 OOM 的真凶**：不是上传，是**导出**。`src/lib/zip.js` 把整包 zip 在内存里拼装，
  实测峰值 RSS ≈ 输入体积 ×3~4；`POST /api/export-docs` 还要把 zip 转 base64 塞进 JSON（再翻约 4 倍）。
  9/5 与 9/27 各被内核 kill 一次（1.24GB / 1.0GB RSS），nginx 错误日志实锤 9/5 就是
  「上传页 → 打包成 zip 下载」触发的 `POST /api/export-docs`。
- **上传上限 80MB → 200MB**（`MAX_BYTES` 改为环境变量，服务器 unit 里设 200MB；同步把 nginx
  `client_max_body_size` 从 100m 提到 210m —— 原来 nginx 比应用还严，9/23 有用户传 179MB 直接被 nginx 挡回 413）。
- **上传 body 读取按 `Content-Length` 预分配单块缓冲**：旧的 `chunks[] + Buffer.concat` 有 2 倍瞬时占用。
- **导出加体积护栏**（构建 zip 之前拦，避免把服务器打爆）：`EXPORT_MAX_BYTES`(150MB，GET 直出)、
  `EXPORT_JSON_MAX_BYTES`(60MB，POST base64 路径)、`EXPORT_SITE_MAX_BYTES`(150MB，整站导出)。
  超限返回 413 并给出体积/上限/替代做法（POST 路径会提示改用 `/api/export-docs?ids=...` 直接下载；
  整站导出提示用 rsync/scp）。**要恢复「导出任意大小」需要先把 zip.js 改成流式写盘/写响应**。
- **服务器加 2GB swap**（`/swapfile` + fstab，`vm.swappiness=20`）：内存打满时先换页，不再让内核直接 kill 服务。
- **新增回归** `test-limits.js`（正向：限内上传/导出正常；反向：上传超限 + 三条导出路径全部 413 且文案带上限），
  已接入 `npm test` 与 CI（共 20 项）。

### 第一批：上传 500 修复 + 登录锁定 + 运维加固

- **修复上传功能全线 500（严重）**：9/5 的提交把 `src/lib/upload.js` 的 `convResult` 声明在 `try` 块内、却在块外引用
  （用于把 `mhtConverted` 透传给前端），导致**每一次上传都抛 `ReferenceError` 并返回 500**；
  而文档、文件、元数据其实都已写入，`catch` 还把配额回滚了 → 用户以为失败会重传（已出现重复文档），
  用量统计与实际磁盘占用漂移。本次把声明提到 `try` 之外；`test-auth.js` 的上传用例恢复通过。
- **500 响应不再回显内部异常文本**：原先返回 `服务器错误：convResult is not defined` 这类内部符号名，
  现统一为“服务器内部错误，请稍后重试”（4 处 500 出口），细节仍写服务端日志。
- **登录失败锁定三连修正式上线**（8/23 完成、一直未提交未部署）：新增 `users.last_failed_at` 滑动窗口衰减，
  修掉「锁一次永久锁死」；邮箱登录输错也累计到真实账号（原先 UPDATE 落在邮箱串上不生效）；
  `resetPassword` / `verifyEmailCode` 清空计数与锁定。`test-db.js` 新增 lock-fix 回归段。
- **运维修复**：
  - `watchdog.sh` / `alert.sh` / `backup.sh` 等脚本补可执行位（此前 cron 直接执行报 `Permission denied`，
    **健康探活自 8/19 装配起从未真正跑过**，所以 9/27 的 OOM 停机没有任何告警）；
  - 新增 `.deploy-tools/autodeploy.sh` 并装配到服务器：`flock` 串行化（旧版两个 cron 实例并发会留下
    `.git/index.lock`，把 9/5 之后的所有自动部署全部卡死）+ `github.com:22` → `ssh.github.com:443` 双通道重试；
  - 补充站点 `favicon.ico`（此前一个月 1051 次 404）。
- **回归**：`npm test` 19 项全绿（此前 GitHub Actions 自 9/5 的 `ada1e57` 起连续 failure）。

## 2026-08-21

- **注册表单体验优化**：
  - **确认密码**：注册表单新增“确认密码”输入框，两次密码不一致前端直接拦截；
  - **人机验证兜底**：验证题加载失败时显示重试按钮，多次失败后允许提交（服务端仍会校验），避免题目加载失败导致注册卡死；
  - **注册成功引导**：注册成功后提示“去登录”链接，点击自动切到登录并预填用户名。
- **注册/账号体系补强**：
  - **登录支持邮箱或用户名**：忘记用户名也能用注册邮箱登录；
  - **注册人机校验**：注册前先取一道一次性算术题（`GET /api/auth-challenge`），提交注册时服务端校验，防批量刷注册；本地测试可用 `NO_CAPTCHA=1` 关闭；
  - **重发验证邮件冷却**：`/api/resend-verification` 加 60s 冷却与 24h 令牌过期管理，防刷信；
  - **修改绑定邮箱**：登录后在「我的文档 → 账号设置」改邮箱，改后自动进入未验证状态并重发验证邮件；
  - **自助注销账号**：登录后可删除账号与全部文档，后端软删用户并清理会话/用量/文档实体；前端「我的文档」新增入口；
  - `npm test` 全绿，`test-auth-v2` 增补邮箱登录/改邮箱/注销用例，`scripts/launch-check.js` 增加 `NO_CAPTCHA` 生产检查。

## 2026-08-20

- **邮件发信修复与增强（QQ SMTP 实测通过）**：
  - 修复 SMTP 三连坑：`send` 未定义 / DATA 缺少 RFC5322 `From` 头 / 邮件已发出但 Promise 未 resolve 导致 20s 超时误报；
  - 新增 `SMTP_FROM_NAME` 发件显示名，RFC2047 编码后收件人看到「CHM 网页 \<addr\>」而非裸地址。
- **登录强制邮箱验证**：绑定真实邮箱且未验证的账号禁止登录（legacy 无邮箱账号豁免）；注册成功前端不再误报「失败」，改为提示查收验证邮件；点击邮件验证链接后自动登录并跳回首页。
- **私有文档导出 ACL 修复（安全）**：`EXPORT_TOKEN` 未配置时匿名导出私有文档不再被放行，改为 403；仅文档 owner 或显式配置 token 可导出。
- **性能优化（大文档/弱网）**：
  - `parseHhc` 线性化：7000 节点目录从约 20s 降到 17ms；
  - 阅读壳目录树惰性渲染：默认只渲染顶层，展开分支才构建子节点，7000 节点初始 DOM 仅 17 个；
  - 转私有/公开不再卡死：壳重建跳过全量索引 + 实体迁移优先 `rename` + 全站重建异步合并触发；
  - 静态文本资源 gzip 压缩 + `Cache-Control`（公开 `public,max-age=300` / 私有 `private,max-age=300`，`sw.js` 强制 `no-cache`），弱网刷新不再“卡死”。
- **PWA 离线增强**：新增 `manifest.webmanifest` + Service Worker 增强，支持基本离线访问；测试全绿。
- **用量校准**：`user_usage` 启动时按 meta + 磁盘实际占用重算，修复“已用容量”失实；`test-quota` 增补漂移回归。
- **私密文档阅读壳修复（/p/ 前缀 + URL 归一化）**：TOC/首页/正文 iframe 统一使用绝对 `/p/<id>/` 前缀，转私有/公开后均重建阅读壳，服务启动时自动修复存量私有壳；新增 `normPath` 归一化，目录高亮/上一页/下一页/进度/URL 匹配恢复；字号/排版/进度改为 iframe `load` 后再应用，移动端 A-/A 与进度按钮恢复可用。
- **移动端体验优化（第二批）**：阅读壳「返回首页」改为回到站点根（兼容 GitHub Pages 子路径/离线导出）；打开目录抽屉自动滚动到当前章节；新增 Ctrl+K / Cmd+K 聚焦全库搜索；移动端顶栏隐藏重复的页内搜索按钮；首页/浏览页文档卡片整张可点击打开。`test-site` 增加阅读壳移动端结构断言，`npm test` 全绿。
- **私有文档阅读壳修复**：TOC/首页/正文 iframe 统一使用绝对 `/p/<id>/` 前缀，避免转私后 404；公开转私有后立即重建阅读壳；服务启动时自动重建存量私有阅读壳（旧壳前缀修复）。
- **私有文档全文搜索**：「我的文档」新增“搜索我的私密文档”，仅登录 owner 可见；分享链接访问者也可通过有效分享 token 在该文档内检索；搜索结果链接直达 `/p/<id>/...`。
- **分享链接管理增强**：「我的文档」分享按钮升级为“管理分享链接”，支持设置/更新有效期、撤销、查看当前链接；过期/撤销后的 token 立即失效。
- 附带兼容：`share_expires_at` 字段自动迁移，旧库无需手动处理；`npm test` 新增 `test-share-mgmt.js`。
- **部署运维补强**：`.deploy-tools/watchdog.sh` 探活（自动重启 + 连续失败 webhook/日志告警）、启动自检与旧库缺列启动崩溃修复。

### 待确认

（暂无）