import { Dialog, Page, Route } from '@playwright/test';
import { buildPdf, writeLargeFixture } from '../fixtures/doc/generate';
import { createDoc, DocApi, fixture, isPdf, MSG, ownTitle, SEED_KEYWORD } from '../support/doc';
import {
  accounts, CSO_PAGE, expect, expectNoHorizontalScroll, fetchSigned, gotoCsoRow, isDocList, isDocUpload, loginAs, openAs, openFile,
  openUploadDialog, OWNER_PAGE, ownerSearch, routeDocList, routeDocUpload, rowById, rowByTitle, rows, sgCellTime, t, test,
  trackDocList, trackDocUpload, uiTitle, unrouteDocs,
} from '../support/doc-e2e';

// 来源：QA-doc-005-admin / API-doc-005-admin / REQ-005（CICD-DEMO-CONTEXT main @ f9123e5）。预期只取自文档；
// 定位方式取自前端 CICD-DEMO-WEB（PR #22）的 data-testid 与路由 /owner/documents、/cso/documents。
// 接口层用例见 tests/api/doc-005-admin.spec.ts；TC-058、TC-073 的接口部分在那里，页面部分在这里。
//
// 运行环境：
// - 前端须以联调模式运行（VITE_USE_MOCK=false）并连 dev 后端：本需求涉及真实上传与下载，且 page.route 拦不到
//   MSW Service Worker 处理的请求（QA 文档「测试手段」）。
// - 用完整的 Chromium（channel: 'chromium'）：headless shell 没有 PDF 查看器，打开文件会变成下载。
// - 标 @slow 的用例各耗时 60 秒以上（TC-024 挂起分支、TC-083）：`--grep @slow` 单独执行，`--grep-invert @slow` 排除。
// - 只跑本文件：`npx playwright test --project=e2e-chromium --no-deps tests/e2e/doc-005-admin.spec.ts`。
//   不加 --no-deps 时，e2e-chromium 依赖的 api 项目会把全部需求的接口用例一起执行。
// - 种子文件（标题以 QA种子 开头）只读；自建文件标题为 QA-<用例号>-<唯一串>，测完下架。
// - 管理页没有搜索，且文件不删除：管理页上的断言只针对自建文件所在的行，不依赖全量位置。
test.use({ channel: 'chromium', viewport: { width: 1280, height: 800 } });

const { cso, cso02, owner, sub, expired, unbound } = accounts;
const okPdf = fixture('ok.pdf');
const asFile = (name: string, mimeType = 'application/pdf') => {
  const f = fixture(name, mimeType);
  return { name: f.name, mimeType: f.mimeType, buffer: f.buffer };
};
const chars = (n: number, c = '题') => c.repeat(n);
const codePoints = (s: string) => Array.from(s).length;
const hang = () => new Promise<void>(() => {});
const seedListUrl = (pageNo = 1) =>
  `${OWNER_PAGE}?keyword=${encodeURIComponent(SEED_KEYWORD)}${pageNo > 1 ? `&page=${pageNo}` : ''}`;

function trackDialogs(page: Page) {
  const seen: string[] = [];
  page.on('dialog', async (d: Dialog) => {
    seen.push(`${d.type()}:${d.message()}`);
    await d.dismiss().catch(() => {});
  });
  return seen;
}

/** 打开管理页的上传弹窗并选好文件、填好标题与说明 */
async function prepareUpload(
  page: Page,
  o: { file?: Parameters<ReturnType<Page['getByTestId']>['setInputFiles']>[0]; title?: string; description?: string },
) {
  await openUploadDialog(page);
  if (o.file) await t(page, 'up-file').setInputFiles(o.file);
  if (o.title !== undefined) await t(page, 'up-title').fill(o.title);
  if (o.description !== undefined) await t(page, 'up-desc').fill(o.description);
}

async function expectUploadDialogKept(page: Page, o: { fileName: string; title: string; description: string }) {
  await expect(t(page, 'm-upload')).toBeVisible();
  await expect(t(page, 'up-picked')).toContainText(o.fileName);
  await expect(t(page, 'up-title')).toHaveValue(o.title);
  await expect(t(page, 'up-desc')).toHaveValue(o.description);
}

async function ownDocsByTitle(docs: DocApi, title: string) {
  return (await docs.listAll(cso, title)).filter((d) => d.title === title);
}

