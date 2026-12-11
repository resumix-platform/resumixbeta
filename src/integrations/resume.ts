// Resume text extraction with no dependencies: plain text, DOCX (zip + XML) and simple PDFs
// (Flate streams, Tj/TJ text operators). Scanned PDFs have no text layer; those return '' and the
// candidate is asked to type their details instead. OCR is not in v0.1.
import { inflateSync, inflateRawSync } from 'node:zlib';

export const MAX_RESUME_BYTES = 5 * 1024 * 1024;

export function extractResumeText(bytes: Uint8Array, mimeOrName: string): string {
  const kind = mimeOrName.toLowerCase();
  let text = '';
  if (kind.includes('pdf') || startsWith(bytes, '%PDF')) text = pdfText(bytes);
  else if (kind.includes('word') || kind.endsWith('.docx') || startsWith(bytes, 'PK')) text = docxText(bytes);
  else text = new TextDecoder().decode(bytes);
  return text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 30_000);
}

function startsWith(b: Uint8Array, s: string) {
  for (let i = 0; i < s.length; i++) if (b[i] !== s.charCodeAt(i)) return false;
  return true;
}

// ---- PDF --------------------------------------------------------------------------------------
function pdfText(bytes: Uint8Array): string {
  const raw = Buffer.from(bytes).toString('latin1');
  const chunks: string[] = [];
  const re = /<<(.*?)>>\s*stream\r?\n/gs;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    const dict = m[1];
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    const data = Buffer.from(raw.slice(start, end), 'latin1');
    let content: string;
    try {
      content = dict.includes('FlateDecode') ? inflateSync(trimEol(data)).toString('latin1') : data.toString('latin1');
    } catch {
      continue;
    }
    const t = textOperators(content);
    if (t) chunks.push(t);
    re.lastIndex = end;
  }
  return chunks.join('\n');
}

function trimEol(b: Buffer) {
  let e = b.length;
  while (e > 0 && (b[e - 1] === 0x0a || b[e - 1] === 0x0d)) e--;
  return b.subarray(0, e);
}

function textOperators(content: string): string {
  if (!/\b(Tj|TJ|')\b|Tj|TJ/.test(content)) return '';
  const out: string[] = [];
  const re = /\[(.*?)\]\s*TJ|\((.*?)(?<!\\)\)\s*(Tj|')|(T\*|Td|TD|ET)/gs;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content))) {
    if (m[1] !== undefined) {
      const parts = [...m[1].matchAll(/\((.*?)(?<!\\)\)|(-?\d+(?:\.\d+)?)/gs)];
      let s = '';
      for (const p of parts) {
        if (p[1] !== undefined) s += unescapePdf(p[1]);
        else if (Number(p[2]) < -200) s += ' ';
      }
      out.push(s);
    } else if (m[2] !== undefined) out.push(unescapePdf(m[2]));
    else out.push('\n');
  }
  return out.join('').replace(/\n\s*\n/g, '\n');
}

function unescapePdf(s: string) {
  return s
    .replace(/\\([nrtbf()\\])/g, (_, c) => ({ n: '\n', r: '', t: ' ', b: '', f: '', '(': '(', ')': ')', '\\': '\\' } as any)[c])
    .replace(/\\(\d{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
}

// ---- DOCX -------------------------------------------------------------------------------------
function docxText(bytes: Uint8Array): string {
  const xml = zipEntry(Buffer.from(bytes), 'word/document.xml');
  if (!xml) return '';
  return xml
    .replace(/<\/w:p>/g, '\n')
    .replace(/<w:tab\/>/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

/** Read one file from a zip using the central directory. */
export function zipEntry(buf: Buffer, name: string): string | null {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count && p + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const fname = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    if (fname === name) {
      const lnlen = buf.readUInt16LE(local + 26);
      const lelen = buf.readUInt16LE(local + 28);
      const start = local + 30 + lnlen + lelen;
      const data = buf.subarray(start, start + csize);
      if (method === 0) return data.toString('utf8');
      if (method === 8) return inflateRawSync(data).toString('utf8');
      return null;
    }
    p += 46 + nlen + elen + clen;
  }
  return null;
}
