'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { writeAtomicFileSync } = require('../../../app/atomic-file.ts');

const UPSTREAM_RAW = 'https://raw.giteeusercontent.com/inv1ncible/quiet-rapture/raw/master/Backroom';
const UPSTREAM_FALLBACK = 'https://gitee.com/inv1ncible/quiet-rapture/raw/master/Backroom';
const DEOBFUSCATION_PREFIX = 'ENC:';
const DEOBFUSCATION_KEY = Buffer.from('woshitonghuadawang', 'utf8');
const SAFE_SEGMENT_ID = /^[A-Za-z0-9_-]+$/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Deobfuscates translation text prefixed with `ENC:` (Base64 + repeating XOR key).
 * Plain JSON strings are returned trimmed for backwards compatibility with unencrypted caches.
 */
function deobfuscateTranslation(rawText: string): string {
  if (typeof rawText !== 'string') {
    throw new TypeError('翻译文本必须是字符串。');
  }

  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (!trimmed.startsWith(DEOBFUSCATION_PREFIX)) {
    return trimmed;
  }

  const payload = trimmed.slice(DEOBFUSCATION_PREFIX.length).replace(/\s+/g, '');
  if (
    !payload ||
    payload.length % 4 === 1 ||
    (payload.includes('=') && payload.length % 4 !== 0) ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)
  ) {
    throw new Error('翻译密文 Base64 格式无效。');
  }

  const cipherBytes = Buffer.from(payload, 'base64');
  if (cipherBytes.length === 0) {
    throw new Error('翻译密文不能为空。');
  }

  const plainBytes = Buffer.allocUnsafe(cipherBytes.length);
  for (let i = 0; i < cipherBytes.length; i++) {
    plainBytes[i] = cipherBytes[i] ^ DEOBFUSCATION_KEY[i % DEOBFUSCATION_KEY.length];
  }

  return utf8Decoder.decode(plainBytes);
}

/**
 * Deobfuscates and parses a translation JSON dictionary object into a clean string map.
 */
function parseTranslationJson(rawText: string): Record<string, string> {
  const data = JSON.parse(deobfuscateTranslation(rawText));
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('翻译内容格式无效。');
  }

  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    if (key !== '__proto__' && typeof value === 'string') {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Normalizes and validates a story segment reference into a safe segment ID.
 */
function normalizeSegmentId(segment: string): string | null {
  if (typeof segment !== 'string' || !segment || segment.includes('\0')) {
    return null;
  }

  const parts = segment.replace(/\\/g, '/').split('/');
  if (parts.some(part => part === '.' || part === '..')) {
    return null;
  }

  const base = path.posix.basename(parts.join('/'), '.txt').replace(/^dotabyss-/, '');
  if (!base || !SAFE_SEGMENT_ID.test(base)) {
    return null;
  }
  return base;
}

async function fetchJsonWithCache(localFile: string, relativePath: string, fetchFn: typeof fetch = globalThis.fetch): Promise<Record<string, string>> {
  if (fs.existsSync(localFile)) {
    try {
      return parseTranslationJson(fs.readFileSync(localFile, 'utf8'));
    } catch {
      // 缓存文件异常则重新拉取
    }
  }

  const urls = [
    `${UPSTREAM_RAW}/${relativePath}`,
    `${UPSTREAM_FALLBACK}/${relativePath}`,
  ];

  for (const url of urls) {
    let data: Record<string, string> | null = null;
    try {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(10000) });
      if (res.status === 404) {
        await res.body?.cancel?.().catch(() => {});
        break;
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        continue;
      }
      data = parseTranslationJson(await res.text());
    } catch {
      // 尝试下一个镜像源
      continue;
    }

    try {
      writeAtomicFileSync(localFile, JSON.stringify(data, null, 2));
    } catch {
      // 缓存写入失败不影响返回已解析的翻译数据
    }
    return data;
  }

  return {};
}

/**
 * Loads character name and dialogue translations for the given story segments, using local disk cache when available.
 */
async function getStoryTranslations({
  root,
  segments = [],
  fetchResource = globalThis.fetch,
}: {
  root: string;
  segments?: string[];
  fetchResource?: typeof fetch;
}) {
  const transRoot = path.join(root, 'library/translations');
  const namesFile = path.join(transRoot, 'names/zh_Hans.json');
  const novelsRoot = path.resolve(transRoot, 'novels');

  const namesPromise = fetchJsonWithCache(namesFile, 'names/zh_Hans.json', fetchResource);

  const uniqueSegments = [...new Set(
    segments.map(normalizeSegmentId).filter((segId): segId is string => segId !== null)
  )];

  const segmentPromises = uniqueSegments.map(async segId => {
    const novelFile = path.resolve(novelsRoot, segId, 'zh_Hans.json');
    const rel = path.relative(novelsRoot, novelFile);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return {};
    }
    return fetchJsonWithCache(novelFile, `novels/${encodeURIComponent(segId)}/zh_Hans.json`, fetchResource);
  });

  const [names, ...novels] = await Promise.all([namesPromise, ...segmentPromises]);

  const dialogues: Record<string, string> = {};
  for (const novel of novels) {
    Object.assign(dialogues, novel);
  }

  return {
    names,
    dialogues,
  };
}

export { getStoryTranslations, deobfuscateTranslation };
