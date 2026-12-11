import http from 'node:http';
import { AddressInfo } from 'node:net';
import { test, expect, Page, BrowserContext, Dialog } from '@playwright/test';
import { accounts } from '../support/accounts';

// 来源：QA-auth-004-admin（CICD-DEMO-CONTEXT），需求 REQ-004 auth-004-admin，接口 API-auth-004-admin。
// 预期只取自文档；定位方式取自前端 CICD-DEMO-WEB 的 data-testid；路由见 ROLES.md：/login、/owner/home、/cso/home、/sub/home，
// REQ-002 页面：/owner/defects/new、/owner/defects/:id、/owner/defects/:id/edit；REQ-003 缺陷列表在 /owner/home。
//
// 运行环境（环境变量）：
// - WEB_BASE_URL：被测前端。WEB_MOCK=true 表示前端以 MSW mock 运行（VITE_USE_MOCK=true）。
// - TC-017、TC-018、TC-021 须连 dev 后端（显示名取自后端种子数据），WEB_MOCK=true 时跳过。
// - TC-022 用 page.route 拦截 GET /auth/me；MSW 的 Service Worker 处理的请求不经过 page.route，故 WEB_MOCK=true 时跳过，
//   在联调模式前端（VITE_USE_MOCK=false）上运行，接口全部拦截，不依赖后端数据。
// - TC-016 须用构建产物（vite build + vite preview），地址放 WEB_BUILD_URL；未设置时跳过。
//   TC016_BROWSER 选浏览器（chromium 默认 / chrome / firefox / webkit），按浏览器分别执行并记录。
//   pageshow.persisted 不为真（未从往返缓存恢复）时记为 BLOCKED（以 skip 体现），不记为通过。
const WEB_MOCK = process.env.WEB_MOCK === 'true';
const WEB_BUILD_URL = process.env.WEB_BUILD_URL;
// TC-016 使用的浏览器：chromium（默认，Playwright 自带）、chrome（本机安装的 Google Chrome）、firefox、webkit
const TC016_BROWSER = (process.env.TC016_BROWSER ?? 'chromium') as 'chromium' | 'chrome' | 'firefox' | 'webkit';
const TC016_CHROMIUM = TC016_BROWSER === 'chromium' || TC016_BROWSER === 'chrome';
// TC-016「系统外地址」的主机：127.0.0.1（默认，与 localhost 上的被测前端跨站）或 localhost（另一端口，同站不同源）。
// Chromium 对跨站离开且在 pagehide 中改写历史记录的页面不放入往返缓存，同站时会放入；两种都属于系统外地址，分别执行。
const TC016_OUTSIDE_HOST = process.env.TC016_OUTSIDE_HOST ?? '127.0.0.1';
const NEEDS_BACKEND = 'WEB_MOCK=true：显示名须取自 dev 后端种子数据，不用前端 mock 的名字（QA-auth-004-admin 覆盖检查）';

type Account = { account: string; password: string };
type Role = 'owner' | 'cso' | 'sub';
const HOME: Record<Role, string> = { owner: '/owner/home', cso: '/cso/home', sub: '/sub/home' };
const LOGIN_RE = /\/login(\?.*)?$/;
const t = (page: Page, id: string) => page.getByTestId(id);

// ---------- 系统外页面：本机临时 HTTP 服务（与被测前端不同源） ----------
let outside: http.Server;
let OUTSIDE_URL = '';
let OUTSIDE_PORT = 0;
test.beforeAll(async () => {
  outside = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>outside</title><p id="outside">系统外页面</p>');
  });
  await new Promise<void>((r) => outside.listen(0, r));
  OUTSIDE_PORT = (outside.address() as AddressInfo).port;
  OUTSIDE_URL = `http://127.0.0.1:${OUTSIDE_PORT}/outside`;
});
test.afterAll(async () => {
  await new Promise<void>((r) => outside.close(() => r()));
});

// ---------- 公共步骤 ----------
async function login(page: Page, a: Account, role: Role) {
  await page.goto('/login');
  await expect(t(page, 'login-form')).toBeVisible();
  await t(page, 'account').fill(a.account);
  await t(page, 'password').fill(a.password);
  await t(page, 'btn-login').click();
  await expect(page).toHaveURL(new RegExp(`${HOME[role]}$`));
  await expect(t(page, 'btn-logout')).toBeVisible();
}

