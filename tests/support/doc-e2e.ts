import { APIRequestContext, BrowserContext, expect, Locator, Page, Request, Route } from '@playwright/test';
import { accounts } from './accounts';
import { attachLog, Doc, DocApi, ownTitle } from './doc';
import { loginAs, t, test as base } from './e2e';

// REQ-005 E2E 公共（QA-doc-005-admin）。定位方式取自前端 CICD-DEMO-WEB 的 data-testid（WEB PR #22）；预期只取自文档。
const API_URL = (process.env.API_BASE_URL ?? 'http://localhost:8080/defect-service').replace(/\/?$/, '/');

type Account = { account: string; password: string };

export const OWNER_PAGE = '/owner/documents';
export const CSO_PAGE = '/cso/documents';

/** docs：接口封装（造数据、核对、清理）；测完下架自建文件并把请求记录附到报告 */
export const test = base.extend<{ docs: DocApi }>({
  docs: async ({ api }, use, testInfo) => {
    const docs = new DocApi(api, API_URL);
    await use(docs);
    try {
      await docs.cleanup();
    } finally {
      await attachLog(docs, testInfo);
    }
  },
});
export { expect, loginAs, t };

/** 以接口登录后打开页面 */
export async function openAs(page: Page, api: APIRequestContext, who: Account, path: string) {
  await loginAs(page, api, who);
  await page.goto(path);
}

// ---- 接口请求的识别（页面地址 /owner/documents 也以 /documents 结尾，所以带上服务前缀）----
const LIST_PATH = /\/defect-service\/documents$/;
export const isDocList = (r: Request) => r.method() === 'GET' && LIST_PATH.test(new URL(r.url()).pathname);
export const isDocUpload = (r: Request) => r.method() === 'POST' && LIST_PATH.test(new URL(r.url()).pathname);

function track(page: Page, pick: (r: Request) => boolean) {
  const hits: Request[] = [];
  page.on('request', (r) => {
    if (pick(r)) hits.push(r);
  });
  return hits;
}
export const trackDocList = (page: Page) => track(page, isDocList);
export const trackDocUpload = (page: Page) => track(page, isDocUpload);

async function routeDocs(page: Page, method: 'GET' | 'POST', handler: (route: Route) => Promise<void> | void) {
  await page.route(
    (u) => LIST_PATH.test(u.pathname),
    (route) => (route.request().method() === method ? handler(route) : route.fallback()),
  );
}
/** 只拦截列表请求（GET …/documents） */
export const routeDocList = (page: Page, handler: (route: Route) => Promise<void> | void) => routeDocs(page, 'GET', handler);
/** 只拦截上传请求（POST …/documents） */
export const routeDocUpload = (page: Page, handler: (route: Route) => Promise<void> | void) => routeDocs(page, 'POST', handler);
export const unrouteDocs = (page: Page) => page.unrouteAll({ behavior: 'ignoreErrors' });

// ---- 行与列表 ----
export const rows = (page: Page) => t(page, 'doc-row');
export const rowById = (page: Page, id: string) => page.locator(`[data-testid="doc-row"][data-document-id="${id}"]`);
export const rowByTitle = (page: Page, title: string) =>
  rows(page).filter({ has: page.getByTestId('btn-open-title').getByText(title, { exact: true }) });

/** 屋主页按关键字搜索（输入后点「搜索」），等列表请求返回 */
export async function ownerSearch(page: Page, keyword: string, how: 'click' | 'enter' = 'click') {
  await t(page, 'keyword').fill(keyword);
  const done = page.waitForResponse((r) => isDocList(r.request()));
  if (how === 'enter') await t(page, 'keyword').press('Enter');
  else await t(page, 'btn-search').click();
  await done;
}

/**
 * 管理页没有搜索：按接口里的位置算出文件所在页并打开（每页 20 条）。
 * 并行执行时别的用例会继续上传，文件可能被挤到后一页，所以向后多找两页。
 */
export async function gotoCsoRow(page: Page, docs: DocApi, id: string): Promise<Locator> {
  const all = await docs.listAll(accounts.cso);
  const index = all.findIndex((d) => d.documentId === id);
  expect(index, `文件 ${id} 应在管理列表中`).toBeGreaterThanOrEqual(0);
  const first = Math.floor(index / 20) + 1;
  for (let pageNo = first; pageNo <= first + 2; pageNo++) {
    await page.goto(pageNo > 1 ? `${CSO_PAGE}?page=${pageNo}` : CSO_PAGE);
    await expect(t(page, 'cso-table').or(t(page, 'cso-list-empty'))).toBeVisible();
    if ((await rowById(page, id).count()) > 0) return rowById(page, id);
  }
  throw new Error(`管理页第 ${first} 至 ${first + 2} 页都找不到文件 ${id}`);
}

// ---- 打开文件（新标签页）----
const CONTENT_URL = /\/documents\/[^/]+\/content\?/;

/**
 * 执行会打开文件的操作，返回新标签页与文件响应。
 * 浏览器的 PDF 查看器会消费响应体，正文用返回的签名地址另行请求（不带登录态）来核对。
 */
export async function openFile(page: Page, action: () => Promise<void>) {
  const context: BrowserContext = page.context();
  const responded = context.waitForEvent('response', { predicate: (r) => CONTENT_URL.test(r.url()), timeout: 15_000 });
  const [popup] = await Promise.all([page.waitForEvent('popup'), action()]);
  const response = await responded;
  return { popup, status: response.status(), headers: response.headers(), url: response.url() };
}

/** 用签名地址取文件内容（不带 Authorization） */
export async function fetchSigned(api: APIRequestContext, url: string) {
  const res = await api.get(url, { headers: { Accept: '*/*' } });
  return { status: res.status(), body: await res.body() };
}

// ---- 上传弹窗 ----
export async function openUploadDialog(page: Page) {
  await expect(t(page, 'cso-table').or(t(page, 'cso-list-empty'))).toBeVisible();
  await t(page, 'btn-upload').click();
  await expect(t(page, 'm-upload')).toBeVisible();
}

/** 经页面上传的自建文件标题；登记到 docs，测完下架 */
export function uiTitle(docs: DocApi, tc: string) {
  const title = ownTitle(tc);
  docs.adopted.push(title);
  return title;
}

/** 页面无横向滚动条 */
export async function expectNoHorizontalScroll(page: Page, where: string) {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth, `${where}：无横向滚动条`).toBeLessThanOrEqual(clientWidth);
}

/** DD/MM/YYYY HH:mm → 可比较的数值 */
export function sgCellTime(text: string) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})$/.exec(text.trim());
  if (!m) throw new Error(`时间格式应为 DD/MM/YYYY HH:mm，实际「${text}」`);
  return Number(`${m[3]}${m[2]}${m[1]}${m[4]}${m[5]}`);
}

export type { Doc };
export { accounts };
