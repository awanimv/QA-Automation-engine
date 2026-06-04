import { readFileSync } from 'node:fs';
import { resolve, extname } from 'node:path';

/**
 * Extract plain text from a BRD/TSD document so the LLM can derive a spec.
 * Supports: .pdf, .docx, .md, .txt (and unknown extensions as utf8 text).
 *
 * No prose is sent anywhere here — this only turns a file into a string.
 */

export interface ExtractedDocument {
  path: string;
  format: 'pdf' | 'docx' | 'markdown' | 'text';
  text: string;
}

export async function extractDocumentText(docPath: string): Promise<ExtractedDocument> {
  const abs = resolve(process.cwd(), docPath);
  const ext = extname(abs).toLowerCase();

  if (ext === '.pdf') {
    return { path: abs, format: 'pdf', text: await readPdf(abs) };
  }
  if (ext === '.docx') {
    return { path: abs, format: 'docx', text: await readDocx(abs) };
  }
  if (ext === '.md' || ext === '.markdown') {
    return { path: abs, format: 'markdown', text: readFileSync(abs, 'utf8') };
  }
  // .txt and anything else: best-effort utf8.
  return { path: abs, format: 'text', text: readFileSync(abs, 'utf8') };
}

async function readPdf(abs: string): Promise<string> {
  // pdf-parse v2 exposes a named `pdf` export; older builds default-export a fn.
  const mod: any = await import('pdf-parse');
  const buf = readFileSync(abs);
  const fn = mod.pdf ?? mod.default ?? mod;
  const result = await fn(buf);
  const text = (result?.text ?? '').trim();
  if (!text) throw new Error(`No extractable text in PDF: ${abs} (scanned/image PDF?)`);
  return text;
}

async function readDocx(abs: string): Promise<string> {
  const mammoth: any = await import('mammoth');
  const fn = mammoth.extractRawText ?? mammoth.default?.extractRawText;
  const { value } = await fn({ path: abs });
  const text = (value ?? '').trim();
  if (!text) throw new Error(`No extractable text in DOCX: ${abs}`);
  return text;
}

/** Trim very large docs to keep the LLM prompt bounded; keep head + tail. */
export function clampText(text: string, maxChars = 24_000): string {
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.7));
  const tail = text.slice(-Math.floor(maxChars * 0.25));
  return `${head}\n\n…[document truncated for length]…\n\n${tail}`;
}
