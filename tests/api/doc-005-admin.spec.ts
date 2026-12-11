import { test as base, expect } from '@playwright/test';
import { largePdf, MB20 } from '../fixtures/doc/generate';
import {
  accounts, attachLog, createDoc, CSO_DOC_KEYS, dispositionFilename, Doc, DocApi, expectDocCode, expectDocFieldError,
  expectNoFileContent, FILE_URL_KEYS, fixture, isPdf, keysOf, MSG, OWNER_DOC_KEYS, ownTitle, PAGE_KEYS, randomUUID,
  SEED_KEYWORD, sorted,
} from '../support/doc';

// 来源：QA-doc-005-admin / API-doc-005-admin / REQ-005（CICD-DEMO-CONTEXT main @ f9123e5）。预期只取自文档。
// 覆盖 QA 标明「接口层」的用例；页面行为（含 TC-004、TC-006 的页面步骤，TC-058、TC-073 的页面部分）见
// tests/e2e/doc-005-admin.spec.ts。
// 种子文件（标题以 QA种子 开头）只读：本文件不修改、不下架它们；写操作只针对自建文件 QA-<用例号>-<唯一串>，
// 测完下架。涉及总数的断言都带关键字 QA种子。
// 签名地址的 10 分钟过期行为本期不验收（PR #17 Q1），没有对应用例（TC-055 已删除）。

const test = base.extend<{ api: DocApi }>({
  api: async ({ request, baseURL }, use, testInfo) => {
    const api = new DocApi(request, baseURL!);
    await use(api);
    try {
      await api.cleanup();
    } finally {
      await attachLog(api, testInfo);
    }
  },
});

const { cso, cso02, owner, owner02, sub } = accounts;
const chars = (n: number, c = '题') => c.repeat(n);

/** 自建文件当前在 CSO 列表中的样子（按标题查，再按 documentId 定位） */
async function findInList(api: DocApi, doc: Pick<Doc, 'documentId' | 'title'>) {
  return (await api.listAll(cso, doc.title)).find((d) => d.documentId === doc.documentId);
}

async function signedUrlOf(api: DocApi, who: typeof owner, id: string) {
  const res = await api.fileUrl(who, id);
  expect(res.status(), '取 file-url').toBe(200);
  return (await res.json()) as { url: string; expiresAt: string };
}

async function seedDoc(api: DocApi, title: string) {
  const hit = (await api.listAll(owner, title)).find((d) => d.title === title);
  expect(hit, `种子文件「${title}」应存在`).toBeTruthy();
  return hit!;
}

