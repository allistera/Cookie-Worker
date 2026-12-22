import { Buffer } from 'node:buffer';
import { get } from '@vercel/blob';
import { decodeEntities, documentFileId } from '../../../shared/documentLinks.js';
import { sniffFileType } from '../../../shared/fileType.js';
import { privateBlobPathname } from '../../../shared/private-blob.js';
import { validId } from '../../../shared/pagination.js';

// Keep the base64 request, its JSON copy and the original bytes within a
// Worker's memory budget. The browser sends references only.
const MAX_FILES = 6;
const MAX_BYTES = 6 * 1024 * 1024;
// A small text file can still use more tokens than the whole draft.
const MAX_TEXT_BYTES = 100_000;

/** @typedef {{FILES?: R2Bucket, BLOB_READ_WRITE_TOKEN?: string, ALLOWED_ORIGIN?: string}} FileEnv */
/** @typedef {{kind: 'file' | 'image', key: string, blocks: string[]}} Reference */

/** @param {string} url @param {string} origin */
function linkedId(url, origin) {
  return documentFileId(url.startsWith(origin + '/') ? url.slice(origin.length) : url);
}

// Only the current draft supplies references. Never expand a folder, a
// different page, a filename in prose, a code example or conversation history.
/** @param {any[]} blocks @param {string} userId @param {string} origin */
function references(blocks, userId, origin) {
  /** @type {Map<string, Reference>} */
  const found = new Map();
  const linkedBlocks = new Set();
  let extra = false;

  /** @param {'file'|'image'} kind @param {string} key @param {string} block */
  function add(kind, key, block) {
    if (kind === 'file') linkedBlocks.add(block);
    const id = kind + ':' + key;
    const existing = found.get(id);
    if (existing) {
      if (existing.blocks.at(-1) !== block) existing.blocks.push(block);
    } else if (found.size < MAX_FILES) {
      found.set(id, { kind, key, blocks: [block] });
    } else extra = true;
  }

  function inline(text, block) {
    if (typeof text !== 'string' || !text.includes('/documents/file/')) return;
    // Visit links and pasted preview URLs together in reading order. An
    // anchor's label (possibly another URL) and inline code are not links.
    let inAnchor = false;
    let inCode = false;
    for (const [token] of text.matchAll(/<[^<>]*>|[^\s<>]+/g)) {
      let url = token;
      if (token.startsWith('<')) {
        if (/^<\/?code\b/i.test(token)) inCode = token[1] !== '/';
        if (inCode || !/^<\/?a\b/i.test(token)) continue;
        inAnchor = token[1] !== '/';
        if (!inAnchor) continue;
        const href = /\shref\s*=\s*["']([^<>"']+)["']/i.exec(token);
        if (!href) continue;
        url = decodeEntities(href[1]);
      } else if (inAnchor || inCode) continue;
      const id = linkedId(url, origin);
      if (id) add('file', id, block);
    }
  }

  blocks.forEach(({ type, data }, i) => {
    const block = 'b' + i;
    if (type === 'paragraph' || type === 'header') inline(data.text, block);
    if (type === 'list' && Array.isArray(data.items)) {
      const stack = [...data.items].reverse();
      while (stack.length) {
        const item = stack.pop();
        inline(typeof item === 'string' ? item : (item?.content ?? item?.text), block);
        if (Array.isArray(item?.items)) stack.push(...[...item.items].reverse());
      }
    }
    if (type === 'table' && Array.isArray(data.content)) {
      for (const row of data.content)
        if (Array.isArray(row)) for (const cell of row) inline(cell, block);
    }
    if (!['image', 'file', 'attaches', 'linkTool'].includes(type)) return;
    const url = data.file?.url ?? data.url ?? data.link;
    const id = typeof url === 'string' ? linkedId(url, origin) : null;
    if (id) add('file', id, block);
    else if (type === 'image') {
      // Only a canonical account-scoped pathname can reach Blob. Never fetch
      // the client URL, even if its hostname looks like our storage service.
      let key = '';
      try {
        const pathname = privateBlobPathname(url);
        const prefix = `documents/${userId}/`;
        if (
          pathname.startsWith(prefix) &&
          /^[a-z0-9_-]+\.(?:png|jpe?g|gif|webp)$/i.test(pathname.slice(prefix.length))
        ) {
          key = pathname;
        }
      } catch {
        // An external image is not a Cookie upload.
      }
      add('image', key || 'unavailable:' + block, block);
    } else if (type === 'file' || type === 'attaches') {
      const fileId = data.file?.id ?? data.fileId;
      if (validId(fileId)) add('file', fileId.toLowerCase(), block);
    }
    if (type === 'image') inline(data.caption, block);
  });
  return { refs: [...found.values()], linkedBlocks, extra };
}

const OFFICE = new Map([
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['odt', 'application/vnd.oasis.opendocument.text'],
  ['doc', 'application/msword'],
  ['xls', 'application/vnd.ms-excel'],
  ['ppt', 'application/vnd.ms-powerpoint'],
]);