/** 记录所有浏览器对话框（alert/confirm/beforeunload），并接受，避免阻塞 */
function trackDialogs(page: Page) {
  const dialogs: string[] = [];
  page.on('dialog', async (d: Dialog) => {
    dialogs.push(d.type());
    await d.accept().catch(() => {});
  });
  return dialogs;
}

/** 登录页可见，且不显示任何提示条 */
async function expectLoginNoBanner(page: Page) {
  await expect(page).toHaveURL(LOGIN_RE);
  await expect(t(page, 'login-form')).toBeVisible();
  await expect(page.locator('[data-testid^=banner-]')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(t(page, 'btn-logout')).toHaveCount(0);
}

/**
 * 记录器：本标签页开启后，每个文档的每次 DOM 变化都把页面文本与出现过的 data-testid 存入 sessionStorage，
 * 用于断言「退出后页面上出现过的文本」与「不显示页面内容」（含一闪而过的内容）。
 */
async function installRecorder(page: Page) {
  await page.addInitScript(() => {
    const snap = () => {
      if (sessionStorage.getItem('qa-rec') !== '1') return;
      const seen = JSON.parse(sessionStorage.getItem('qa-seen') || '{"texts":[],"ids":[]}');
      const text = document.body?.innerText ?? '';
      if (text && seen.texts[seen.texts.length - 1] !== text) seen.texts.push(text);
      document.querySelectorAll('[data-testid]').forEach((el) => {
        const id = el.getAttribute('data-testid')!;
        if (!seen.ids.includes(id)) seen.ids.push(id);
      });
      sessionStorage.setItem('qa-seen', JSON.stringify(seen));
    };
    new MutationObserver(snap).observe(document, { childList: true, subtree: true, characterData: true, attributes: true });
    window.addEventListener('pageshow', snap);
  });
}
const startRecording = (page: Page) =>
  page.evaluate(() => {
    sessionStorage.setItem('qa-seen', '{"texts":[],"ids":[]}');
    sessionStorage.setItem('qa-rec', '1');
  });
const recorded = (page: Page) =>
  page.evaluate(() => JSON.parse(sessionStorage.getItem('qa-seen') || '{"texts":[],"ids":[]}') as { texts: string[]; ids: string[] });

/** 从缺陷列表进入第一条缺陷详情，返回缺陷编号与描述 */
async function openFirstDetail(page: Page) {
  await page.goto('/owner/home');
  await expect(t(page, 'defect-row').first()).toBeVisible();
  await t(page, 'defect-row').first().click();
  await expect(t(page, 'defect-detail')).toBeVisible();
  return { no: (await t(page, 'd-no').innerText()).trim(), desc: (await t(page, 'd-desc').innerText()).trim() };
}

/** 进入一条可修改缺陷的修改页（列表中逐条找带「修改」的待派单缺陷） */
async function openEditPage(page: Page) {
  await page.goto('/owner/home');
  await expect(t(page, 'defect-row').first()).toBeVisible();
  const n = await t(page, 'defect-row').count();
  for (let i = 0; i < n; i++) {
    await t(page, 'defect-row').nth(i).click();
    await expect(t(page, 'defect-detail')).toBeVisible();
    if (await t(page, 'btn-edit').isVisible()) {
      await t(page, 'btn-edit').click();
      await expect(t(page, 'defect-form')).toBeVisible();
      return;
    }
    await page.goto('/owner/home');
    await expect(t(page, 'defect-row').first()).toBeVisible();
  }
  throw new Error('列表中没有可修改的缺陷，无法进入修改页');
}

/** 顶栏右侧有「退出登录」 */
async function expectLogoutOnRight(page: Page) {
  const btn = t(page, 'btn-logout');
  await expect(btn).toBeVisible();
  await expect(btn).toHaveText('退出登录');
  const bar = await t(page, 'topbar').boundingBox();
  const b = await btn.boundingBox();
  expect(bar && b).toBeTruthy();
  expect(b!.x + b!.width / 2, '「退出登录」位于顶栏右半部').toBeGreaterThan(bar!.x + bar!.width / 2);
  expect(b!.y).toBeGreaterThanOrEqual(bar!.y - 1);
  expect(b!.y + b!.height).toBeLessThanOrEqual(bar!.y + bar!.height + 1);
}

/** TC-004/005/006：点击到登录表单可见的耗时（页面内按帧检测，含登录页 GET /auth/me 401 的耗时） */
async function logoutAndMeasure(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __qaClickAt?: number };
    document.addEventListener('click', () => (w.__qaClickAt ??= performance.now()), { capture: true, once: true });
  });
  await t(page, 'btn-logout').click();
  const handle = await page.waitForFunction(
    () => {
      const w = window as unknown as { __qaClickAt?: number };
      const form = document.querySelector('[data-testid="login-form"]') as HTMLElement | null;
      if (!form || !form.offsetParent || w.__qaClickAt === undefined) return false;
      return performance.now() - w.__qaClickAt;
    },
    undefined,
    { polling: 'raf', timeout: 5000 },
  );
  return (await handle.jsonValue()) as number;
}

