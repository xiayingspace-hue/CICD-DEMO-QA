// REQ-005 测试用文件生成脚本（QA-doc-005-admin「测试用文件」）。只依赖 Node 内置模块。
// 在仓库根目录执行：node tests/fixtures/doc/generate.ts
// 小文件入库；exact-20mb.pdf、over-20mb.pdf 只在运行时生成（largePdf / writeLargeFixture），不入库。
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const FIXTURE_DIR = path.resolve(process.cwd(), 'tests/fixtures/doc');
export const MB20 = 20 * 1024 * 1024;
/** locked.pdf 的打开密码（仅用于人工核对，测试不需要） */
export const LOCKED_PASSWORD = 'qa-locked';

const PAD = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');
const md5 = (...parts: Buffer[]) => createHash('md5').update(Buffer.concat(parts)).digest();

function rc4(key: Buffer, data: Buffer): Buffer {
  const s = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[n] = data[n] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}
const padPwd = (pwd: string) => Buffer.concat([Buffer.from(pwd, 'latin1'), PAD]).subarray(0, 32);

interface PdfOptions {
  /** 写在页面正文里的 ASCII 标记 */
  marker: string;
  /** 用一个填充流把文件补到恰好这么多字节 */
  size?: number;
  /** 设置后生成需密码打开的 PDF（标准安全处理器，RC4 40 位） */
  userPassword?: string;
}

function assemble(o: PdfOptions, padLength: number): Buffer {
  const id = md5(Buffer.from(`cicd-demo-qa:${o.marker}`));
  let encKey: Buffer | undefined;
  let encryptDict = '';
  if (o.userPassword) {
    const P = Buffer.from([0xfc, 0xff, 0xff, 0xff]); // -4
    const O = rc4(md5(padPwd(`${o.userPassword}-owner`)).subarray(0, 5), padPwd(o.userPassword));
    encKey = md5(padPwd(o.userPassword), O, P, id).subarray(0, 5);
    const U = rc4(encKey, PAD);
    encryptDict = `<< /Filter /Standard /V 1 /R 2 /O <${O.toString('hex')}> /U <${U.toString('hex')}> /P -4 >>`;
  }
  const crypt = (num: number, data: Buffer) =>
    encKey ? rc4(md5(encKey, Buffer.from([num & 255, (num >> 8) & 255, (num >> 16) & 255, 0, 0])).subarray(0, 10), data) : data;
  const stream = (num: number, data: Buffer) =>
    Buffer.concat([Buffer.from(`<< /Length ${data.length} >>\nstream\n`), crypt(num, data), Buffer.from('\nendstream')]);

  const objects: Buffer[] = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>'),
    stream(4, Buffer.from(`BT /F1 18 Tf 72 760 Td (${o.marker}) Tj ET`)),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
  ];
  if (encryptDict) objects.push(Buffer.from(encryptDict));
  const encryptNum = encryptDict ? objects.length : 0;
  if (o.size !== undefined) objects.push(stream(objects.length + 1, Buffer.alloc(padLength, 0x20)));

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  let offset = chunks[0].length;
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    const obj = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);
    offsets.push(offset);
    offset += obj.length;
    chunks.push(obj);
  });
  const xref =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('');
  const hex = id.toString('hex');
  const trailer =
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /ID [<${hex}> <${hex}>]` +
    `${encryptNum ? ` /Encrypt ${encryptNum} 0 R` : ''} >>\nstartxref\n${offset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref + trailer));
  return Buffer.concat(chunks);
}

/** 合法 PDF；指定 size 时恰好该字节数 */
export function buildPdf(o: PdfOptions): Buffer {
  if (o.size === undefined) return assemble(o, 0);
  let pad = Math.max(0, o.size - assemble(o, 0).length);
  for (let i = 0; i < 8; i++) {
    const got = assemble(o, pad);
    if (got.length === o.size) return got;
    pad += o.size - got.length;
    if (pad < 0) break;
  }
  throw new Error(`无法生成恰好 ${o.size} 字节的 PDF`);
}

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** 入库的小文件：文件名 → 内容 */
export function smallFixtures(): Record<string, Buffer> {
  const plain = buildPdf({ marker: 'QA-FIXTURE-PLAIN' });
  return {
    'ok.pdf': buildPdf({ marker: 'QA-FIXTURE-OK', size: 100 * 1024 }),
    'UPPER.PDF': buildPdf({ marker: 'QA-FIXTURE-UPPER' }),
    'fake.pdf': PNG_1X1,
    'real-pdf.txt': plain,
    'empty.pdf': Buffer.alloc(0),
    'locked.pdf': buildPdf({ marker: 'QA-FIXTURE-LOCKED', userPassword: LOCKED_PASSWORD }),
  };
}

/** exact-20mb.pdf（恰好 20×1024×1024 字节）或 over-20mb.pdf（多 1 字节）的内容 */
export const largePdf = (kind: 'exact' | 'over') =>
  buildPdf({ marker: kind === 'exact' ? 'QA-FIXTURE-EXACT-20MB' : 'QA-FIXTURE-OVER-20MB', size: kind === 'exact' ? MB20 : MB20 + 1 });

/** E2E 需要磁盘上的文件时：写到系统临时目录，用完调用 cleanup 删除 */
export function writeLargeFixture(kind: 'exact' | 'over') {
  const dir = mkdtempSync(path.join(tmpdir(), 'qa-doc-005-'));
  const file = path.join(dir, kind === 'exact' ? 'exact-20mb.pdf' : 'over-20mb.pdf');
  writeFileSync(file, largePdf(kind));
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

if (process.argv[1] && /generate\.ts$/.test(process.argv[1])) {
  mkdirSync(FIXTURE_DIR, { recursive: true });
  for (const [name, buf] of Object.entries(smallFixtures())) {
    writeFileSync(path.join(FIXTURE_DIR, name), buf);
    console.log(`${name}\t${buf.length} bytes`);
  }
}