test.describe('REQ-005 交房文件接口', () => {
  // ---- AC-001 管理列表 ----

  test('TC-002 CSO 按 QA种子 查询：29 条含已下架，9 个字段，按上传时间倒序，列表 23 在列表 22 之前', async ({ api }) => {
    const p = await api.listPage(cso, { keyword: SEED_KEYWORD, pageSize: 100 });
    expect(p.total).toBe(29);
    expect(p.items).toHaveLength(29);
    expect(p.items.filter((d) => d.status === 'TAKEN_DOWN').map((d) => d.title)).toEqual(['QA种子 已下架']);
    for (const d of p.items) expect(keysOf(d), d.title).toEqual(expect.arrayContaining(CSO_DOC_KEYS));
    const times = p.items.map((d) => Date.parse(d.uploadedAt));
    expect(times.every((t) => !Number.isNaN(t)), 'uploadedAt 可解析').toBe(true);
    for (let i = 1; i < times.length; i++) {
      expect(times[i - 1], `第 ${i} 项与第 ${i + 1} 项的 uploadedAt 非递增`).toBeGreaterThanOrEqual(times[i]);
    }
    const titles = p.items.map((d) => d.title);
    const i23 = titles.indexOf('QA种子 列表 23');
    const i22 = titles.indexOf('QA种子 列表 22');
    expect(i23).toBeGreaterThanOrEqual(0);
    expect(i22).toBeGreaterThanOrEqual(0);
    expect(i23, '上传时间相同时后创建的在前').toBeLessThan(i22);
  });

  test('TC-003 不带参数：pageNo=1、pageSize=20，items 不超过 20 条', async ({ api }) => {
    const res = await api.list(cso);
    expect(res.status()).toBe(200);
    const p = await res.json();
    expect(p.pageNo).toBe(1);
    expect(p.pageSize).toBe(20);
    expect(Array.isArray(p.items)).toBe(true);
    expect(p.items.length).toBeLessThanOrEqual(20);
  });

  // ---- AC-002 上传 ----

  test('TC-007 上传 UPPER.PDF：200，PUBLISHED、ALL_OWNERS，fileSize 等于字节数，updatedAt 等于 uploadedAt', async ({ api }) => {
    const file = fixture('UPPER.PDF');
    const title = ownTitle('TC-007');
    const res = await api.upload(cso, { file, title });
    expect(res.status()).toBe(200);
    const doc = (await res.json()) as Doc;
    expect(doc.documentId).toBeTruthy();
    expect(doc.title).toBe(title);
    expect(doc.status).toBe('PUBLISHED');
    expect(doc.visibility).toBe('ALL_OWNERS');
    expect(doc.fileSize).toBe(file.buffer.length);
    expect(doc.updatedAt).toBe(doc.uploadedAt);
  });

  test('TC-008 上传恰好 20MB 的 PDF：200', async ({ api }) => {
    test.setTimeout(180_000);
    const buffer = largePdf('exact');
    expect(buffer.length).toBe(MB20);
    const res = await api.upload(cso, {
      file: { name: 'exact-20mb.pdf', mimeType: 'application/pdf', buffer },
      title: ownTitle('TC-008'),
    });
    expect(res.status()).toBe(200);
    expect(((await res.json()) as Doc).fileSize).toBe(MB20);
  });

  test('TC-009 相同标题、相同文件连续上传两次：都 200，documentId 不同，列表中各占一行', async ({ api }) => {
    const title = ownTitle('TC-009');
    const first = await api.upload(cso, { file: fixture('ok.pdf'), title });
    const second = await api.upload(cso, { file: fixture('ok.pdf'), title });
    expect(first.status()).toBe(200);
    expect(second.status()).toBe(200);
    const a = (await first.json()) as Doc;
    const b = (await second.json()) as Doc;
    expect(a.documentId).not.toBe(b.documentId);
    const rows = (await api.listAll(cso, title)).filter((d) => d.title === title);
    expect(sorted(rows.map((d) => d.documentId))).toEqual(sorted([a.documentId, b.documentId]));
  });

  // ---- AC-003 字段校验 ----

  test('TC-014 不带 file、标题为空、标题 101 个字符、说明 501 个字符：均 400 DOC_VALIDATION_FAILED 与对应 fieldErrors', async ({ api }) => {
    const file = fixture('ok.pdf');
    const marker = ownTitle('TC-014');
    await expectDocFieldError(await api.upload(cso, { title: marker }), 'file', MSG.fileRequired);
    await expectDocFieldError(await api.upload(cso, { file, title: '', description: marker }), 'title', MSG.titleRequired);
    await expectDocFieldError(
      await api.upload(cso, { file, title: chars(101), description: marker }),
      'title',
      MSG.titleTooLong,
    );
    await expectDocFieldError(
      await api.upload(cso, { file, title: marker, description: chars(501, '说') }),
      'description',
      MSG.descriptionTooLong,
    );
    // 被拒绝的请求不创建文件（接口 2「上传失败不创建文件」）
    expect(await api.listAll(cso, marker)).toEqual([]);
  });

  test('TC-015 标题前后各带 2 个空格：200，返回的 title 已去首尾空格', async ({ api }) => {
    const title = ownTitle('TC-015');
    const res = await api.upload(cso, { file: fixture('ok.pdf'), title: `  ${title}  ` });
    expect(res.status()).toBe(200);
    expect(((await res.json()) as Doc).title).toBe(title);
  });

  test('TC-082 标题前后各带 1 个全角空格与 1 个制表符：200，返回的 title 不含这些首尾空白', async ({ api }) => {
    const title = ownTitle('TC-082');
    const res = await api.upload(cso, { file: fixture('ok.pdf'), title: `　\t${title}\t　` });
    expect(res.status()).toBe(200);
    expect(((await res.json()) as Doc).title).toBe(title);
  });

  // ---- AC-004 文件校验 ----

  test('TC-018 上传 fake.pdf、real-pdf.txt、empty.pdf：均 400 DOC_FILE_TYPE_INVALID', async ({ api }) => {
    const marker = ownTitle('TC-018');
    await expectDocCode(await api.upload(cso, { file: fixture('fake.pdf'), title: marker }), 400, 'DOC_FILE_TYPE_INVALID');
    await expectDocCode(
      await api.upload(cso, { file: fixture('real-pdf.txt', 'text/plain'), title: marker }),
      400,
      'DOC_FILE_TYPE_INVALID',
    );
    await expectDocCode(await api.upload(cso, { file: fixture('empty.pdf'), title: marker }), 400, 'DOC_FILE_TYPE_INVALID');
    expect(await api.listAll(cso, marker)).toEqual([]);
  });

  test('TC-019 上传 20MB + 1 字节的 PDF：400 DOC_FILE_TOO_LARGE，不是 5xx', async ({ api }) => {
    test.setTimeout(180_000);
    const buffer = largePdf('over');
    expect(buffer.length).toBe(MB20 + 1);
    const marker = ownTitle('TC-019');
    const res = await api.upload(cso, { file: { name: 'over-20mb.pdf', mimeType: 'application/pdf', buffer }, title: marker });
    await expectDocCode(res, 400, 'DOC_FILE_TOO_LARGE');
    expect(await api.listAll(cso, marker)).toEqual([]);
  });

  // ---- AC-007 修改 ----

  test('TC-026 cso02 修改 cso01 上传的文件：200，uploadedBy 仍为「CSO 01」，updatedAt 晚于 uploadedAt', async ({ api }) => {
    const doc = await createDoc(api, 'TC-026', { description: '原说明' });
    expect(doc.uploadedBy).toBe('CSO 01');
    // 接 TC-025：cso01 先改一次标题与说明
    const first = await api.put(cso, doc.documentId, { title: ownTitle('TC-026'), description: '改过的说明' });
    expect(first.status()).toBe(200);
    const title = ownTitle('TC-026');
    const res = await api.put(cso02, doc.documentId, { title, description: '改过的说明' });
    expect(res.status()).toBe(200);
    const updated = (await res.json()) as Doc;
    expect(updated.title).toBe(title);
    expect(updated.uploadedBy).toBe('CSO 01');
    expect(updated.uploadedAt).toBe(doc.uploadedAt);
    expect(updated.fileSize).toBe(doc.fileSize);
    expect(Date.parse(updated.updatedAt!)).toBeGreaterThan(Date.parse(updated.uploadedAt));
  });

  test('TC-028 PUT 只传 title 不传 description：200，description 变为空字符串', async ({ api }) => {
    const doc = await createDoc(api, 'TC-028', { description: '自建文件带说明' });
    expect(doc.description).toBe('自建文件带说明');
    const res = await api.put(cso, doc.documentId, { title: doc.title });
    expect(res.status()).toBe(200);
    expect(((await res.json()) as Doc).description).toBe('');
    expect((await findInList(api, doc))?.description).toBe('');
  });

  // ---- AC-009 已下架 ----

  test('TC-032 owner01 请求已下架文件与不存在文件的 file-url：都是 404 DOC_NOT_FOUND，响应体相同', async ({ api }) => {
    const doc = await createDoc(api, 'TC-032');
    expect((await api.takeDown(cso, doc.documentId)).status()).toBe(200);
    const takenDown = await api.fileUrl(owner, doc.documentId);
    const missing = await api.fileUrl(owner, randomUUID());
    await expectDocCode(takenDown, 404, 'DOC_NOT_FOUND');
    await expectDocCode(missing, 404, 'DOC_NOT_FOUND');
    expect(await takenDown.text()).toBe(await missing.text());
  });

  // ---- AC-010 / AC-011 屋主列表 ----

  test('TC-037 owner01 按 QA种子 查询：28 条，不含已下架，每项只有五个字段', async ({ api }) => {
    const p = await api.listPage(owner, { keyword: SEED_KEYWORD, pageSize: 100 });
    expect(p.total).toBe(28);
    expect(p.items).toHaveLength(28);
    expect(p.items.map((d) => d.title)).not.toContain('QA种子 已下架');
    for (const d of p.items) expect(keysOf(d), d.title).toEqual(sorted(OWNER_DOC_KEYS));
  });

  test('TC-040 owner01 与 owner02 按 QA种子 查询：documentId 列表完全相同', async ({ api }) => {
    const [a, b] = await Promise.all([
      api.listPage(owner, { keyword: SEED_KEYWORD, pageSize: 100 }),
      api.listPage(owner02, { keyword: SEED_KEYWORD, pageSize: 100 }),
    ]);
    expect(a.items.length).toBeGreaterThan(0);
    expect(a.items.map((d) => d.documentId)).toEqual(b.items.map((d) => d.documentId));
  });

  // ---- AC-012 / AC-013 搜索 ----

  test('TC-045 keyword=「列表 01 QA种子」（词序颠倒）：200，total 为 0', async ({ api }) => {
    const p = await api.listPage(owner, { keyword: '列表 01 QA种子' });
    expect(p.total).toBe(0);
    expect(p.items).toEqual([]);
  });

  test('TC-047 keyword=% 与 keyword=_：只返回标题或说明里真有该字符的文件，不是全部', async ({ api }) => {
    const everything = await api.listPage(owner, { pageSize: 1 });
    for (const ch of ['%', '_']) {
      const first = await api.listPage(owner, { keyword: ch, pageSize: 100 });
      const hits = await api.listAll(owner, ch);
      expect(hits.length, `keyword=${ch} 应至少命中种子「折扣 100% 说明_v2」`).toBeGreaterThan(0);
      for (const d of hits) expect(`${d.title}\n${d.description}`, `keyword=${ch} 命中 ${d.title}`).toContain(ch);
      expect(hits.map((d) => d.title)).toContain('QA种子 折扣 100% 说明_v2');
      expect(first.total, `keyword=${ch} 不应返回全部文件`).toBeLessThan(everything.total);
    }
  });

  test('TC-049 keyword 为 51 个字符：400 DOC_VALIDATION_FAILED，fieldErrors 含 keyword 与文案', async ({ api }) => {
    await expectDocFieldError(await api.list(owner, { keyword: chars(51, 'k') }), 'keyword', MSG.keywordTooLong);
  });

  // ---- AC-015 / AC-016 打开文件 ----

  test('TC-052 自建文件取 file-url 后下载：字节与 ok.pdf 完全一致，Content-Disposition 为 inline，文件名为标题加 .pdf', async ({ api }) => {
    const file = fixture('ok.pdf');
    const doc = await createDoc(api, 'TC-052', { file });
    const { url } = await signedUrlOf(api, cso, doc.documentId);
    const res = await api.getPath(url);
    expect(res.status()).toBe(200);
    expect(Buffer.compare(await res.body(), file.buffer), '下载内容与 ok.pdf 字节一致').toBe(0);
    const disposition = res.headers()['content-disposition'] ?? '';
    expect(disposition).toMatch(/^inline\b/i);
    expect(dispositionFilename(disposition)).toBe(`${doc.title}.pdf`);
  });

  test('TC-053 owner01 取种子文件的 file-url：url 以 /defect-service 开头，expiresAt 约为 10 分钟后；不带 Authorization 直接请求 200', async ({ api }) => {
    const seed = await seedDoc(api, 'QA种子 列表 01');
    const before = Date.now();
    const res = await api.fileUrl(owner, seed.documentId);
    const after = Date.now();
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { url: string; expiresAt: string };
    expect(body.url.startsWith('/defect-service/'), 'url 是以 /defect-service 开头的路径').toBe(true);
    const expires = Date.parse(body.expiresAt);
    expect(Number.isNaN(expires), 'expiresAt 可解析').toBe(false);
    expect(expires).toBeGreaterThanOrEqual(before + 600_000 - 60_000);
    expect(expires).toBeLessThanOrEqual(after + 600_000 + 60_000);
    const open = await api.getPath(body.url); // 不带 Authorization
    expect(open.status()).toBe(200);
    expect(isPdf(await open.body()), '返回 PDF 内容').toBe(true);
  });

  test('TC-054 改签名一个字符、去掉签名参数、把文件标识换成另一份：均 403，不返回文件内容', async ({ api }) => {
    const seed = await seedDoc(api, 'QA种子 列表 01');
    const other = await seedDoc(api, 'QA种子 列表 02');
    const { url } = await signedUrlOf(api, owner, seed.documentId);
    expect((await api.getPath(url)).status(), '未改动的地址可用').toBe(200);

    // 签名参数：查询串里除纯数字（过期时间）外的参数；有多个时取值最长的
    const u = new URL(url, api.origin);
    const sigName = [...u.searchParams.entries()]
      .filter(([, v]) => !/^\d+$/.test(v))
      .sort((a, b) => b[1].length - a[1].length)[0]?.[0];
    expect(sigName, `url 应带签名参数：${[...u.searchParams.keys()].join(',')}`).toBeTruthy();
    const sig = u.searchParams.get(sigName!)!;
    const variant = (edit: (x: URL) => void) => {
      const x = new URL(u.href);
      edit(x);
      return `${x.pathname}${x.search}`;
    };

    const tampered = variant((x) => x.searchParams.set(sigName!, `${sig[0] === 'a' ? 'b' : 'a'}${sig.slice(1)}`));
    const unsigned = variant((x) => x.searchParams.delete(sigName!));
    const bare = variant((x) => { x.search = ''; });
    expect(u.pathname, '地址里含文件标识').toContain(seed.documentId);
    const swapped = variant((x) => { x.pathname = x.pathname.replace(seed.documentId, other.documentId); });

    for (const [name, path] of [['改签名一个字符', tampered], ['去掉签名参数', unsigned], ['去掉全部查询参数', bare], ['换成另一份文件的标识', swapped]] as const) {
      const res = await api.getPath(path);
      expect(res.status(), name).toBe(403);
      await expectNoFileContent(res, 'QA-SEED-');
    }
  });

  // ---- AC-017 权限 ----

  test('TC-057 sub01 依次调用接口 1 至 5：均 403 AUTH_FORBIDDEN', async ({ api }) => {
    const doc = await createDoc(api, 'TC-057');
    const marker = ownTitle('TC-057');
    await expectDocCode(await api.list(sub), 403, 'AUTH_FORBIDDEN');
    await expectDocCode(await api.upload(sub, { file: fixture('ok.pdf'), title: marker }), 403, 'AUTH_FORBIDDEN');
    await expectDocCode(await api.put(sub, doc.documentId, { title: marker }), 403, 'AUTH_FORBIDDEN');
    await expectDocCode(await api.takeDown(sub, doc.documentId), 403, 'AUTH_FORBIDDEN');
    await expectDocCode(await api.fileUrl(sub, doc.documentId), 403, 'AUTH_FORBIDDEN');
    // 被拒绝的调用没有生效
    expect(await api.listAll(cso, marker)).toEqual([]);
    expect(await findInList(api, doc)).toMatchObject({ title: doc.title, status: 'PUBLISHED' });
  });

  test('TC-058 owner01 调用上传、修改、下架（接口部分）：均 403 AUTH_FORBIDDEN', async ({ api }) => {
    const doc = await createDoc(api, 'TC-058');
    const marker = ownTitle('TC-058');
    await expectDocCode(await api.upload(owner, { file: fixture('ok.pdf'), title: marker }), 403, 'AUTH_FORBIDDEN');
    await expectDocCode(await api.put(owner, doc.documentId, { title: marker }), 403, 'AUTH_FORBIDDEN');
    await expectDocCode(await api.takeDown(owner, doc.documentId), 403, 'AUTH_FORBIDDEN');
    expect(await api.listAll(cso, marker)).toEqual([]);
    expect(await findInList(api, doc)).toMatchObject({ title: doc.title, status: 'PUBLISHED' });
  });

  test('TC-059 无令牌依次调用接口 1 至 5：均 401 AUTH_UNAUTHENTICATED', async ({ api }) => {
    const doc = await createDoc(api, 'TC-059');
    const marker = ownTitle('TC-059');
    await expectDocCode(await api.list(undefined), 401, 'AUTH_UNAUTHENTICATED');
    await expectDocCode(await api.upload(undefined, { file: fixture('ok.pdf'), title: marker }), 401, 'AUTH_UNAUTHENTICATED');
    await expectDocCode(await api.put(undefined, doc.documentId, { title: marker }), 401, 'AUTH_UNAUTHENTICATED');
    await expectDocCode(await api.takeDown(undefined, doc.documentId), 401, 'AUTH_UNAUTHENTICATED');
    await expectDocCode(await api.fileUrl(undefined, doc.documentId), 401, 'AUTH_UNAUTHENTICATED');
    expect(await api.listAll(cso, marker)).toEqual([]);
    expect(await findInList(api, doc)).toMatchObject({ title: doc.title, status: 'PUBLISHED' });
  });

  test('TC-060 多个错误同时成立时的顺序：401 → 403 → 404 → 409 → 400；文件错误先于字段错误', async ({ api }) => {
    const fake = fixture('fake.pdf');
    const marker = ownTitle('TC-060');
    const takenDown = await createDoc(api, 'TC-060');
    expect((await api.takeDown(cso, takenDown.documentId)).status()).toBe(200);

    // ① 无令牌上传 fake.pdf
    await expectDocCode(await api.upload(undefined, { file: fake, title: marker }), 401, 'AUTH_UNAUTHENTICATED');
    // ② sub01 请求不存在文件的 file-url
    await expectDocCode(await api.fileUrl(sub, randomUUID()), 403, 'AUTH_FORBIDDEN');
    // ③ owner01 上传 fake.pdf
    await expectDocCode(await api.upload(owner, { file: fake, title: marker }), 403, 'AUTH_FORBIDDEN');
    // ④ cso01 对不存在的 documentId PUT 空标题
    await expectDocCode(await api.put(cso, randomUUID(), { title: '' }), 404, 'DOC_NOT_FOUND');
    // ⑤ cso01 对已下架文件 PUT 空标题
    await expectDocCode(await api.put(cso, takenDown.documentId, { title: '' }), 409, 'DOC_TAKEN_DOWN');
    // ⑥ cso01 上传 fake.pdf 且标题为空
    await expectDocCode(await api.upload(cso, { file: fake, title: '' }), 400, 'DOC_FILE_TYPE_INVALID');
  });

  // ---- AC-020 页码超出 ----

  test('TC-068 keyword=QA种子&pageNo=99：200，items 为空数组，total 为 28', async ({ api }) => {
    const p = await api.listPage(owner, { keyword: SEED_KEYWORD, pageNo: 99 });
    expect(p.items).toEqual([]);
    expect(p.total).toBe(28);
  });

  // ---- AC-022 可见范围 ----

  test('TC-072 上传后与列表中，该文件的 visibility 都是 ALL_OWNERS', async ({ api }) => {
    const doc = await createDoc(api, 'TC-072');
    expect(doc.visibility).toBe('ALL_OWNERS');
    expect((await findInList(api, doc))?.visibility).toBe('ALL_OWNERS');
  });

  test('TC-073 PUT 带 visibility 字段（接口部分）：被忽略，值不变', async ({ api }) => {
    const doc = await createDoc(api, 'TC-073');
    const res = await api.put(cso, doc.documentId, { title: doc.title, visibility: 'NOBODY' });
    expect(res.status()).toBe(200);
    expect(((await res.json()) as Doc).visibility).toBe('ALL_OWNERS');
    expect((await findInList(api, doc))?.visibility).toBe('ALL_OWNERS');
    // 屋主仍能看到该文件
    expect((await api.listAll(owner, doc.title)).map((d) => d.documentId)).toContain(doc.documentId);
  });

  // ---- 边界（§8）----

  test('TC-074 上传 locked.pdf（需密码打开）：200', async ({ api }) => {
    const res = await api.upload(cso, { file: fixture('locked.pdf'), title: ownTitle('TC-074') });
    expect(res.status()).toBe(200);
    expect(((await res.json()) as Doc).status).toBe('PUBLISHED');
  });

  test('TC-076 下架前取得的 url 在有效期内仍 200；owner01 重新取地址 404 DOC_NOT_FOUND', async ({ api }) => {
    const doc = await createDoc(api, 'TC-076');
    const { url } = await signedUrlOf(api, owner, doc.documentId);
    expect((await api.getPath(url)).status(), '下架前可打开').toBe(200);
    expect((await api.takeDown(cso, doc.documentId)).status()).toBe(200);
    const old = await api.getPath(url);
    expect(old.status(), '下架后旧地址在有效期内仍可访问').toBe(200);
    expect(isPdf(await old.body())).toBe(true);
    await expectDocCode(await api.fileUrl(owner, doc.documentId), 404, 'DOC_NOT_FOUND');
  });

  // ---- 非功能（§9）----

  test('TC-078 各响应只含接口清单列出的字段；不带签名（带 cso01 令牌）请求四个地址均 403 或 404，不返回文件内容', async ({ api }) => {
    const bodies: string[] = [];
    const keep = async (res: import('@playwright/test').APIResponse) => {
      expect(res.status()).toBe(200);
      bodies.push(await res.text());
      return res.json();
    };
    const title = ownTitle('TC-078');
    const uploaded = (await keep(await api.upload(cso, { file: fixture('ok.pdf'), title }))) as Doc;
    expect(keysOf(uploaded), '上传响应').toEqual(sorted(CSO_DOC_KEYS));
    const id = uploaded.documentId;

    const page = await keep(await api.list(cso, { keyword: title }));
    expect(keysOf(page), '列表响应').toEqual(sorted(PAGE_KEYS));
    expect(page.items).toHaveLength(1);
    expect(keysOf(page.items[0]), '列表项').toEqual(sorted(CSO_DOC_KEYS));

    expect(keysOf(await keep(await api.put(cso, id, { title, description: '改说明' }))), '修改响应').toEqual(sorted(CSO_DOC_KEYS));
    expect(keysOf(await keep(await api.fileUrl(cso, id))), 'file-url 响应').toEqual(sorted(FILE_URL_KEYS));
    const ownerPage = await keep(await api.list(owner, { keyword: title }));
    expect(keysOf(ownerPage.items[0]), '屋主列表项').toEqual(sorted(OWNER_DOC_KEYS));
    expect(keysOf(await keep(await api.fileUrl(owner, id))), '屋主 file-url 响应').toEqual(sorted(FILE_URL_KEYS));
    expect(keysOf(await keep(await api.takeDown(cso, id))), '下架响应').toEqual(sorted(CSO_DOC_KEYS));

    // 没有原文件名与存储路径
    for (const body of bodies) {
      expect(body).not.toContain('ok.pdf');
      expect(body).not.toMatch(/doc-files|\/data\/|[A-Za-z]:\\\\|file:\/\//);
    }

    for (const path of [
      `/defect-service/documents/${id}/content`,
      '/defect-service/document-files/ok.pdf',
      '/defect-service/uploads/ok.pdf',
      '/uploads/ok.pdf',
    ]) {
      const res = await api.getPath(path, cso);
      expect([403, 404], `GET ${path}`).toContain(res.status());
      await expectNoFileContent(res, 'QA-FIXTURE-OK');
    }
  });
});

// 对顺序敏感的用例串行执行（QA 文档末段）：同一个 worker 内按书写顺序逐条执行
test.describe('REQ-005 交房文件接口：并发与先后（串行）', () => {
  test.describe.configure({ mode: 'default' });

  test('TC-071 cso01 与 cso02 同时下架同一份文件：恰好一个 200、一个 409 DOC_TAKEN_DOWN', async ({ api }) => {
    const doc = await createDoc(api, 'TC-071');
    await Promise.all([api.token(cso), api.token(cso02)]); // 先登录，保证两个下架请求同时发出
    const results = await Promise.all([api.takeDown(cso, doc.documentId), api.takeDown(cso02, doc.documentId)]);
    expect(sorted(results.map((r) => String(r.status())))).toEqual(['200', '409']);
    const ok = results.find((r) => r.status() === 200)!;
    const conflict = results.find((r) => r.status() === 409)!;
    expect(((await ok.json()) as Doc).status).toBe('TAKEN_DOWN');
    await expectDocCode(conflict, 409, 'DOC_TAKEN_DOWN');
    expect((await findInList(api, doc))?.status).toBe('TAKEN_DOWN');
  });

  test('TC-075 cso01 改标题为 A，随后 cso02 改标题为 B：两次都 200，最终标题为 B', async ({ api }) => {
    const doc = await createDoc(api, 'TC-075');
    const a = `${ownTitle('TC-075')}-A`;
    const b = `${ownTitle('TC-075')}-B`;
    expect((await api.put(cso, doc.documentId, { title: a })).status()).toBe(200);
    expect((await api.put(cso02, doc.documentId, { title: b })).status()).toBe(200);
    const now = (await api.listAll(cso, b)).find((d) => d.documentId === doc.documentId);
    expect(now?.title).toBe(b);
    expect((await api.listAll(cso, a)).map((d) => d.documentId)).not.toContain(doc.documentId);
  });
});
