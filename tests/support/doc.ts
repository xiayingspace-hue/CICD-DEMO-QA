import { APIRequestContext, APIResponse, expect, TestInfo } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { FIXTURE_DIR } from '../fixtures/doc/generate';
import { accounts } from './accounts';
import { bearer, tokenOf } from './defect';

// 来源：API-doc-005-admin / QA-doc-005-admin（CICD-DEMO-CONTEXT main @ f9123e5）。预期只取自文档。
// 基础路径由 playwright.config 的 baseURL 提供（…/defect-service/）。

type Account = { account: string; password: string };
export type UploadFile = { name: string; mimeType: string; buffer: Buffer };

/** 文件对象：CSO 调用时 9 个字段，OWNER 调用时只有前 5 个（API「文件对象 document」） */
export interface Doc {
  documentId: string;
  title: string;
  description: string;
  fileSize: number;
  uploadedAt: string;
  status?: 'PUBLISHED' | 'TAKEN_DOWN';
  uploadedBy?: string;
  updatedAt?: string;
  visibility?: 'ALL_OWNERS';
}
export interface DocPage {
  items: Doc[];
  total: number;
  pageNo: number;
  pageSize: number;
}

export const OWNER_DOC_KEYS = ['documentId', 'title', 'description', 'fileSize', 'uploadedAt'];
export const CSO_DOC_KEYS = [...OWNER_DOC_KEYS, 'status', 'uploadedBy', 'updatedAt', 'visibility'];
export const PAGE_KEYS = ['items', 'total', 'pageNo', 'pageSize'];
export const FILE_URL_KEYS = ['url', 'expiresAt'];
export const SEED_KEYWORD = 'QA种子';

/** 需求第 7 章的提示文案 */
export const MSG = {
  fileRequired: '请选择文件',
  titleRequired: '请输入标题',
  titleTooLong: '标题不能超过 100 个字符',
  descriptionTooLong: '说明不能超过 500 个字符',
  keywordTooLong: '关键字不能超过 50 个字符',
};

export const fixture = (name: string, mimeType = 'application/pdf'): UploadFile => ({
  name,
  mimeType,
  buffer: readFileSync(path.join(FIXTURE_DIR, name)),
});

const RUN = `${Date.now().toString(36)}${randomUUID().slice(0, 6)}`;
let seq = 0;
/** 自建文件标题：QA-<用例号>-<本次运行唯一串>（QA 文档「用例自建文件」） */
export const ownTitle = (tc: string) => `QA-${tc}-${RUN}-${++seq}`;

