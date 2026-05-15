# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 常用命令

```bash
pnpm install                 # 安装依赖（仓库使用 pnpm-lock.yaml；npm install 也可）
npm start                    # 启动 dashboard HTTP 服务（src/dashboard.js，默认 :3000）
npm run hosted-checkout      # 只跑 Stripe hosted checkout 流程（src/hosted-checkout.js）
npm run custom-checkout      # 只跑 chatgpt.com 内嵌 checkout 流程（src/custom-checkout.js）
npm run watch:cdp            # 监听 CDP 浏览器，按 JSON 行打印页面/iframe/URL 变化
docker compose up --build    # 起 cloakbrowser-manager + dashboard 组合（compose.yaml）
```

仓库没有测试套件、没有 linter、没有构建步骤——纯 ESM 的 Node 22 项目，源码直接运行。`goclient/` 目录存在但为空。

`.env` 由 `src/lib/env.js` 加载，关键变量（参考 `.env.example`）：
- `CLOAK_MANAGER_URL`——cloakbrowser-manager 的根地址（默认 `http://127.0.0.1:8180`）
- `PROFILE_ID`——当 `CDP_URL` 留空时，dashboard 会拼出 `${CLOAK_MANAGER_URL}/api/profiles/${PROFILE_ID}/cdp`
- `CDP_URL`——完整 CDP 端点；如果填了就覆盖上面的派生值。dashboard 会探测多个候选主机名（`manager:8080`、解析后的 `host.docker.internal` / `host.orb.internal` IP），保证同一份配置在宿主机和 dashboard 容器里都能连通
- `DASHBOARD_HOST` / `DASHBOARD_PORT`——dashboard 监听地址

直接跑 `hosted-checkout` / `custom-checkout` / `watch:cdp` 时，除以上变量外还会读取 `MOCK_*`（卡 / 账单）以及 `SUBMIT_PAYMENT`、`WAIT_FOR_MANUAL_ACTION`、`USE_ISOLATED_CONTEXT`、`CLOSE_PAGES_ON_FINISH`、`SCREENSHOTS`、`SCREENSHOT_DIR`、`SESSION_JSON`。

## 架构

本项目是一个 Playwright 自动化壳子，用于驱动 **CloakBrowser** 反检测 profile 完成 ChatGPT 订阅购买。它**从不**自己启动浏览器——始终通过 **`chromium.connectOverCDP`** 接到 manager 提供的某个 profile 上。整体分三层：

1. **Manager（外部）**——`cloakhq/cloakbrowser-manager` 镜像（由 `compose.yaml` 起）。对每个 profile 暴露一个 CDP 端点 `/api/profiles/{id}/cdp`，并提供 profile 列表 `/api/profiles`。本仓库把它当作黑盒来用。
2. **Dashboard（`src/dashboard.js`）**——单文件 Node `http` 服务，内嵌 HTML UI（见 `pageHtml()`）、SSE 事件通道（`/api/jobs/:id/events`）、以及 OpenAI 账号管理 API（`/api/account/{refresh,generate,status,invoices,cancel,renew,debug,probe}`）。同一时刻只允许一个 job 运行（`hasActiveJob()`）。
3. **Checkout runner**——由 SKU 在 `runJob()` 内分流，两条流程：
   - **`isProlite(sku)` → `src/custom-checkout.js`**（`runChatgptCheckout`）：驱动 `chatgpt.com/checkout/openai_llc/...` 下的内嵌 checkout，其中嵌套了 Stripe iframe。用于 `5x` / `prolite`。
   - **其它 SKU → `src/hosted-checkout.js`**（`runHostedCheckoutOnPage`）：`runHostedCheckoutInSameTab()` 先在 chatgpt.com 页面里通过 `page.evaluate(fetch …)` 调用 `/backend-api/payments/checkout` 生成 hosted URL，然后把同一标签页跳到返回的 `pay.openai.com` / Stripe 页继续填表。

