const dns = require('node:dns').promises;
const net = require('node:net');
const mammoth = require('mammoth');
const { PDFParse } = require('pdf-parse');

const MAX_TEXT_CHARS = 400_000;
const MAX_REMOTE_BYTES = 8 * 1024 * 1024;

function isPrivateAddress(address) {
  const value = String(address || '').split('%')[0].toLowerCase();
  if (net.isIPv4(value)) {
    const parts = value.split('.').map(Number);
    const [a, b] = parts;
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
      (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51) || (a === 203 && b === 0 && parts[2] === 113);
  }
  if (!net.isIPv6(value)) return true;
  if (value === '::' || value === '::1' || value.startsWith('fc') || value.startsWith('fd') ||
      /^fe[89ab]/.test(value) || value.startsWith('ff') || value.startsWith('2001:db8')) return true;
  if (value.startsWith('::ffff:')) {
    const mapped = value.slice('::ffff:'.length);
    return !net.isIPv4(mapped) || isPrivateAddress(mapped);
  }
  const firstHextet = Number.parseInt(value.split(':')[0] || '0', 16);
  return (firstHextet & 0xe000) !== 0x2000;
}

async function validateRemoteUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('URL không hợp lệ.'); }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Chỉ nhận URL HTTPS công khai, không có thông tin đăng nhập trong URL.');
  }
  const host = url.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('URL này không trỏ tới website công khai.');
  }
  let addresses;
  try {
    addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true, verbatim: true });
  } catch { throw new Error('Không phân giải được tên miền của URL.'); }
  if (!addresses.length || addresses.some(item => isPrivateAddress(item.address))) {
    throw new Error('URL phải trỏ tới máy chủ công khai, không phải mạng nội bộ.');
  }
  return url;
}

function cleanText(value) {
  return String(value || '').replace(/\u0000/g, '').replace(/\r/g, '')
    .replace(/[\t ]+\n/g, '\n').replace(/\n[\t ]+/g, '\n')
    .replace(/[\t ]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
    .slice(0, MAX_TEXT_CHARS);
}

function decodeEntities(value) {
  return value.replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_match, code) => {
      const number = Number(code);
      return number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : ' ';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_match, code) => {
      const number = Number.parseInt(code, 16);
      return number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : ' ';
    });
}

function htmlToText(html) {
  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1];
  const text = html.replace(/<(script|style|noscript|svg|nav|footer)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)\s*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ');
  return { title: cleanText(decodeEntities(String(title || '').replace(/<[^>]+>/g, ' '))), text: cleanText(decodeEntities(text)) };
}

async function extractBuffer(buffer, extension, mimeType = '') {
  const ext = String(extension || '').toLowerCase();
  if (ext === '.txt' || ext === '.md' || mimeType.startsWith('text/')) return buffer.toString('utf8');
  if (ext === '.docx' || mimeType.includes('wordprocessingml.document')) {
    const result = await mammoth.extractRawText({ buffer });
    return result.value;
  }
  if (ext === '.pdf' || mimeType === 'application/pdf') {
    if (buffer.subarray(0, 5).toString() !== '%PDF-') throw new Error('File không có cấu trúc PDF hợp lệ.');
    const parser = new PDFParse({ data: buffer });
    try { return (await parser.getText()).text || ''; }
    finally { if (typeof parser.destroy === 'function') await parser.destroy(); }
  }
  throw new Error('Chỉ hỗ trợ TXT, Markdown, PDF và DOCX.');
}

async function importUrl(raw) {
  let current = String(raw || '').trim();
  for (let redirects = 0; redirects <= 4; redirects++) {
    const url = await validateRemoteUrl(current);
    const response = await fetch(url, {
      redirect: 'manual',
      headers: { accept: 'text/html, text/plain, application/pdf, application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error('Website chuyển hướng nhưng không cung cấp URL đích.');
      current = new URL(location, url).href;
      continue;
    }
    if (!response.ok) throw new Error(`Website trả về HTTP ${response.status}.`);
    const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const length = Number(response.headers.get('content-length') || 0);
    if (length > MAX_REMOTE_BYTES) throw new Error('Tài liệu từ URL vượt giới hạn 8 MB.');
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_REMOTE_BYTES) throw new Error('Tài liệu từ URL vượt giới hạn 8 MB.');
    let title = '';
    let text;
    if (type === 'text/html' || type === 'application/xhtml+xml') {
      const parsed = htmlToText(buffer.toString('utf8'));
      title = parsed.title;
      text = parsed.text;
    } else {
      const extension = type === 'application/pdf' ? '.pdf'
        : type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ? '.docx'
          : type.startsWith('text/') ? '.txt' : '';
      text = await extractBuffer(buffer, extension, type);
    }
    text = cleanText(text);
    if (text.length < 80) throw new Error('Không trích được đủ văn bản. PDF scan/ảnh cần OCR riêng, hiện chưa hỗ trợ.');
    return { url: url.href, title, text, mimeType: type || 'application/octet-stream' };
  }
  throw new Error('URL chuyển hướng quá nhiều lần.');
}

function chunkText(value, chunkSize = 1100) {
  const text = cleanText(value);
  const chunks = [];
  let current = '';
  const parts = text.split(/(?<=[.!?。！？])\s+|\n{2,}/u).filter(Boolean);
  for (const part of parts) {
    if (part.length > chunkSize) {
      if (current) { chunks.push(current); current = ''; }
      for (let index = 0; index < part.length; index += chunkSize) chunks.push(part.slice(index, index + chunkSize));
    } else if (!current || current.length + part.length + 1 <= chunkSize) {
      current += (current ? ' ' : '') + part;
    } else {
      chunks.push(current);
      current = part;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function normalizeForSearch(value) {
  return String(value || '').toLocaleLowerCase('vi').normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, ' ').trim();
}

function retrieveKnowledge(question, documents = []) {
  const query = normalizeForSearch(question);
  const terms = [...new Set(query.split(/\s+/).filter(term => term.length >= 3))];
  if (!terms.length) return [];
  const results = [];
  for (const document of documents) {
    for (const text of chunkText(document.extracted_text)) {
      const normalized = normalizeForSearch(text);
      const matched = terms.filter(term => normalized.includes(term));
      const score = matched.length + (normalized.includes(query) ? 2 : 0);
      if (score > 0) results.push({ document, text, score });
    }
  }
  return results.sort((a, b) => b.score - a.score || a.document.id - b.document.id)
    .slice(0, 4).map(({ document, text }) => ({
      id: document.id,
      title: document.title,
      text,
      source_url: document.source_url || null,
      original_filename: document.original_filename || null,
    }));
}

module.exports = { importUrl, extractBuffer, cleanText, retrieveKnowledge };