test.describe('REQ-005 交房文件管理页（CSO）', () => {
  // ---- AC-001 ----

  test('TC-001 CSO 侧栏有「交房文件管理」，页面标题、副标题与表头', async ({ page, api }) => {
    await openAs(page, api, cso, '/cso/home');
    await expect(t(page, 'nav-docs')).toHaveText('交房文件管理');
    await t(page, 'nav-docs').click();
    await expect(page).toHaveURL(new RegExp(`${CSO_PAGE}$`));
    await expect(t(page, 'page-title')).toHaveText('交房文件管理');
    await expect(t(page, 'page-subtitle')).toHaveText('上传后立即对所有屋主可见；下架后屋主看不到，且不能恢复。');
    await expect(t(page, 'cso-table').locator('thead th')).toHaveText(['标题', '说明', '大小', '状态', '上传人', '上传时间', '操作']);
  });

  test('TC-004 种子「QA种子 已下架」：状态「已下架」，上传人「CSO 01」，上传时间 01/01/2026 23:30', async ({ page, api, docs }) => {
    const hit = (await docs.listAll(cso, 'QA种子 已下架')).find((d) => d.title === 'QA种子 已下架');
    expect(hit, '接口层按 keyword 定位种子文件').toBeTruthy();
    await loginAs(page, api, cso);
    const row = await gotoCsoRow(page, docs, hit!.documentId);
    await expect(row.getByTestId('cell-status')).toHaveText('已下架');
    await expect(row.getByTestId('cell-uploader')).toHaveText('CSO 01');
    await expect(row.getByTestId('cell-time')).toHaveText('01/01/2026 23:30');
  });

  // ---- AC-002 ----

  test('TC-005 选择 ok.pdf：标题自动填为 ok', async ({ page, api }) => {
    await openAs(page, api, cso, CSO_PAGE);
    await prepareUpload(page, { file: asFile('ok.pdf') });
    await expect(t(page, 'up-title')).toHaveValue('ok');
  });

  test('TC-006 改标题、填说明后上传：弹窗关闭，提示「上传成功」，第 1 页出现该行；接口按标题查恰好 1 条', async ({ page, api, docs }) => {
    const title = uiTitle(docs, 'TC-006');
    await openAs(page, api, cso, CSO_PAGE);
    await prepareUpload(page, { file: asFile('ok.pdf') });
    await expect(t(page, 'up-title')).toHaveValue('ok'); // 接 TC-005
    await t(page, 'up-title').fill(title);
    await t(page, 'up-desc').fill('TC-006 说明');
    const clickedAt = Date.now();
    await t(page, 'up-submit').click();
    await expect(t(page, 'm-upload')).toBeHidden();
    await expect(t(page, 'toast')).toHaveText('上传成功');
    await expect(page).toHaveURL(new RegExp(`${CSO_PAGE}$`)); // 第 1 页
    const row = rowByTitle(page, title);
    await expect(row).toHaveCount(1);
    await expect(row.getByTestId('cell-status')).toHaveText('已发布');
    await expect(row.getByTestId('cell-uploader')).toHaveText('CSO 01');
    expect(okPdf.buffer.length).toBe(102400);
    await expect(row.getByTestId('cell-size')).toHaveText('100 KB'); // 102400 字节，需求第 9 章
    await expect(row.getByTestId('cell-desc')).toHaveText('TC-006 说明');
    const mine = await ownDocsByTitle(docs, title);
    expect(mine).toHaveLength(1);
    expect(mine[0].fileSize).toBe(okPdf.buffer.length);
    // 浏览器与服务端各自取时钟，留 2 秒余量
    expect(Date.parse(mine[0].uploadedAt)).toBeGreaterThanOrEqual(clickedAt - 2000);
  });

  // ---- AC-003 ----

  test('TC-010 不选文件、标题留空点「上传」：两处提示，没有上传请求', async ({ page, api }) => {
    await openAs(page, api, cso, CSO_PAGE);
    const uploads = trackDocUpload(page);
    await prepareUpload(page, {});
    await t(page, 'up-submit').click();
    await expect(t(page, 'e-up-file')).toHaveText(MSG.fileRequired);
    await expect(t(page, 'e-up-title')).toHaveText(MSG.titleRequired);
    await page.waitForTimeout(500);
    expect(uploads).toHaveLength(0);
  });

  test('TC-011 标题为 3 个空格：提示「请输入标题」，没有上传请求', async ({ page, api }) => {
    await openAs(page, api, cso, CSO_PAGE);
    const uploads = trackDocUpload(page);
    await prepareUpload(page, { file: asFile('ok.pdf'), title: '   ' });
    await t(page, 'up-submit').click();
    await expect(t(page, 'e-up-title')).toHaveText(MSG.titleRequired);
    await page.waitForTimeout(500);
    expect(uploads).toHaveLength(0);
  });

  test('TC-012 标题 101 个字符、说明 501 个字符：分别提示，没有上传请求', async ({ page, api }) => {
    await openAs(page, api, cso, CSO_PAGE);
    const uploads = trackDocUpload(page);
    await prepareUpload(page, { file: asFile('ok.pdf'), title: chars(101), description: chars(501, '说') });
    await t(page, 'up-submit').click();
    await expect(t(page, 'e-up-title')).toHaveText(MSG.titleTooLong);
    await expect(t(page, 'e-up-description')).toHaveText(MSG.descriptionTooLong);
    await page.waitForTimeout(500);
    expect(uploads).toHaveLength(0);
  });

  test('TC-013 标题恰好 100 个字符（含 1 个 emoji）、说明恰好 500 个字符：上传成功', async ({ page, api, docs }) => {
    const prefix = uiTitle(docs, 'TC-013');
    const title = `${prefix}🏠${chars(100 - codePoints(prefix) - 1)}`;
    expect(codePoints(title)).toBe(100);
    const description = chars(500, '说');
    await openAs(page, api, cso, CSO_PAGE);
    await prepareUpload(page, { file: asFile('ok.pdf'), title, description });
    await t(page, 'up-submit').click();
    await expect(t(page, 'm-upload')).toBeHidden();
    await expect(t(page, 'toast')).toHaveText('上传成功');
    const mine = (await docs.listAll(cso, prefix)).filter((d) => d.title === title);
    expect(mine).toHaveLength(1);
    expect(mine[0].description).toBe(description);
  });

  // ---- AC-004 ----

  test('TC-016 依次选择 fake.pdf、real-pdf.txt、empty.pdf 并点「上传」：均提示「仅支持 PDF 格式」，列表中不出现', async ({ page, api, docs }) => {
    const title = uiTitle(docs, 'TC-016');
    await openAs(page, api, cso, CSO_PAGE);
    await openUploadDialog(page);
    for (const [name, mime] of [['fake.pdf', 'application/pdf'], ['real-pdf.txt', 'text/plain'], ['empty.pdf', 'application/pdf']]) {
      await t(page, 'up-file').setInputFiles(asFile(name, mime));
      await t(page, 'up-title').fill(title);
      await t(page, 'up-submit').click();
      await expect(t(page, 'e-up-file'), name).toHaveText('仅支持 PDF 格式');
      await expect(t(page, 'm-upload')).toBeVisible();
    }
    await t(page, 'up-cancel').click();
    await page.reload();
    await expect(t(page, 'cso-table')).toBeVisible();
    await expect(rowByTitle(page, title)).toHaveCount(0);
    expect(await ownDocsByTitle(docs, title)).toEqual([]);
  });

  test('TC-017 选择 20MB + 1 字节的 PDF 并点「上传」：提示「文件不能超过 20MB」，列表中不出现', async ({ page, api, docs }) => {
    const title = uiTitle(docs, 'TC-017');
    const big = writeLargeFixture('over');
    try {
      await openAs(page, api, cso, CSO_PAGE);
      await prepareUpload(page, { file: big.file, title });
      await t(page, 'up-submit').click();
      await expect(t(page, 'e-up-file')).toHaveText('文件不能超过 20MB');
      await t(page, 'up-cancel').click();
      await page.reload();
      await expect(t(page, 'cso-table')).toBeVisible();
      await expect(rowByTitle(page, title)).toHaveCount(0);
      expect(await ownDocsByTitle(docs, title)).toEqual([]);
    } finally {
      big.cleanup();
    }
  });

  // ---- AC-005 ----

  test('TC-020 上传被延迟时连续再点 5 次：显示进度，「上传」不可点，只有 1 次上传请求', async ({ page, api, docs }) => {
    const title = uiTitle(docs, 'TC-020');
    const big = writeLargeFixture('exact');
    try {
      await openAs(page, api, cso, CSO_PAGE);
      const uploads = trackDocUpload(page);
      let held: Route | undefined;
      await routeDocUpload(page, (route) => {
        held = route; // 延迟：先不放行
      });
      await prepareUpload(page, { file: big.file, title });
      await t(page, 'up-submit').click();
      for (let i = 0; i < 5; i++) await t(page, 'up-submit').click({ force: true, timeout: 2000 });
      await expect(t(page, 'up-progress-box')).toBeVisible();
      await expect(t(page, 'up-progress')).toBeVisible();
      await expect(t(page, 'up-submit')).toBeDisabled();
      await expect.poll(() => uploads.length).toBe(1);
      await page.waitForTimeout(500);
      expect(uploads).toHaveLength(1);
      // 收尾：不让这份 20MB 真的传上去
      await held?.abort().catch(() => {});
    } finally {
      await unrouteDocs(page);
      big.cleanup();
    }
    expect(await ownDocsByTitle(docs, title)).toEqual([]);
  });

  test('TC-021 上传进行中点「取消」：弹窗关闭，提示「已取消上传」，请求被中止，刷新后搜不到该文件', async ({ page, api, docs }) => {
    const title = uiTitle(docs, 'TC-021');
    const big = writeLargeFixture('exact');
    try {
      await openAs(page, api, cso, CSO_PAGE);
      const failed: string[] = [];
      page.on('requestfailed', (r) => {
        if (isDocUpload(r)) failed.push(r.failure()?.errorText ?? '');
      });
      let held: Route | undefined;
      await routeDocUpload(page, (route) => {
        held = route;
      });
      await prepareUpload(page, { file: big.file, title });
      await t(page, 'up-submit').click();
      await expect(t(page, 'up-progress-box')).toBeVisible();
      await expect.poll(() => !!held, { message: '上传请求已发出并被拦截' }).toBe(true);
      await t(page, 'up-cancel').click();
      await expect(t(page, 'm-upload')).toBeHidden();
      await expect(t(page, 'toast')).toHaveText('已取消上传');
      await expect.poll(() => failed.length, { message: '上传请求被中止' }).toBe(1);
      expect(failed[0]).toContain('ERR_ABORTED');
      await held!.continue().catch(() => {}); // 放行被拦截的请求（已中止，放行无效）
      await unrouteDocs(page);
      await page.reload();
      await expect(t(page, 'cso-table')).toBeVisible();
      await expect(rowByTitle(page, title)).toHaveCount(0);
      expect(await ownDocsByTitle(docs, title)).toEqual([]);
    } finally {
      await unrouteDocs(page);
      big.cleanup();
    }
  });

  // ---- AC-006 ----

  test('TC-022 上传请求网络失败：提示「上传失败，请稍后重试」，弹窗仍打开，文件、标题、说明保留', async ({ page, api, docs }) => {
    const title = uiTitle(docs, 'TC-022');
    await openAs(page, api, cso, CSO_PAGE);
    await routeDocUpload(page, (route) => route.abort('failed'));
    await prepareUpload(page, { file: asFile('ok.pdf'), title, description: 'TC-022 说明' });
    await t(page, 'up-submit').click();
    await expect(t(page, 'up-fail')).toHaveText('上传失败，请稍后重试');
    await expectUploadDialogKept(page, { fileName: 'ok.pdf', title, description: 'TC-022 说明' });
    expect(await ownDocsByTitle(docs, title)).toEqual([]);
  });

  test('TC-023 失败后取消拦截再点「上传」：上传成功，文件出现在列表', async ({ page, api, docs }) => {
    const title = uiTitle(docs, 'TC-023');
    await openAs(page, api, cso, CSO_PAGE);
    await routeDocUpload(page, (route) => route.abort('failed'));
    await prepareUpload(page, { file: asFile('ok.pdf'), title, description: 'TC-023 说明' });
    await t(page, 'up-submit').click();
    await expect(t(page, 'up-fail')).toHaveText('上传失败，请稍后重试'); // 接 TC-022
    await unrouteDocs(page);
    await t(page, 'up-submit').click();
    await expect(t(page, 'm-upload')).toBeHidden();
    await expect(t(page, 'toast')).toHaveText('上传成功');
    await expect(rowByTitle(page, title)).toHaveCount(1);
    expect(await ownDocsByTitle(docs, title)).toHaveLength(1);
  });

  test('TC-024 上传返回 500（500 分支）：立即提示「上传失败，请稍后重试」，内容保留', async ({ page, api, docs }) => {
    const title = uiTitle(docs, 'TC-024');
    await openAs(page, api, cso, CSO_PAGE);
    await routeDocUpload(page, (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'INTERNAL_ERROR', message: 'x' }) }),
    );
    await prepareUpload(page, { file: asFile('ok.pdf'), title, description: 'TC-024 说明' });
    const started = Date.now();
    await t(page, 'up-submit').click();
    await expect(t(page, 'up-fail')).toHaveText('上传失败，请稍后重试');
    expect(Date.now() - started, '立即提示').toBeLessThan(5000);
    await expectUploadDialogKept(page, { fileName: 'ok.pdf', title, description: 'TC-024 说明' });
  });

  // ---- AC-007 ----

  test('TC-025 修改标题与说明并保存：提示「修改成功」，列表显示新内容；大小、上传人、上传时间不变', async ({ page, api, docs }) => {
    const doc = await createDoc(docs, 'TC-025', { description: '原说明' });
    await loginAs(page, api, cso);
    const row = await gotoCsoRow(page, docs, doc.documentId);
    const before = {
      size: await row.getByTestId('cell-size').innerText(),
      uploader: await row.getByTestId('cell-uploader').innerText(),
      time: await row.getByTestId('cell-time').innerText(),
    };
    await row.getByTestId('btn-edit').click();
    await expect(t(page, 'm-edit')).toBeVisible();
    await expect(t(page, 'm-edit-title')).toHaveText('修改文件信息');
    await expect(t(page, 'ed-hint')).toHaveText('文件本身不能替换；需要换文件时，下架后重新上传。');
    const title = ownTitle('TC-025');
    await t(page, 'ed-title').fill(title);
    await t(page, 'ed-desc').fill('新说明');
    await t(page, 'ed-save').click();
    await expect(t(page, 'toast')).toHaveText('修改成功');
    await expect(t(page, 'm-edit')).toBeHidden();
    await expect(row.getByTestId('btn-open-title')).toHaveText(title);
    await expect(row.getByTestId('cell-desc')).toHaveText('新说明');
    await expect(row.getByTestId('cell-size')).toHaveText(before.size);
    await expect(row.getByTestId('cell-uploader')).toHaveText(before.uploader);
    await expect(row.getByTestId('cell-time')).toHaveText(before.time);
    const now = (await docs.listAll(cso, title)).find((d) => d.documentId === doc.documentId);
    expect(now).toMatchObject({ title, description: '新说明', fileSize: doc.fileSize, uploadedBy: doc.uploadedBy, uploadedAt: doc.uploadedAt });
  });

  test('TC-027 修改弹窗：标题清空、标题 101 个字符、说明 501 个字符分别提示；文件信息未变', async ({ page, api, docs }) => {
    const doc = await createDoc(docs, 'TC-027', { description: '原说明' });
    await loginAs(page, api, cso);
    const row = await gotoCsoRow(page, docs, doc.documentId);
    const puts: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'PUT') puts.push(r.url());
    });
    await row.getByTestId('btn-edit').click();
    await expect(t(page, 'm-edit')).toBeVisible();

    await t(page, 'ed-title').fill('');
    await t(page, 'ed-save').click();
    await expect(t(page, 'e-ed-title')).toHaveText(MSG.titleRequired);

    await t(page, 'ed-title').fill(chars(101));
    await t(page, 'ed-save').click();
    await expect(t(page, 'e-ed-title')).toHaveText(MSG.titleTooLong);

    await t(page, 'ed-title').fill(doc.title);
    await t(page, 'ed-desc').fill(chars(501, '说'));
    await t(page, 'ed-save').click();
    await expect(t(page, 'e-ed-description')).toHaveText(MSG.descriptionTooLong);
    await expect(t(page, 'm-edit')).toBeVisible();

    await page.waitForTimeout(300);
    expect(puts, '校验不通过不发请求').toEqual([]);
    const now = (await docs.listAll(cso, doc.title)).find((d) => d.documentId === doc.documentId);
    expect(now).toMatchObject({ title: doc.title, description: '原说明', updatedAt: doc.updatedAt });
  });

  // ---- AC-008 ----

  test('TC-029 点「下架」后在确认框点「取消」：确认框标题与正文，取消后状态仍为「已发布」', async ({ page, api, docs }) => {
    const doc = await createDoc(docs, 'TC-029');
    await loginAs(page, api, cso);
    const row = await gotoCsoRow(page, docs, doc.documentId);
    await row.getByTestId('btn-takedown').click();
    const dialog = t(page, 'm-takedown');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('确认下架该文件？', { exact: true })).toBeVisible();
    await expect(dialog.getByText('下架后屋主将看不到该文件，且不能恢复。', { exact: true })).toBeVisible();
    await expect(t(page, 'm-takedown-cancel')).toHaveText('取消');
    await expect(t(page, 'm-takedown-confirm')).toHaveText('确认下架');
    await t(page, 'm-takedown-cancel').click();
    await expect(dialog).toBeHidden();
    await expect(row.getByTestId('cell-status')).toHaveText('已发布');
    expect((await ownDocsByTitle(docs, doc.title))[0].status).toBe('PUBLISHED');
  });

  test('TC-030 点「下架」并「确认下架」：提示「已下架」，该行状态变为「已下架」，不再有「修改」「下架」', async ({ page, api, docs }) => {
    const doc = await createDoc(docs, 'TC-030');
    await loginAs(page, api, cso);
    const row = await gotoCsoRow(page, docs, doc.documentId);
    await row.getByTestId('btn-takedown').click();
    await t(page, 'm-takedown-confirm').click();
    await expect(t(page, 'toast')).toHaveText('已下架');
    await expect(t(page, 'm-takedown')).toBeHidden();
    await expect(row.getByTestId('cell-status')).toHaveText('已下架');
    await expect(row.getByTestId('btn-edit')).toHaveCount(0);
    await expect(row.getByTestId('btn-takedown')).toHaveCount(0);
    await expect(row.getByTestId('cell-ops')).not.toContainText('修改');
    await expect(row.getByTestId('cell-ops')).not.toContainText('下架');
    expect((await ownDocsByTitle(docs, doc.title))[0].status).toBe('TAKEN_DOWN');
  });

  // ---- AC-009 ----

  test('TC-033 CSO 在管理页点已下架文件的标题：在新标签页打开该 PDF', async ({ page, api, docs }) => {
    const doc = await createDoc(docs, 'TC-033');
    expect((await docs.takeDown(cso, doc.documentId)).status()).toBe(200);
    await loginAs(page, api, cso);
    const row = await gotoCsoRow(page, docs, doc.documentId);
    await expect(row.getByTestId('cell-status')).toHaveText('已下架');
    const opened = await openFile(page, () => row.getByTestId('btn-open-title').click());
    expect(opened.status).toBe(200);
    expect(opened.headers['content-type']).toContain('application/pdf');
    const again = await fetchSigned(api, opened.url);
    expect(again.status).toBe(200);
    expect(Buffer.compare(again.body, okPdf.buffer), '打开的是上传的那份文件').toBe(0);
  });

  // ---- AC-019 ----

  test('TC-066 管理页列表请求网络失败：显示「加载失败，请稍后重试」与「重试」', async ({ page, api }) => {
    await loginAs(page, api, cso);
    await routeDocList(page, (route) => route.abort('failed'));
    await page.goto(CSO_PAGE);
    await expect(t(page, 'cso-list-error')).toBeVisible();
    await expect(t(page, 'list-error-text')).toHaveText('加载失败，请稍后重试');
    await expect(t(page, 'btn-cso-retry')).toHaveText('重试');
    await expect(rows(page)).toHaveCount(0);
  });

  // ---- AC-021 ----

  test('TC-069 另一位 CSO 已下架后，不刷新点「下架」并确认：提示「文件已下架」，列表重新加载，该行为「已下架」', async ({ page, api, docs }) => {
    const doc = await createDoc(docs, 'TC-069');
    await loginAs(page, api, cso);
    const row = await gotoCsoRow(page, docs, doc.documentId);
    await expect(row.getByTestId('cell-status')).toHaveText('已发布');
    expect((await docs.takeDown(cso02, doc.documentId)).status()).toBe(200);
    const lists = trackDocList(page);
    await row.getByTestId('btn-takedown').click();
    await t(page, 'm-takedown-confirm').click();
    await expect(t(page, 'toast')).toHaveText('文件已下架');
    await expect.poll(() => lists.length, { message: '列表重新加载' }).toBeGreaterThanOrEqual(1);
    await expect(row.getByTestId('cell-status')).toHaveText('已下架');
    await expect(row.getByTestId('btn-takedown')).toHaveCount(0);
  });

  test('TC-070 另一位 CSO 已下架后，不刷新点「修改」改标题保存：提示「文件已下架」，列表重新加载，标题未被修改', async ({ page, api, docs }) => {
    const doc = await createDoc(docs, 'TC-070');
    await loginAs(page, api, cso);
    const row = await gotoCsoRow(page, docs, doc.documentId);
    expect((await docs.takeDown(cso02, doc.documentId)).status()).toBe(200);
    const lists = trackDocList(page);
    await row.getByTestId('btn-edit').click();
    await t(page, 'ed-title').fill(ownTitle('TC-070-changed'));
    await t(page, 'ed-save').click();
    await expect(t(page, 'toast')).toHaveText('文件已下架');
    await expect.poll(() => lists.length, { message: '列表重新加载' }).toBeGreaterThanOrEqual(1);
    await expect(row.getByTestId('cell-status')).toHaveText('已下架');
    await expect(row.getByTestId('btn-open-title')).toHaveText(doc.title);
    const now = await ownDocsByTitle(docs, doc.title);
    expect(now.map((d) => d.documentId)).toEqual([doc.documentId]);
  });

  // ---- 非功能（§9）----

  test('TC-079 大小列：1047552、1048575、1048576、9646899 字节依次显示 1023 KB、1024 KB、1.0 MB、9.2 MB', async ({ page, api }) => {
    const sizes = [1047552, 1048575, 1048576, 9646899];
    const items = sizes.map((fileSize, i) => ({
      documentId: `00000000-0000-4000-8000-00000000079${i}`,
      title: `QA-TC-079 大小 ${i + 1}`,
      description: '',
      fileSize,
      uploadedAt: `2026-03-0${4 - i}T09:00:00+08:00`,
      status: 'PUBLISHED',
      uploadedBy: 'CSO 01',
      updatedAt: `2026-03-0${4 - i}T09:00:00+08:00`,
      visibility: 'ALL_OWNERS',
    }));
    await loginAs(page, api, cso);
    await routeDocList(page, (route) => route.fulfill({ json: { items, total: items.length, pageNo: 1, pageSize: 20 } }));
    await page.goto(CSO_PAGE);
    await expect(rows(page)).toHaveCount(4);
    await expect(rows(page).getByTestId('cell-size')).toHaveText(['1023 KB', '1024 KB', '1.0 MB', '9.2 MB']);
  });
});