两条 runner 共用 `src/lib/cdp.js` 里的 CDP 生命周期管理：
- `createAutomationContext(browser, useIsolatedContext)`——隔离模式下新开一个 `browser.newContext()`；共享模式下复用 `browser.contexts()[0]`（与用户正常浏览共享）。
- `cleanupCdpContext(...)`——隔离模式直接关掉整个 context；共享模式调用 `clearCheckoutCookies`（清理 chatgpt / pay.openai / checkout.stripe / js.stripe / m.stripe）和 `closeCheckoutPages`（按 `isCheckoutPageUrl` 匹配）。当 `closePagesOnFinish: false` 时会跳过清理，方便人工查看结果。
- `maximizePageWindow`——通过 CDP 的 `Browser.setWindowBounds` 把 CloakBrowser 默认开出的小窗口最大化。

### SKU → 支付策略映射

`dashboard.js` 里的 `paymentStrategy` 和 `skuPresets` 编码了整个产品的核心——区域定价套利：
- `plus` / `20x`（`pro`）→ PH/PHP
- `5x` / `prolite` → EG/EGP
- `go` → IN/INR
- `team` → US/USD

`skuPresets` 记录了发给 `/backend-api/payments/checkout` 的精确 `plan_name`（`chatgptplusplan`、`chatgptpro`、`chatgptprolite`、`chatgptgoplan`）。新增 SKU 时必须同步改这两张表，并在 `isProlite()` 里决定走哪条 runner。

### Session、Token 与脱敏

Session 输入必须是 JSON（`parseSessionInput` 解析）。`src/lib/session.js` 负责抽取：
- `accessToken` 来自 `session.accessToken`；
- `__Secure-next-auth.session-token` cookie 值，可能在 `session.sessionToken` / `session.cookies[]` / `session.storageState.cookies[]` 任一位置；
- 过期时间来自 `session.expires`，缺省 +7 天。

`maybeInjectSessionCookie` 按"越来越底层"的顺序尝试四种注入方式（Playwright `addCookies` 带 `url`、带 `domain`、CDP `Network.setCookie`、最后兜底 `document.cookie`），即便底层 CloakBrowser profile 本身未登录，也能让 chatgpt.com 页面进入登录态。

**所有**经过 `push(job, ...)` 的日志（以及大部分错误信息）都会过一遍 `src/lib/redact.js` 的 `redact()` / `redactObject()`：擦掉 Bearer token、JWT、session cookie、Stripe `cs_live_*` / `cs_test_*`、`pk_live_*`、卡号、`openai_llc/<id>` 路径段等等。新加日志或新增任何可能含密字段时，**改 `redact.js`** 而不是在调用处特判。

### 账号管理 API

`/api/account/*` 一族（`refreshAccessToken`、`generatePaymentLink`、`accountStatus`、`accountInvoices`、`accountSubscriptionToggle`、`accountDebug`、`accountProbe`）直接拿 `Bearer` token 调 OpenAI，不走浏览器。它们复用了 runner 路径中的 `extractHostedCheckoutUrl` 和 `paymentStrategy` 表，并编码了一些历史经验：账户状态可能出现在 `accounts[]` / `accounts.default` / `user.account` / `account` 任一位置（见 `findAccountAndEntitlement`）；状态/账单/订阅端点需要按顺序探测多个 URL 才能命中可用的那一个（见 `accountStatusUrls`、`invoiceEndpoints`、`accountProbe` 里的 URL 列表）。不要在没跨套餐类型和老/新账号测过的前提下把它们简化成单一端点。

### Job 生命周期与 SSE

流程：`createJob → runJob → finishJob`。日志挂在 job 上（`job.logs`，上限 1500 条），通过 `attachEvents` 推给 SSE 客户端。`cancelJob` 是**有意**的 no-op（返回 409）——底层 Playwright 调用无法安全中断，假装能取消只会把浏览器留在半完成状态。

## 约定

- 全 ESM（`"type": "module"`）；`src/` 下用 `.js`，`scripts/` 下零散脚本用 `.mjs`。
- 不引入外部 HTTP 框架——`dashboard.js` 是手写的 `node:http`，HTML/CSS/JS 直接在 `pageHtml()` 里 inline。新增路由就往同一段 `if (req.method === ... && url.pathname === ...)` 链里加。
- 优先扩展 `src/lib/*` 而不是在 runner 文件里写新 helper；两条 runner 都从同一个 `lib/` import。
- UI 和日志的中英文混用是有意的——面向操作者的文案（按钮、提示、套餐描述）用中文；内部 `status` / `warn` / `error` 日志行用英文。保持这种分工。