async function logoutCase(page: Page, a: Account, role: Role) {
  const dialogs = trackDialogs(page);
  await login(page, a, role);
  const lenBefore = await page.evaluate(() => history.length);
  const ms = await logoutAndMeasure(page);
  test.info().annotations.push({ type: 'logout-to-login-form-ms', description: ms.toFixed(0) });
  expect(ms, '从点击到登录表单可见不超过 1 秒').toBeLessThanOrEqual(1000);
  await expectLoginNoBanner(page);
  expect(await page.evaluate(() => history.length), 'history.length 不变（替换历史记录）').toBe(lenBefore);
  expect(dialogs, '不弹浏览器确认').toEqual([]);
  await expect(page.locator('.overlay')).toHaveCount(0);
}

/** TC-007/008：点「退出登录」后直接回登录页；再关闭标签页或离开时不出现 beforeunload 对话框 */
async function unsavedLogoutCase(
  context: BrowserContext,
  prepare: (page: Page) => Promise<void>,
  leave: 'close' | 'goto',
) {
  const page = await context.newPage();
  const dialogs = trackDialogs(page);
  await login(page, accounts.owner, 'owner');
  await prepare(page);
  await t(page, 'btn-logout').click();
  await expectLoginNoBanner(page);
  await expect(t(page, 'm-leave'), '不出现站内「未提交的内容将丢失」').toHaveCount(0);
  await expect(page.getByText('未提交的内容将丢失')).toHaveCount(0);
  if (leave === 'close') {
    const closed = new Promise<void>((r) => page.once('close', () => r()));
    await page.close({ runBeforeUnload: true });
    await closed;
  } else {
    await page.goto(OUTSIDE_URL);
    await expect(page.locator('#outside')).toBeVisible();
    await page.close();
  }
  expect(dialogs, `${leave === 'close' ? '关闭标签页' : '离开到系统外地址'}时不出现 beforeunload 对话框`).toEqual([]);
}

// ---------- AC-001 ----------
test.describe('REQ-004 顶栏「退出登录」入口（AC-001）', () => {
  test('TC-001 屋主首页、提交缺陷页、缺陷修改页、缺陷列表页、缺陷详情页顶栏右侧都有「退出登录」', async ({ page }) => {
    await login(page, accounts.owner, 'owner');
    // 屋主首页
    await page.goto('/owner/home');
    await expect(t(page, 'home-owner')).toBeVisible();
    await expectLogoutOnRight(page);
    // 提交缺陷页
    await page.goto('/owner/defects/new');
    await expect(t(page, 'defect-form-page')).toBeVisible();
    await expectLogoutOnRight(page);
    // 缺陷列表页（REQ-003：列表在 /owner/home）
    await page.goto('/owner/home');
    await expect(t(page, 'defect-table')).toBeVisible();
    await expectLogoutOnRight(page);
    // 缺陷详情页
    await openFirstDetail(page);
    await expectLogoutOnRight(page);
    // 缺陷修改页
    await openEditPage(page);
    await expectLogoutOnRight(page);
  });

  test('TC-002 CSO、分包首页（占位页）顶栏右侧都有「退出登录」', async ({ browser }) => {
    for (const [a, role] of [
      [accounts.cso, 'cso'],
      [accounts.sub, 'sub'],
    ] as const) {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      await login(page, a, role);
      await expect(t(page, `home-${role === 'cso' ? 'cso' : 'subcontractor'}`)).toBeVisible();
      await expectLogoutOnRight(page);
      await ctx.close();
    }
  });

  test('TC-003 无登录态打开登录页：不显示「退出登录」', async ({ page }) => {
    await page.goto('/login');
    await expect(t(page, 'login-form')).toBeVisible();
    await expect(t(page, 'btn-logout')).toHaveCount(0);
    await expect(page.getByText('退出登录')).toHaveCount(0);
  });
});