// Treat document text as data. Reject invalid UTF-8 and binary files even
// when uploaded under a text name. Images and PDFs use the upload sniffer.
/** @param {ArrayBuffer} bytes @param {string} name @param {string} mime @param {number} textRemaining */
function inputPart(bytes, name, mime, textRemaining) {
  const sniffed = sniffFileType(bytes);
  const buffer = Buffer.from(bytes);
  const uri = (type) => `data:${type};base64,${buffer.toString('base64')}`;
  if (sniffed?.startsWith('image/')) {
    if (sniffed === 'image/gif' && buffer.includes('NETSCAPE2.0')) return null;
    return { type: 'input_image', detail: 'auto', image_url: uri(sniffed) };
  }
  if (sniffed === 'application/pdf')
    return { type: 'input_file', filename: 'document.pdf', file_data: uri(sniffed) };

  const ext = name.split('.').at(-1)?.toLowerCase() ?? '';
  const office = OFFICE.get(ext);
  if (office) {
    const legacy = ['doc', 'xls', 'ppt'].includes(ext);
    if (buffer.length < 4 || buffer.readUInt32BE(0) !== (legacy ? 0xd0cf11e0 : 0x504b0304))
      return null;
    return { type: 'input_file', filename: 'document.' + ext, file_data: uri(office) };
  }
  if (
    !mime.startsWith('text/') &&
    !['txt', 'md', 'json', 'csv', 'tsv', 'xml', 'html'].includes(ext)
  )
    return null;
  if (bytes.byteLength > textRemaining) return 'too_large';
  if (buffer.includes(0)) return null;
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return text.trim() ? { type: 'input_text', text: JSON.stringify({ fileText: text }) } : null;
}

/**
 * @param {import('postgres').Sql} sql @param {string} userId
 * @param {any[]} blocks @param {FileEnv} env @param {boolean} includeFiles
 */
export async function documentFileInputs(sql, userId, blocks, env, includeFiles) {
  const { refs, linkedBlocks, extra } = references(
    blocks,
    userId,
    env.ALLOWED_ORIGIN ?? 'https://mail.infinitywave.online',
  );
  if (!refs.length) return null;
  // Even a text-only rewrite must keep the original file links. No lookups
  // or source metadata are needed to protect those blocks.
  if (!includeFiles) return { parts: [], sources: [], linkedBlocks, extra: false };
  const ids = refs.filter((ref) => ref.kind === 'file').map((ref) => ref.key);
  const paths = refs
    .filter((ref) => ref.kind === 'image' && ref.key.startsWith('documents/'))
    .map((ref) => ref.key);
  const files = ids.length
    ? await sql`
    SELECT id, name, mime_type, object_key, size_bytes FROM document_files
    WHERE user_id = ${userId} AND id = ANY(${ids}::uuid[])`
    : [];
  const images = paths.length
    ? await sql`
    SELECT pathname FROM document_images
    WHERE user_id = ${userId} AND pathname = ANY(${paths}::text[])
      AND deleting_at IS NULL AND deleted_at IS NULL`
    : [];

  let remaining = MAX_BYTES;
  let textRemaining = MAX_TEXT_BYTES;
  const parts = [];
  const sources = [];
  const signal = AbortSignal.timeout(8_000);
  for (const ref of refs) {
    const file = files.find((row) => row.id === ref.key);
    const image = images.find((row) => row.pathname === ref.key);
    const name =
      file?.name ??
      (ref.kind === 'image' ? 'Image' : 'File') +
        ' in block ' +
        (Number(ref.blocks[0].slice(1)) + 1);
    const source = { name, blocks: ref.blocks, status: 'unavailable' };
    sources.push(source);
    if (signal.aborted) continue;
    if (file && Number(file.size_bytes) > remaining) {
      source.status = 'too_large';
      continue;
    }
    try {
      let object;
      if (file && env.FILES && file.object_key.startsWith(userId + '/')) {
        object = await env.FILES.get(file.object_key);
      } else if (image && env.BLOB_READ_WRITE_TOKEN) {
        const blob = await get(image.pathname, {
          access: 'private',
          token: env.BLOB_READ_WRITE_TOKEN,
          abortSignal: signal,
        });
        if (blob?.stream) object = { body: blob.stream, size: blob.blob.size };
      }
      if (!object) continue;
      if (!Number.isSafeInteger(object.size) || object.size <= 0 || object.size > remaining) {
        source.status = object.size > remaining ? 'too_large' : 'unsupported';
        await object.body.cancel();
        continue;
      }
      const bytes = await new Response(object.body).arrayBuffer();
      if (bytes.byteLength !== object.size) continue;
      const part = inputPart(bytes, name, file?.mime_type ?? '', textRemaining);
      if (part === 'too_large' || !part || (image && part.type !== 'input_image')) {
        source.status = part === 'too_large' ? 'too_large' : 'unsupported';
        continue;
      }
      source.status = 'included';
      remaining -= bytes.byteLength;
      if (part.type === 'input_text') textRemaining -= bytes.byteLength;
      parts.push({ type: 'input_text', text: JSON.stringify({ source }) }, part);
    } catch {
      // One deleted, unreadable or corrupt object must not hide the rest.
      // Never log a private object key, file contents or a storage error.
    }
  }
  return { parts, sources, linkedBlocks, extra };
}