test.describe('REQ-005 交房文件页（屋主）', () => {
  // ---- AC-009 ----

  test('TC-031 owner01 按已下架文件的标题搜索：显示「没有找到相关文件」', async ({ page, api, docs }) => {
    const doc = await createDoc(docs, 'TC-031');
    expect((await docs.takeDown(cso, doc.documentId)).status()).toBe(200);
    await openAs(page, api, owner, OWNER_PAGE);
    await ownerSearch(page, doc.title);
    await expect(t(page, 'owner-list-empty-search')).toContainText('没有找到相关文件');
    await expect(rows(page)).toHaveCount(0);
  });

  test('TC-034 文件刚被下架，owner01 不刷新点标题：提示「文件不存在或已下架」，列表重新加载，该文件消失', async ({ page, api, docs }) => {
    const doc = await createDoc(docs, 'TC-034');
    await openAs(page, api, owner, OWNER_PAGE);
    await ownerSearch(page, doc.title);
    const row = rowById(page, doc.documentId);
    await expect(row).toBeVisible();
    expect((await docs.takeDown(cso, doc.documentId)).status()).toBe(200);
    const lists = trackDocList(page);
    await row.getByTestId('btn-open-title').click();
    await expect(t(page, 'toast')).toHaveText('文件不存在或已下架');
    await expect.poll(() => lists.length, { message: '列表重新加载' }).toBeGreaterThanOrEqual(1);
    await expect(row).toHaveCount(0);
  });

  // ---- AC-010 ----

  test('TC-035 屋主侧栏有「交房文件」，页面标题、副标题与表头；不显示状态与上传人', async ({ page, api }) => {
    await openAs(page, api, owner, '/owner/home');
    await expect(t(page, 'nav-docs')).toHaveText('交房文件');
    await t(page, 'nav-docs').click();
    await expect(page).toHaveURL(new RegExp(`${OWNER_PAGE}$`));
    await expect(t(page, 'page-title')).toHaveText('交房文件');
    await expect(t(page, 'page-subtitle')).toHaveText('开发商提供的交房相关文件，点击标题或「查看」在新标签页打开。');
    const headers = t(page, 'owner-table').locator('thead th');
    await expect(headers).toHaveText(['标题', '说明', '大小', '上传时间', '操作']);
    await expect(t(page, 'owner-table')).not.toContainText('状态');
    await expect(t(page, 'owner-table')).not.toContainText('上传人');
    await expect(t(page, 'owner-table')).not.toContainText('CSO 01');
    await expect(page.getByTestId('cell-status')).toHaveCount(0);
    await expect(page.getByTestId('cell-uploader')).toHaveCount(0);
  });

  test('TC-036 搜索 QA种子：第 1 页 20 行，「共 28 条」「第 1 / 2 页」，从新到旧；第 2 页 8 行，关键字仍在搜索框', async ({ page, api, docs }) => {
    await openAs(page, api, owner, OWNER_PAGE);
    await ownerSearch(page, SEED_KEYWORD);
    await expect(rows(page)).toHaveCount(20);
    await expect(t(page, 'owner-total')).toHaveText('共 28 条');
    await expect(t(page, 'owner-page')).toHaveText('第 1 / 2 页');
    const times1 = (await rows(page).getByTestId('cell-time').allInnerTexts()).map(sgCellTime);
    for (let i = 1; i < times1.length; i++) expect(times1[i - 1], `第 ${i} 行不早于第 ${i + 1} 行`).toBeGreaterThanOrEqual(times1[i]);
    const expected = (await docs.listAll(owner, SEED_KEYWORD)).map((d) => d.title);
    expect(await rows(page).getByTestId('btn-open-title').allInnerTexts()).toEqual(expected.slice(0, 20));

    await t(page, 'owner-next').click();
    await expect(t(page, 'owner-page')).toHaveText('第 2 / 2 页');
    await expect(rows(page)).toHaveCount(8);
    await expect(t(page, 'keyword')).toHaveValue(SEED_KEYWORD);
    await expect(t(page, 'owner-total')).toHaveText('共 28 条');
    const times2 = (await rows(page).getByTestId('cell-time').allInnerTexts()).map(sgCellTime);
    expect(times1[times1.length - 1]).toBeGreaterThanOrEqual(times2[0]);
    expect(await rows(page).getByTestId('btn-open-title').allInnerTexts()).toEqual(expected.slice(20));
  });

  test('TC-038 列表返回空（拦截）：显示「暂无交房文件」', async ({ page, api }) => {
    await loginAs(page, api, owner);
    await routeDocList(page, (route) => route.fulfill({ json: { items: [], total: 0, pageNo: 1, pageSize: 20 } }));
    await page.goto(OWNER_PAGE);
    await expect(t(page, 'owner-list-empty')).toHaveText('暂无交房文件');
    await expect(rows(page)).toHaveCount(0);
  });

  for (const [name, who] of [['owner-expired', expired], ['owner-unbound', unbound]] as const) {
    test(`TC-039 ${name} 搜索 QA种子：显示「共 28 条」，可打开文件`, async ({ page, api }) => {
      await openAs(page, api, who, OWNER_PAGE);
      await ownerSearch(page, SEED_KEYWORD);
      await expect(t(page, 'owner-total')).toHaveText('共 28 条');
      const opened = await openFile(page, () => rows(page).first().getByTestId('btn-open-title').click());
      expect(opened.status).toBe(200);
      expect(opened.headers['content-type']).toContain('application/pdf');
      expect(isPdf((await fetchSigned(api, opened.url)).body)).toBe(true);
    });
  }

  // ---- AC-012 ----

  test('TC-041 在第 2 页输入 warranty 按回车：回到第 1 页，结果含「QA种子 Warranty Terms」', async ({ page, api }) => {
    await openAs(page, api, owner, seedListUrl(2));
    await expect(t(page, 'owner-page')).toHaveText('第 2 / 2 页');
    await ownerSearch(page, 'warranty', 'enter');
    await expect(t(page, 'owner-page')).toContainText('第 1 /');
    expect(new URL(page.url()).searchParams.get('page')).toBeNull();
    await expect(rowByTitle(page, 'QA种子 Warranty Terms')).toHaveCount(1);
  });

  test('TC-042 输入 uniqueword 点「搜索」：只显示「QA种子 仅说明命中」', async ({ page, api }) => {
    await openAs(page, api, owner, seedListUrl(2));
    await ownerSearch(page, 'uniqueword');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).getByTestId('btn-open-title')).toHaveText(['QA种子 仅说明命中']);
  });

  test('TC-043 输入首尾带空格的「QA种子 列表 01」：只显示该文件；请求中的 keyword 不带首尾空格', async ({ page, api }) => {
    await openAs(page, api, owner, seedListUrl(2));
    await expect(t(page, 'owner-page')).toHaveText('第 2 / 2 页');
    const lists = trackDocList(page);
    await ownerSearch(page, '  QA种子 列表 01  ');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).getByTestId('btn-open-title')).toHaveText(['QA种子 列表 01']);
    expect(lists.length).toBeGreaterThanOrEqual(1);
    expect(new URL(lists[lists.length - 1].url()).searchParams.get('keyword')).toBe('QA种子 列表 01');
  });

  test('TC-044 搜索结果页点「清空」：搜索框为空，显示全部已发布文件，请求不带 keyword 或为空', async ({ page, api }) => {
    await openAs(page, api, owner, OWNER_PAGE);
    await ownerSearch(page, 'QA种子 列表 01');
    await expect(rows(page)).toHaveCount(1);
    const responded = page.waitForResponse((r) => isDocList(r.request()));
    await t(page, 'btn-clear-kw').click();
    const res = await responded;
    expect(new URL(res.url()).searchParams.get('keyword') ?? '').toBe('');
    await expect(t(page, 'keyword')).toHaveValue('');
    const body = (await res.json()) as { total: number; items: unknown[] };
    expect(body.total, '全部已发布文件不少于 28 份种子').toBeGreaterThanOrEqual(28);
    await expect(rows(page)).toHaveCount(body.items.length);
    await expect(t(page, 'owner-total')).toHaveText(`共 ${body.total} 条`);
  });

  // ---- AC-013 ----

  test('TC-046 分别搜索 100% 与 _v2：都只显示「QA种子 折扣 100% 说明_v2」', async ({ page, api }) => {
    await openAs(page, api, owner, OWNER_PAGE);
    for (const keyword of ['100%', '_v2']) {
      await ownerSearch(page, keyword);
      await expect(rows(page).getByTestId('btn-open-title'), keyword).toHaveText(['QA种子 折扣 100% 说明_v2']);
    }
  });

  test('TC-048 输入 51 个字符：提示且没有列表请求；输入恰好 50 个字符：正常发起搜索', async ({ page, api }) => {
    await openAs(page, api, owner, OWNER_PAGE);
    await expect(t(page, 'owner-table')).toBeVisible();
    const lists = trackDocList(page);
    await t(page, 'keyword').fill(chars(51, 'k'));
    await t(page, 'btn-search').click();
    await expect(t(page, 'e-keyword')).toHaveText(MSG.keywordTooLong);
    await page.waitForTimeout(500);
    expect(lists, '51 个字符不发请求').toHaveLength(0);

    await ownerSearch(page, chars(50, 'k'));
    expect(lists).toHaveLength(1);
    expect(new URL(lists[0].url()).searchParams.get('keyword')).toBe(chars(50, 'k'));
    await expect(t(page, 'e-keyword')).toHaveCount(0);
  });

  // ---- AC-014 ----

  test('TC-050 搜索不存在的随机串：显示「没有找到相关文件」，搜索框保留关键字；点「查看全部」后显示全部', async ({ page, api }) => {
    const keyword = `none-${ownTitle('TC-050')}`.slice(0, 50);
    await openAs(page, api, owner, OWNER_PAGE);
    await ownerSearch(page, keyword);
    await expect(t(page, 'owner-list-empty-search')).toContainText('没有找到相关文件');
    await expect(t(page, 'keyword')).toHaveValue(keyword);
    await expect(t(page, 'btn-show-all')).toHaveText('查看全部');
    const responded = page.waitForResponse((r) => isDocList(r.request()));
    await t(page, 'btn-show-all').click();
    const res = await responded;
    expect(new URL(res.url()).searchParams.get('keyword') ?? '').toBe('');
    const body = (await res.json()) as { total: number; items: unknown[] };
    expect(body.total).toBeGreaterThanOrEqual(28);
    await expect(rows(page)).toHaveCount(body.items.length);
    await expect(t(page, 'owner-total')).toHaveText(`共 ${body.total} 条`);
  });

  // ---- AC-015 ----

  test('TC-051 搜索「QA种子 列表 01」后点标题、再点「查看」：都在新标签页打开 PDF，Content-Type 为 application/pdf，正文含 QA-SEED-LIST-01', async ({ page, api }) => {
    await openAs(page, api, owner, OWNER_PAGE);
    await ownerSearch(page, 'QA种子 列表 01');
    const row = rowByTitle(page, 'QA种子 列表 01');
    await expect(row).toHaveCount(1);
    for (const testid of ['btn-open-title', 'btn-view']) {
      const opened = await openFile(page, () => row.getByTestId(testid).click());
      expect(opened.popup, testid).not.toBe(page);
      expect(opened.status, testid).toBe(200);
      expect(opened.headers['content-type'], testid).toContain('application/pdf');
      const again = await fetchSigned(api, opened.url);
      expect(again.status).toBe(200);
      expect(again.body.includes('QA-SEED-LIST-01'), `${testid}：正文含标记 QA-SEED-LIST-01`).toBe(true);
      await opened.popup.close();
    }
    await expect(row.getByTestId('btn-view')).toHaveText('查看');
  });

  // ---- AC-018 ----

  test('TC-061 标题、说明含 <script> 与 <b>：按文字显示，没有弹出对话框，页面未注入 <b> 元素', async ({ page, api }) => {
    const dialogs = trackDialogs(page);
    await openAs(page, api, owner, OWNER_PAGE);
    await ownerSearch(page, 'QA种子 <script>');
    const row = rowByTitle(page, 'QA种子 <script>alert(1)</script>');
    await expect(row).toHaveCount(1);
    await expect(row.getByTestId('btn-open-title')).toHaveText('QA种子 <script>alert(1)</script>');
    await expect(row.getByTestId('cell-desc')).toHaveText('<b>加粗</b> 🏠');
    await expect(row.locator('b')).toHaveCount(0);
    await expect(row.locator('script')).toHaveCount(0);
    await expect(t(page, 'owner-docs').locator('b')).toHaveCount(0);
    await page.waitForTimeout(300);
    expect(dialogs).toEqual([]);
  });

  test('TC-062 100 个字符的标题：单行省略，title 属性为完整标题；说明换行显示为空格；无横向滚动条', async ({ page, api }) => {
    const full = `QA种子 ${chars(95, '长')}`;
    await openAs(page, api, owner, OWNER_PAGE);
    await ownerSearch(page, '长长长');
    const row = rowByTitle(page, full);
    await expect(row).toHaveCount(1);
    const link = row.getByTestId('btn-open-title');
    await expect(row.getByTestId('cell-title')).toHaveAttribute('title', full);
    await expect(link).toHaveAttribute('title', full);
    const box = await link.evaluate((el) => {
      const cell = el.closest('td')!;
      const pick = (e: Element) => {
        const s = getComputedStyle(e);
        return { ellipsis: s.textOverflow === 'ellipsis', nowrap: s.whiteSpace === 'nowrap', clipped: e.scrollWidth > e.clientWidth, hidden: s.overflow.includes('hidden') };
      };
      const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.5;
      return { link: pick(el), cell: pick(cell), height: el.getBoundingClientRect().height, lineHeight };
    });
    const clipper = box.link.ellipsis ? box.link : box.cell;
    expect(clipper, '标题省略显示').toMatchObject({ ellipsis: true, nowrap: true, clipped: true, hidden: true });
    expect(box.height, '标题单行显示').toBeLessThan(box.lineHeight * 1.8);
    await expect(row.getByTestId('cell-desc')).toHaveText('第一行 第二行', { useInnerText: true });
    expect(await row.getByTestId('cell-desc').evaluate((el) => el.textContent)).toBe('第一行 第二行');
    await expectNoHorizontalScroll(page, '屋主页');
  });

  // ---- AC-019 ----

  test('TC-063 第 2 页带关键字时列表返回 500，点「上一页」：显示「加载失败，请稍后重试」与「重试」，搜索框仍为 QA种子', async ({ page, api }) => {
    await openAs(page, api, owner, seedListUrl(2));
    await expect(t(page, 'owner-page')).toHaveText('第 2 / 2 页');
    await routeDocList(page, (route) => route.fulfill({ status: 500, json: { code: 'INTERNAL_ERROR', message: 'x' } }));
    await t(page, 'owner-prev').click();
    await expect(t(page, 'owner-list-error')).toBeVisible();
    await expect(t(page, 'list-error-text')).toHaveText('加载失败，请稍后重试');
    await expect(t(page, 'btn-owner-retry')).toHaveText('重试');
    await expect(t(page, 'keyword')).toHaveValue(SEED_KEYWORD);
  });

  test('TC-064 加载失败后取消拦截点「重试」：重发同一请求（keyword=QA种子、pageNo=1），列表正常显示', async ({ page, api }) => {
    await openAs(page, api, owner, seedListUrl(2));
    await expect(t(page, 'owner-page')).toHaveText('第 2 / 2 页');
    await routeDocList(page, (route) => route.fulfill({ status: 500, json: { code: 'INTERNAL_ERROR', message: 'x' } }));
    await t(page, 'owner-prev').click();
    await expect(t(page, 'owner-list-error')).toBeVisible(); // 接 TC-063
    await unrouteDocs(page);
    const lists = trackDocList(page);
    await t(page, 'btn-owner-retry').click();
    await expect(rows(page)).toHaveCount(20);
    expect(lists).toHaveLength(1);
    const q = new URL(lists[0].url()).searchParams;
    expect(q.get('keyword')).toBe(SEED_KEYWORD);
    expect(q.get('pageNo')).toBe('1');
    await expect(t(page, 'owner-page')).toHaveText('第 1 / 2 页');
    await expect(t(page, 'keyword')).toHaveValue(SEED_KEYWORD);
  });

  test('TC-065 列表请求挂起：先显示加载状态，第 9 至 12 秒之间显示「加载失败，请稍后重试」', async ({ page, api }) => {
    test.setTimeout(60_000);
    await loginAs(page, api, owner);
    await routeDocList(page, hang);
    const requested = page.waitForRequest(isDocList);
    await page.goto(OWNER_PAGE);
    await requested;
    const started = Date.now();
    await expect(t(page, 'owner-list-loading')).toBeVisible();
    await page.waitForTimeout(8500);
    await expect(t(page, 'owner-list-loading'), '第 9 秒前仍在加载').toBeVisible();
    await expect(t(page, 'owner-list-error')).toHaveCount(0);
    await expect(t(page, 'list-error-text')).toHaveText('加载失败，请稍后重试', { timeout: 6000 });
    const elapsed = (Date.now() - started) / 1000;
    expect(elapsed, `提示出现在第 ${elapsed.toFixed(1)} 秒`).toBeGreaterThanOrEqual(9);
    expect(elapsed).toBeLessThanOrEqual(12);
    await unrouteDocs(page);
  });

  // ---- 边界（§8）----

  test('TC-077 浏览期间 CSO 上传新文件：10 秒内列表不自动变化；再点「搜索」后新文件出现', async ({ page, api, docs }) => {
    test.setTimeout(60_000);
    const first = await createDoc(docs, 'TC-077', { file: fixture('UPPER.PDF') });
    const marker = first.title;
    await openAs(page, api, owner, OWNER_PAGE);
    await ownerSearch(page, marker);
    await expect(rows(page)).toHaveCount(1);
    const second = await createDoc(docs, 'TC-077', { file: fixture('UPPER.PDF'), title: `${marker}-new` });
    const lists = trackDocList(page);
    await page.waitForTimeout(10_000);
    expect(lists, '10 秒内没有列表请求').toHaveLength(0);
    await expect(rows(page)).toHaveCount(1);
    await expect(rowById(page, second.documentId)).toHaveCount(0);
    await t(page, 'btn-search').click();
    await expect(rowById(page, second.documentId)).toBeVisible();
    await expect(rows(page)).toHaveCount(2);
  });
});