// ---------- AC-002 ----------
test.describe('REQ-004 点「退出登录」（AC-002）', () => {
  test('TC-004 屋主退出：不确认，1 秒内到登录页，替换历史记录，无提示', async ({ page }) => {
    await logoutCase(page, accounts.owner, 'owner');
  });

  test('TC-005 CSO 退出：同 TC-004', async ({ page }) => {
    await logoutCase(page, accounts.cso, 'cso');
  });

  test('TC-006 分包退出：同 TC-004', async ({ page }) => {
    await logoutCase(page, accounts.sub, 'sub');
  });

  test('TC-007 提交缺陷页有未填完内容时退出：无站内确认，关闭或离开时无 beforeunload 对话框', async ({ context }) => {
    const prepare = async (page: Page) => {
      await page.goto('/owner/defects/new');
      await expect(t(page, 'defect-form')).toBeVisible();
      await t(page, 'description').fill('QA REQ-004：未提交的描述');
    };
    await unsavedLogoutCase(context, prepare, 'close');
    await unsavedLogoutCase(context, prepare, 'goto');
  });

  test('TC-008 缺陷修改页有改动时退出：同 TC-007', async ({ context }) => {
    const prepare = async (page: Page) => {
      await openEditPage(page);
      await t(page, 'description').fill('QA REQ-004：未保存的修改');
    };
    await unsavedLogoutCase(context, prepare, 'close');
    await unsavedLogoutCase(context, prepare, 'goto');
  });
});

// ---------- AC-003 ----------
test.describe('REQ-004 退出后本机无令牌、地址栏打开回登录页（AC-003）', () => {
  test('TC-009 退出只移除 token，其他本机数据保留', async ({ page }) => {
    await login(page, accounts.owner, 'owner');
    await page.evaluate(() => localStorage.setItem('qa-marker', '1'));
    await t(page, 'btn-logout').click();
    await expectLoginNoBanner(page);
    const ls = await page.evaluate(() => ({ token: localStorage.getItem('token'), marker: localStorage.getItem('qa-marker') }));
    expect(ls.token).toBeNull();
    expect(ls.marker).toBe('1');
  });

  for (const [tc, a, role, path, homeId] of [
    ['TC-010', accounts.owner, 'owner', '/owner/home', 'home-owner'],
    ['TC-011', accounts.cso, 'cso', '/cso/home', 'home-cso'],
    ['TC-012', accounts.sub, 'sub', '/sub/home', 'home-subcontractor'],
  ] as const) {
    const what = { owner: '缺陷列表页', cso: 'CSO 首页', sub: '分包首页' }[role];
    test(`${tc} ${role} 退出后从地址栏打开${what}：回到登录页，不显示页面内容`, async ({ page }) => {
      await installRecorder(page);
      await login(page, a, role);
      await t(page, 'btn-logout').click();
      await expectLoginNoBanner(page);
      await startRecording(page);
      await page.goto(path);
      await expectLoginNoBanner(page);
      await expect(t(page, homeId)).toHaveCount(0);
      const seen = await recorded(page);
      for (const id of [homeId, 'topbar', 'defect-table', 'defect-row', 'home-title']) {
        expect(seen.ids, `打开 ${path} 后不应出现过 ${id}`).not.toContain(id);
      }
    });
  }
});