// ---- 请求记录：作为证据附在报告里。不记录令牌；签名地址中的签名打码（地址不得写入日志，需求第 5 章）----
const redact = (s: string) => s.replace(/([?&](?:sig|signature|sign|token)=)[^&"\s]+/gi, '$1<redacted>');

export class DocApi {
  readonly log: string[] = [];
  /** 本用例上传成功的文件，测完由 cleanup 下架 */
  readonly created: string[] = [];
  /** 经页面上传的自建文件：登记能搜到它们的关键字（不超过 50 个字符），测完由 cleanup 找回并下架 */
  readonly adopted: string[] = [];
  private tokens = new Map<string, string>();

  constructor(
    readonly request: APIRequestContext,
    readonly baseURL: string,
  ) {}

  /** 网关根地址，如 http://localhost:8080；签名地址是以 /defect-service 开头的路径，拼在它后面 */
  get origin() {
    return new URL(this.baseURL).origin;
  }

  async token(a: Account) {
    if (!this.tokens.has(a.account)) this.tokens.set(a.account, await tokenOf(this.request, a));
    return this.tokens.get(a.account)!;
  }

  private async auth(a?: Account): Promise<Record<string, string>> {
    return a ? bearer(await this.token(a)) : {};
  }

  private async record(who: Account | undefined, method: string, url: string, note: string, res: APIResponse) {
    const type = res.headers()['content-type'] ?? '';
    let body: string;
    if (type.includes('json') || type.startsWith('text/')) {
      body = (await res.text()).slice(0, 600);
    } else {
      const buf = await res.body();
      body = `<${type || '无 Content-Type'}，${buf.length} 字节>`;
    }
    this.log.push(redact(`[${who?.account ?? '无令牌'}] ${method} ${url}${note ? ` ${note}` : ''}\n  → ${res.status()} ${body}`));
    return res;
  }

  /** 接口 1：GET /documents */
  async list(who: Account | undefined, query: Record<string, string | number> = {}) {
    const res = await this.request.get('documents', { headers: await this.auth(who), params: query });
    return this.record(who, 'GET', `documents ${JSON.stringify(query)}`, '', res);
  }

  async listPage(who: Account, query: Record<string, string | number> = {}): Promise<DocPage> {
    const res = await this.list(who, query);
    expect(res.status(), `GET /documents ${JSON.stringify(query)}`).toBe(200);
    return (await res.json()) as DocPage;
  }

  /** 符合条件的全部文件（pageSize=100 逐页取完） */
  async listAll(who: Account, keyword?: string): Promise<Doc[]> {
    const out: Doc[] = [];
    for (let pageNo = 1; ; pageNo++) {
      const p = await this.listPage(who, { ...(keyword === undefined ? {} : { keyword }), pageSize: 100, pageNo });
      out.push(...p.items);
      if (out.length >= p.total || p.items.length === 0) return out;
    }
  }

  /** 接口 2：POST /documents（multipart）。字段传 undefined 表示不带该字段 */
  async upload(who: Account | undefined, form: { file?: UploadFile; title?: string; description?: string }) {
    const multipart: Record<string, string | UploadFile> = {};
    if (form.file) multipart.file = form.file;
    if (form.title !== undefined) multipart.title = form.title;
    if (form.description !== undefined) multipart.description = form.description;
    const res = await this.request.post('documents', { headers: await this.auth(who), multipart, timeout: 120_000 });
    const note = JSON.stringify({
      file: form.file ? `${form.file.name}（${form.file.buffer.length} 字节）` : undefined,
      title: form.title === undefined ? undefined : brief(form.title),
      description: form.description === undefined ? undefined : brief(form.description),
    });
    if (res.status() === 200) {
      const id = ((await res.json()) as Partial<Doc>).documentId;
      if (id) this.created.push(id);
    }
    return this.record(who, 'POST', 'documents', note, res);
  }

  /** 测完把仍为已发布的自建文件下架（QA 文档「用例自建文件」）；已下架的返回 409，视为已清理 */
  async cleanup() {
    for (const keyword of this.adopted) {
      for (const d of await this.listAll(accounts.cso, keyword)) {
        if (d.status === 'PUBLISHED' && !this.created.includes(d.documentId)) this.created.push(d.documentId);
      }
    }
    for (const id of this.created) {
      const res = await this.takeDown(accounts.cso, id);
      expect([200, 409], `清理：下架自建文件 ${id}`).toContain(res.status());
    }
  }

  /** 接口 3：PUT /documents/{id}（JSON） */
  async put(who: Account | undefined, id: string, data: Record<string, unknown>) {
    const res = await this.request.put(`documents/${id}`, { headers: await this.auth(who), data });
    return this.record(who, 'PUT', `documents/${id}`, brief(JSON.stringify(data)), res);
  }

  /** 接口 4：POST /documents/{id}/take-down（无请求体） */
  async takeDown(who: Account | undefined, id: string) {
    const res = await this.request.post(`documents/${id}/take-down`, { headers: await this.auth(who) });
    return this.record(who, 'POST', `documents/${id}/take-down`, '', res);
  }

  /** 接口 5：GET /documents/{id}/file-url */
  async fileUrl(who: Account | undefined, id: string) {
    const res = await this.request.get(`documents/${id}/file-url`, { headers: await this.auth(who) });
    return this.record(who, 'GET', `documents/${id}/file-url`, '', res);
  }

  /** 直接请求网关上的一个路径（签名地址或任意路径）；默认不带 Authorization */
  async getPath(pathAndQuery: string, who?: Account) {
    const res = await this.request.get(`${this.origin}${pathAndQuery}`, {
      headers: { ...(await this.auth(who)), Accept: '*/*' },
      maxRedirects: 0,
    });
    return this.record(who, 'GET', pathAndQuery, '', res);
  }
}

const brief = (s: string) => {
  const n = Array.from(s).length;
  return n > 80 ? `${Array.from(s).slice(0, 40).join('')}…（共 ${n} 个字符）` : s;
};

export async function attachLog(api: DocApi, testInfo: TestInfo) {
  if (api.log.length) await testInfo.attach('http-log', { body: api.log.join('\n'), contentType: 'text/plain' });
}

// ---- 自建文件 ----

/** cso01（或指定 CSO）上传一份自建文件并返回文件对象；默认用 ok.pdf */
export async function createDoc(
  api: DocApi,
  tc: string,
  o: { by?: Account; file?: UploadFile; title?: string; description?: string } = {},
): Promise<Doc> {
  const res = await api.upload(o.by ?? accounts.cso, {
    file: o.file ?? fixture('ok.pdf'),
    title: o.title ?? ownTitle(tc),
    description: o.description,
  });
  expect(res.status(), `前置：上传自建文件（${tc}）`).toBe(200);
  return (await res.json()) as Doc;
}

// ---- 断言 ----

export async function expectDocCode(res: APIResponse, status: number, code: string) {
  expect(res.status(), `应为 ${status} ${code}`).toBe(status);
  expect(await res.json()).toMatchObject({ code });
}

export async function expectDocFieldError(res: APIResponse, field: string, message: string) {
  await expectDocCode(res, 400, 'DOC_VALIDATION_FAILED');
  const { fieldErrors } = (await res.json()) as { fieldErrors: { field: string; message: string }[] };
  expect(Array.isArray(fieldErrors), 'fieldErrors 应为数组').toBe(true);
  const hit = fieldErrors.find((e) => e.field === field);
  expect(hit, `fieldErrors 应含 ${field}，实际 ${JSON.stringify(fieldErrors)}`).toBeTruthy();
  expect(hit!.message).toBe(message);
}

export const keysOf = (o: object) => Object.keys(o).sort();
export const sorted = (a: string[]) => [...a].sort();

export const isPdf = (buf: Buffer) => buf.subarray(0, 5).toString('latin1') === '%PDF-';

/** 响应不是文件内容：不以 %PDF- 开头，也不含指定标记 */
export async function expectNoFileContent(res: APIResponse, marker?: string) {
  const buf = await res.body();
  expect(isPdf(buf), '不应返回 PDF 内容').toBe(false);
  if (marker) expect(buf.includes(marker), `不应含标记 ${marker}`).toBe(false);
}

/** Content-Disposition 中的文件名（优先 filename*，RFC 5987） */
export function dispositionFilename(header: string): string | undefined {
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (star) return decodeURIComponent(star[1].trim());
  const plain = /filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(header) ?? /filename\s*=\s*([^;]+)/i.exec(header);
  return plain?.[1].trim();
}

export { accounts, randomUUID };