test.describe('REQ-005 权限、可见范围与布局', () => {
  // ---- AC-017 ----

  test('TC-056 sub01：侧栏没有交房文件入口；直接打开 /owner/documents 与 /cso/documents 不显示文件数据，显示「无权限执行此操作」', async ({ page, api }) => {
    const seenDocs: number[] = [];
    page.on('response', (r) => {
      if (isDocList(r.request())) seenDocs.push(r.status());
    });
    await openAs(page, api, sub, '/sub/home');
    await expect(t(page, 'btn-logout')).toBeVisible();
    await expect(t(page, 'nav-docs')).toHaveCount(0);
    await expect(page.getByRole('link', { name: /交房文件/ })).toHaveCount(0);
    for (const path of [OWNER_PAGE, CSO_PAGE]) {
      await page.goto(path);
      await expect(page.getByText('无权限执行此操作', { exact: true }), path).toBeVisible();
      await expect(rows(page), path).toHaveCount(0);
      await expect(page.getByText(SEED_KEYWORD), path).toHaveCount(0);
      await expect(t(page, 'nav-docs'), path).toHaveCount(0);
    }
    expect(seenDocs.filter((s) => s === 200), '没有成功取到文件列表').toEqual([]);
  });

  test('TC-058 owner01（页面部分）：侧栏没有「交房文件管理」；直接打开 /cso/documents 不显示文件数据，显示「无权限执行此操作」', async ({ page, api }) => {
    const csoShaped: string[] = [];
    page.on('response', async (r) => {
      if (isDocList(r.request()) && r.status() === 200) {
        const text = await r.text().catch(() => '');
        if (text.includes('uploadedBy')) csoShaped.push(r.url());
      }
    });
    await openAs(page, api, owner, '/owner/home');
    await expect(t(page, 'nav-docs')).toHaveText('交房文件');
    await expect(page.getByRole('link', { name: '交房文件管理' })).toHaveCount(0);
    await page.goto(CSO_PAGE);
    await expect(page.getByText('无权限执行此操作', { exact: true })).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
    await expect(page.getByText(SEED_KEYWORD)).toHaveCount(0);
    await expect(page.getByRole('link', { name: '交房文件管理' })).toHaveCount(0);
    expect(csoShaped, '屋主没有取到管理列表数据').toEqual([]);
  });

  // ---- AC-022 ----

  test('TC-073 界面（页面部分）：列表、上传弹窗、修改弹窗都没有可见范围的展示或输入项', async ({ page, api, docs }) => {
    const doc = await createDoc(docs, 'TC-073', { file: fixture('UPPER.PDF') });
    const noVisibility = async (where: string, root = page.locator('body')) => {
      const text = await root.innerText();
      for (const word of ['可见范围', '全部屋主', 'ALL_OWNERS', 'visibility']) expect(text, `${where} 不应出现「${word}」`).not.toContain(word);
    };
    // 屋主页
    await openAs(page, api, owner, OWNER_PAGE);
    await ownerSearch(page, doc.title);
    await expect(rowById(page, doc.documentId)).toBeVisible();
    await noVisibility('屋主页列表');
    // 管理页
    const csoPage = await page.context().newPage();
    await loginAs(csoPage, api, cso);
    const row = await gotoCsoRow(csoPage, docs, doc.documentId);
    await noVisibility('管理页列表', csoPage.locator('body'));
    await expect(csoPage.getByTestId('cso-table').locator('thead th')).toHaveCount(7);
    await csoPage.getByTestId('btn-upload').click();
    const upload = csoPage.getByTestId('m-upload');
    await expect(upload).toBeVisible();
    await noVisibility('上传弹窗', upload);
    await expect(upload.locator('input, select, textarea')).toHaveCount(3); // 文件、标题、说明
    await csoPage.getByTestId('up-cancel').click();
    await row.getByTestId('btn-edit').click();
    const edit = csoPage.getByTestId('m-edit');
    await expect(edit).toBeVisible();
    await noVisibility('修改弹窗', edit);
    await expect(edit.locator('input, select, textarea')).toHaveCount(2); // 标题、说明
    await csoPage.close();
  });

  // ---- 非功能（§9）----

  test('TC-080 1280px 宽度：两个页面及三个弹窗无横向滚动条', async ({ page, api, docs }, testInfo) => {
    const doc = await createDoc(docs, 'TC-080', { file: fixture('UPPER.PDF'), title: `${ownTitle('TC-080')}${chars(60)}`, description: chars(200, '说') });
    const shot = async (p: Page, name: string) => testInfo.attach(name, { body: await p.screenshot({ fullPage: true }), contentType: 'image/png' });
    expect(page.viewportSize()?.width).toBe(1280);

    await openAs(page, api, owner, seedListUrl());
    await expect(rows(page)).toHaveCount(20);
    await expectNoHorizontalScroll(page, '屋主页');
    await shot(page, 'TC-080-owner-page');

    const csoPage = await page.context().newPage();
    await loginAs(csoPage, api, cso);
    const row = await gotoCsoRow(csoPage, docs, doc.documentId);
    await expectNoHorizontalScroll(csoPage, '管理页');
    await shot(csoPage, 'TC-080-cso-page');

    await csoPage.getByTestId('btn-upload').click();
    await expect(csoPage.getByTestId('m-upload')).toBeVisible();
    await csoPage.getByTestId('up-file').setInputFiles(asFile('ok.pdf'));
    await expectNoHorizontalScroll(csoPage, '上传弹窗');
    await shot(csoPage, 'TC-080-upload-dialog');
    await csoPage.getByTestId('up-cancel').click();

    await row.getByTestId('btn-edit').click();
    await expect(csoPage.getByTestId('m-edit')).toBeVisible();
    await expectNoHorizontalScroll(csoPage, '修改弹窗');
    await shot(csoPage, 'TC-080-edit-dialog');
    await csoPage.getByTestId('ed-cancel').click();

    await row.getByTestId('btn-takedown').click();
    await expect(csoPage.getByTestId('m-takedown')).toBeVisible();
    await expectNoHorizontalScroll(csoPage, '下架确认框');
    await shot(csoPage, 'TC-080-takedown-dialog');
    await csoPage.getByTestId('m-takedown-cancel').click();
    await csoPage.close();
  });

  test.skip('TC-081 Chrome、Edge、Safari 最新两个版本走查上传、搜索、打开文件', async () => {
    // 人工用例：多浏览器走查，不纳入自动化（QA-doc-005-admin 末段）。
  });
});