// ---------- AC-004 ----------
test.describe('REQ-004 退出后重新登录（AC-004）', () => {
  test('TC-013 屋主退出后重新登录进入屋主首页', async ({ page }) => {
    await login(page, accounts.owner, 'owner');
    await t(page, 'btn-logout').click();
    await expectLoginNoBanner(page);
    await login(page, accounts.owner, 'owner');
    await expect(t(page, 'home-owner')).toBeVisible();
  });

  test('TC-014 CSO 退出后重新登录进入 CSO 首页', async ({ page }) => {
    await login(page, accounts.cso, 'cso');
    await t(page, 'btn-logout').click();
    await expectLoginNoBanner(page);
    await login(page, accounts.cso, 'cso');
    await expect(t(page, 'home-cso')).toBeVisible();
  });
});

// ---------- AC-005 ----------
test.describe('REQ-004 退出后点「后退」（AC-005）', () => {
  test('TC-015 退出后后退两次：每次都在登录路由或系统外，退出后从未出现首页或详情内容', async ({ context }) => {
    const page = await context.newPage();
    await installRecorder(page);
    await login(page, accounts.owner, 'owner');
    const greeting = page.getByText(/^你好，/);
    const greetingText = (await greeting.count()) ? (await greeting.first().innerText()).trim() : '';
    const detail = await openFirstDetail(page);
    await t(page, 'btn-logout').click();
    await expectLoginNoBanner(page);
    await startRecording(page);
    const appOrigin = new URL(page.url()).origin;
    for (let i = 1; i <= 2; i++) {
      await page.goBack({ waitUntil: 'commit' }).catch(() => null);
      await page.waitForTimeout(500);
      await expect
        .poll(() => {
          const u = new URL(page.url());
          return u.origin !== appOrigin || LOGIN_RE.test(u.pathname);
        }, { message: `第 ${i} 次后退后地址为登录路由或系统外页面（实际 ${page.url()}）` })
        .toBe(true);
    }
    const seen = page.url().startsWith(appOrigin) ? await recorded(page) : { texts: [], ids: [] };
    const all = seen.texts.join('\n');
    expect(all, '退出后不出现缺陷编号').not.toContain(detail.no);
    expect(all, '退出后不出现缺陷描述').not.toContain(detail.desc);
    expect(all, '退出后不出现首页问候语').not.toMatch(/你好，/);
    if (greetingText) expect(all).not.toContain(greetingText);
    for (const id of ['home-owner', 'defect-detail', 'defect-table', 'topbar']) expect(seen.ids).not.toContain(id);
  });

  test(`TC-016 往返缓存恢复（构建产物，${TC016_BROWSER}，系统外地址 ${TC016_OUTSIDE_HOST}）：A 的 pageshow.persisted 为真，随后回登录路由，详情不可见`, async ({ playwright }) => {
    test.skip(!WEB_BUILD_URL, '未设置 WEB_BUILD_URL：TC-016 须在构建产物上运行（Vite 开发服务器的热更新连接会阻止往返缓存）');
    // channel 'chromium'（新版无头）：默认的 chromium-headless-shell 不支持往返缓存（BackForwardCacheDisabledForDelegate）
    // Firefox、WebKit 无此启动参数，按默认启动
    const browser =
      TC016_BROWSER === 'chromium' || TC016_BROWSER === 'chrome'
        ? await playwright.chromium.launch({ channel: TC016_BROWSER, ignoreDefaultArgs: ['--disable-back-forward-cache'] })
        : await playwright[TC016_BROWSER].launch();
    test.info().annotations.push({ type: 'browser', description: `${TC016_BROWSER} ${browser.version()}` });
    try {
      const context = await browser.newContext({ baseURL: WEB_BUILD_URL });
      const a = await context.newPage();
      // pageshow 记录存 sessionStorage（同一标签页同源跨文档保留），恢复后若再整页跳转到登录地址也不丢失
      await a.addInitScript(() => {
        window.addEventListener(
          'pageshow',
          (e) => {
            const list = JSON.parse(sessionStorage.getItem('qa-pageshow') || '[]') as boolean[];
            list.push(e.persisted);
            sessionStorage.setItem('qa-pageshow', JSON.stringify(list));
          },
          { capture: true },
        );
      });
      // 记录 Chromium 不使用往返缓存的原因，作为 BLOCKED 证据
      const notUsed: string[] = [];
      if (TC016_CHROMIUM) {
        const cdp = await context.newCDPSession(a);
        await cdp.send('Page.enable');
        cdp.on('Page.backForwardCacheNotUsed', (e) =>
          notUsed.push(...e.notRestoredExplanations.map((x) => `${x.type}:${x.reason}`)),
        );
      }
      await login(a, accounts.owner, 'owner');
      const detail = await openFirstDetail(a);
      // 整页加载跳到系统外地址
      test.info().annotations.push({ type: 'outside-host', description: TC016_OUTSIDE_HOST });
      await a.goto(`http://${TC016_OUTSIDE_HOST}:${OUTSIDE_PORT}/outside`);
      await expect(a.locator('#outside')).toBeVisible();

      const b = await context.newPage();
      await b.goto('/owner/home');
      await expect(t(b, 'btn-logout')).toBeVisible();
      await t(b, 'btn-logout').click();
      await expectLoginNoBanner(b);

      // 从往返缓存恢复时可能没有新的导航提交事件，超时不算错误
      await a.goBack({ waitUntil: 'commit', timeout: 5000 }).catch(() => null);
      await a.waitForTimeout(1500);
      // 从往返缓存恢复后 Playwright 的 waitForLoadState 可能一直等待，改为重试读取（恢复后可能还有整页跳转）
      let shows: boolean[] = [];
      await expect
        .poll(async () => {
          shows = await a
            .evaluate(() => JSON.parse(sessionStorage.getItem('qa-pageshow') || '[]') as boolean[])
            .catch(() => []);
          return shows.length;
        })
        .toBeGreaterThan(0);
      test.info().annotations.push({ type: 'pageshow.persisted', description: JSON.stringify(shows) });
      test.info().annotations.push({ type: 'bfcache-not-used', description: JSON.stringify(notUsed) });
      // 往返缓存恢复时，「后退」后出现一次 persisted=true 的 pageshow（之后可能还有整页跳转到登录地址的 persisted=false）
      if (!shows.includes(true)) {
        test.skip(
          true,
          `BLOCKED：页面未从往返缓存恢复（pageshow.persisted 记录 ${JSON.stringify(shows)}，原因 ${JSON.stringify(notUsed)}），本次不记为通过`,
        );
      }
      await expect(a).toHaveURL(LOGIN_RE);
      await expect(t(a, 'login-form')).toBeVisible();
      await expect(t(a, 'defect-detail')).toHaveCount(0);
      await expect(a.getByText(detail.no)).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });
});

// ---------- AC-006（dev 后端） ----------
test.describe('REQ-004 顶栏显示名与角色（AC-006，dev 后端）', () => {
  test.skip(WEB_MOCK, NEEDS_BACKEND);

  test('TC-017 屋主顶栏显示「屋主 01」「屋主」', async ({ page }) => {
    await login(page, accounts.owner, 'owner');
    await expect(t(page, 'top-name')).toHaveText('屋主 01');
    await expect(t(page, 'top-role')).toHaveText('屋主');
  });

  test('TC-021 CSO 顶栏显示「CSO 01」「CSO」', async ({ page }) => {
    await login(page, accounts.cso, 'cso');
    await expect(t(page, 'top-name')).toHaveText('CSO 01');
    await expect(t(page, 'top-role')).toHaveText('CSO');
  });

  test('TC-018 CSO 退出后分包登录：顶栏显示「分包 01」「分包」，不出现「CSO 01」', async ({ page }) => {
    await login(page, accounts.cso, 'cso');
    await expect(t(page, 'top-name')).toHaveText('CSO 01');
    await t(page, 'btn-logout').click();
    await expectLoginNoBanner(page);
    await login(page, accounts.sub, 'sub');
    await expect(t(page, 'top-name')).toHaveText('分包 01');
    await expect(t(page, 'top-role')).toHaveText('分包');
    await expect(page.getByText('CSO 01')).toHaveCount(0);
  });
});

// ---------- 边界与非功能 ----------
test.describe('REQ-004 边界与非功能（§8、§9）', () => {
  test('TC-022 GET /auth/me 返回 401、500、网络失败时的顶栏', async ({ browser, baseURL }) => {
    test.skip(WEB_MOCK, 'WEB_MOCK=true：MSW Service Worker 处理的请求不经过 page.route，须在联调模式前端运行');
    for (const kind of ['401', '500', 'network'] as const) {
      await test.step(kind, async () => {
        const ctx = await browser.newContext({ baseURL });
        const page = await ctx.newPage();
        const dialogs = trackDialogs(page);
        // 已登录：本机有令牌（接口全部拦截，令牌值不被校验）
        await page.addInitScript(() => {
          if (!sessionStorage.getItem('qa-tk')) {
            localStorage.setItem('token', 'qa-owner01-token');
            sessionStorage.setItem('qa-tk', '1');
          }
        });
        let meCalls = 0;
        await page.route(/\/auth\/me(\?.*)?$/, async (route) => {
          meCalls++;
          if (kind === '401')
            return route.fulfill({ status: 401, json: { code: 'AUTH_UNAUTHENTICATED', message: '未登录' } });
          if (kind === '500') return route.fulfill({ status: 500, body: 'Internal Server Error' });
          return route.abort('failed');
        });
        await page.route(/\/defects(\?.*)?$/, (route) =>
          route.request().method() === 'GET' ? route.fulfill({ json: { items: [], total: 0 } }) : route.fallback(),
        );
        await page.goto('/owner/home');
        // 刷新屋主首页
        await page.reload();
        await expect.poll(() => meCalls).toBeGreaterThan(0);
        if (kind === '401') {
          await expect(page).toHaveURL(LOGIN_RE);
          await expect(t(page, 'login-form')).toBeVisible();
          expect(await page.evaluate(() => localStorage.getItem('token'))).toBeNull();
        } else {
          await expect(t(page, 'home-owner')).toBeVisible();
          await page.waitForTimeout(1500);
          await expect(page).toHaveURL(/\/owner\/home$/);
          await expect(t(page, 'top-name')).toHaveCount(0);
          await expect(t(page, 'top-role')).toHaveCount(0);
          await expect(t(page, 'btn-logout')).toBeEnabled();
          await expect(page.getByRole('alert')).toHaveCount(0);
          await expect(page.locator('[data-testid^=banner-], [data-testid=toast]')).toHaveCount(0);
          expect(dialogs).toEqual([]);
          // 「退出登录」可用：点击后回登录页
          await t(page, 'btn-logout').click();
          await expectLoginNoBanner(page);
        }
        await ctx.close();
      });
    }
  });

  test('TC-019 1280px 宽度：顶栏显示名、角色与「退出登录」不折行、不溢出（可测部分；视觉另行人工确认）', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await login(page, accounts.owner, 'owner');
    await expect(t(page, 'top-name')).toBeVisible();
    for (const id of ['top-name', 'top-role', 'btn-logout']) {
      const m = await t(page, id).evaluate((el) => {
        const r = el.getBoundingClientRect();
        const lh = parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.3;
        const range = document.createRange();
        range.selectNodeContents(el);
        const lines = new Set(Array.from(range.getClientRects()).map((x) => Math.round(x.top))).size;
        return { right: r.right, sw: el.scrollWidth, cw: el.clientWidth, lines, h: r.height, lh, docW: document.documentElement.scrollWidth };
      });
      expect(m.lines, `${id} 不折行`).toBeLessThanOrEqual(1);
      expect(m.sw, `${id} 内容不溢出`).toBeLessThanOrEqual(m.cw + 1);
      expect(m.right, `${id} 不超出 1280px 视口`).toBeLessThanOrEqual(1280);
      expect(m.docW, '页面无横向溢出').toBeLessThanOrEqual(1280);
    }
  });

  test('TC-020 标签页 A 退出后，标签页 B 刷新回到登录页', async ({ context }) => {
    const a = await context.newPage();
    await login(a, accounts.owner, 'owner');
    const b = await context.newPage();
    await b.goto('/owner/home');
    await expect(t(b, 'btn-logout')).toBeVisible();
    await t(a, 'btn-logout').click();
    await expectLoginNoBanner(a);
    await b.reload();
    await expect(b).toHaveURL(LOGIN_RE);
    await expect(t(b, 'login-form')).toBeVisible();
    await expect(t(b, 'home-owner')).toHaveCount(0);
  });
});