// 对顺序敏感的用例串行执行（QA 文档末段）：TC-069、TC-070 只动自建文件，放在上面；TC-067 造 21 份文件，单独串行
test.describe('REQ-005 页码回退（串行）', () => {
  test.describe.configure({ mode: 'default' });

  test('TC-067 第 2 页唯一一条被下架后刷新：自动回到第 1 页，20 行、「共 20 条」，关键字保持，不显示空表', async ({ page, api, docs }) => {
    test.setTimeout(90_000);
    const marker = ownTitle('TC-067');
    const small = fixture('UPPER.PDF');
    const created = [];
    for (let i = 1; i <= 21; i++) {
      created.push(await createDoc(docs, 'TC-067', { file: small, title: `${marker} ${String(i).padStart(2, '0')}` }));
    }
    await openAs(page, api, owner, OWNER_PAGE);
    await ownerSearch(page, marker);
    await expect(t(page, 'owner-total')).toHaveText('共 21 条');
    await t(page, 'owner-next').click();
    await expect(t(page, 'owner-page')).toHaveText('第 2 / 2 页');
    await expect(rows(page)).toHaveCount(1);
    const lastId = await rows(page).first().getAttribute('data-document-id');
    expect(created.map((d) => d.documentId)).toContain(lastId);
    expect((await docs.takeDown(cso, lastId!)).status()).toBe(200);

    const emptyTableSeen = page.waitForSelector('[data-testid="owner-table"]:not(:has([data-testid="doc-row"]))', { timeout: 5000 }).then(() => true, () => false);
    await page.reload();
    await expect(t(page, 'owner-page')).toHaveText('第 1 / 1 页');
    await expect(rows(page)).toHaveCount(20);
    await expect(t(page, 'owner-total')).toHaveText('共 20 条');
    await expect(t(page, 'keyword')).toHaveValue(marker);
    expect(new URL(page.url()).searchParams.get('keyword')).toBe(marker);
    await expect(t(page, 'owner-list-empty')).toHaveCount(0);
    await expect(t(page, 'owner-list-empty-search')).toHaveCount(0);
    expect(await emptyTableSeen, '不显示空表').toBe(false);
  });
});

// 各耗时 60 秒以上，单独的慢速组（--grep @slow）
test.describe('REQ-005 上传无进度计时（慢速）', { tag: '@slow' }, () => {
  test('TC-024 上传请求挂起（挂起分支）：第 59 至 62 秒之间提示「上传失败，请稍后重试」，内容保留', async ({ page, api, docs }) => {
    test.setTimeout(150_000);
    const title = uiTitle(docs, 'TC-024');
    await openAs(page, api, cso, CSO_PAGE);
    await routeDocUpload(page, hang);
    await prepareUpload(page, { file: asFile('ok.pdf'), title, description: 'TC-024 挂起' });
    const requested = page.waitForRequest(isDocUpload);
    await t(page, 'up-submit').click();
    const started = Date.now();
    await requested;
    await page.waitForTimeout(58_000);
    await expect(t(page, 'up-fail'), '第 59 秒前不提示失败').toHaveCount(0);
    await expect(t(page, 'up-progress-box')).toBeVisible();
    await expect(t(page, 'up-fail')).toHaveText('上传失败，请稍后重试', { timeout: 8000 });
    const elapsed = (Date.now() - started) / 1000;
    expect(elapsed, `提示出现在第 ${elapsed.toFixed(1)} 秒`).toBeGreaterThanOrEqual(59);
    expect(elapsed).toBeLessThanOrEqual(62);
    await expectUploadDialogKept(page, { fileName: 'ok.pdf', title, description: 'TC-024 挂起' });
    await unrouteDocs(page);
    expect(await ownDocsByTitle(docs, title)).toEqual([]);
  });

  test('TC-083 限速上传持续有进度约 75 秒：第 60 秒不提示失败，进度继续；最终「上传成功」，文件出现在列表', async ({ page, api, docs }) => {
    test.setTimeout(240_000);
    const title = uiTitle(docs, 'TC-083');
    // 约 1.5 MB，限速 20 KB/s：总耗时约 75 秒。page.route 产生不了上传进度，用 CDP 限速
    const RATE = 20 * 1024;
    const buffer = buildPdf({ marker: 'QA-FIXTURE-TC-083', size: RATE * 75 });
    await openAs(page, api, cso, CSO_PAGE);
    await prepareUpload(page, { file: { name: 'slow.pdf', mimeType: 'application/pdf', buffer }, title, description: 'TC-083 限速' });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: RATE });
    const progress = async () => Number(await t(page, 'up-progress').getAttribute('value'));
    await t(page, 'up-submit').click();
    const started = Date.now();
    await expect(t(page, 'up-progress-box')).toBeVisible();

    await page.waitForTimeout(55_000);
    const at55 = await progress();
    await page.waitForTimeout(8_000); // 第 63 秒
    const at63 = await progress();
    await expect(t(page, 'up-fail'), '第 60 秒时不提示失败').toHaveCount(0);
    await expect(t(page, 'm-upload')).toBeVisible();
    expect(at55, '第 55 秒时仍在上传').toBeLessThan(100);
    expect(at63, `进度继续（第 55 秒 ${at55}% → 第 63 秒 ${at63}%）`).toBeGreaterThan(at55);

    await expect(t(page, 'toast')).toHaveText('上传成功', { timeout: 120_000 });
    const elapsed = (Date.now() - started) / 1000;
    expect(elapsed, `总耗时 ${elapsed.toFixed(1)} 秒，应超过 60 秒`).toBeGreaterThan(63);
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await expect(t(page, 'm-upload')).toBeHidden();
    await expect(rowByTitle(page, title)).toHaveCount(1);
    const mine = await ownDocsByTitle(docs, title);
    expect(mine).toHaveLength(1);
    expect(mine[0].fileSize).toBe(buffer.length);
  });
});
