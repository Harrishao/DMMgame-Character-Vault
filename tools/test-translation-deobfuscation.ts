import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deobfuscateTranslation, getStoryTranslations } from '../games/dotabyss/src/translation.ts';

const NEW_UPSTREAM_BASE = 'https://raw.giteeusercontent.com/inv1ncible/quiet-rapture/raw/master/Backroom';
const FALLBACK_UPSTREAM_BASE = 'https://gitee.com/inv1ncible/quiet-rapture/raw/master/Backroom';

// Hand-verified literal fixtures XORed with "woshitonghuadawang" (18 bytes) and Base64-encoded:
// 1. Short ASCII JSON: {"a":"b"}
const ENC_SHORT_ASCII = 'ENC:DE0SSlNWDUwa';
// 2. Multi-byte UTF-8 JSON (> 18 bytes so key wrap-around is exercised):
//    {"ナイア":"奈亚","これなに？":"这是什么？"}
const ENC_CJK_MULTI_BLOCK =
  'ENC:DE2Q6+OX7cqE6tdDXkOSxOaDzfVRREuX7v2E6vmC5cuU4MWIy/BRUkuc0PeB8NqF3+GT2OaIy/BRFQ==';
// 3. Literal JSON array: [1,2]
//    XOR "woshit": '['(0x5b)^'w'(0x77)=0x2c, '1'(0x31)^'o'(0x6f)=0x5e, ','(0x2c)^'s'(0x73)=0x5f, '2'(0x32)^'h'(0x68)=0x5a, ']'(0x5d)^'i'(0x69)=0x34
const ENC_JSON_ARRAY = 'ENC:LF5fWjQ=';
// 4. Second segment fixture: {"seg2":"第二段"}
const ENC_SEG2 = 'ENC:DE0ADQ5GTVRFj9nNgNv7h8DSVRI=';

function makeTempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dotabyss-trans-test-'));
}

test('deobfuscateTranslation decodes short ENC payload', () => {
  assert.equal(deobfuscateTranslation(ENC_SHORT_ASCII), '{"a":"b"}');
});

test('deobfuscateTranslation decodes multi-byte CJK payload across key wrap boundary and multiline whitespace', () => {
  const wrapped = ` \uFEFFENC:${ENC_CJK_MULTI_BLOCK.slice(4, 20)}\n  ${ENC_CJK_MULTI_BLOCK.slice(20)}\r\n`;
  assert.equal(
    deobfuscateTranslation(wrapped),
    '{"ナイア":"奈亚","これなに？":"这是什么？"}'
  );
});

test('deobfuscateTranslation passes plain JSON through unchanged', () => {
  assert.equal(deobfuscateTranslation('  {"ナイア":"奈亚"}  '), '{"ナイア":"奈亚"}');
});

test('deobfuscateTranslation rejects malformed Base64, padding errors, non-string input, and invalid UTF-8', () => {
  const invalidPayloads = [
    'ENC:',
    'ENC:not!valid!base64',
    'ENC:==',
    'ENC:A==',
    'ENC:A=',
    'ENC:AA=',
    'ENC:AAAA==',
    'ENC:abcde',
    // 0x88 ^ 'w' (0x77) = 0xff (invalid UTF-8 byte)
    'ENC:' + Buffer.from([0x88]).toString('base64'),
  ];
  for (const bad of invalidPayloads) {
    assert.throws(() => deobfuscateTranslation(bad), `expected throw for ${bad}`);
  }
  assert.throws(() => deobfuscateTranslation(null as unknown as string));
});

test('getStoryTranslations fetches ENC payloads from new Gitee Backroom source and caches decoded JSON', async () => {
  const root = makeTempRoot();
  const requestedUrls: string[] = [];

  try {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === `${NEW_UPSTREAM_BASE}/names/zh_Hans.json`) {
        return new Response(ENC_CJK_MULTI_BLOCK, { status: 200 });
      }
      if (url === `${NEW_UPSTREAM_BASE}/novels/hmr_11000100011/zh_Hans.json`) {
        return new Response(ENC_CJK_MULTI_BLOCK, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    const result = await getStoryTranslations({
      root,
      segments: ['stories/dotabyss-hmr_11000100011.txt'],
      fetchResource: mockFetch,
    });

    assert.deepEqual(requestedUrls, [
      `${NEW_UPSTREAM_BASE}/names/zh_Hans.json`,
      `${NEW_UPSTREAM_BASE}/novels/hmr_11000100011/zh_Hans.json`,
    ]);
    assert.equal(result.names['ナイア'], '奈亚');
    assert.equal(result.dialogues['これなに？'], '这是什么？');

    const cachedNames = JSON.parse(
      fs.readFileSync(path.join(root, 'library/translations/names/zh_Hans.json'), 'utf8')
    );
    assert.equal(cachedNames['ナイア'], '奈亚');

    // Second call must read from local cache without touching network.
    const offlineFetch: typeof fetch = async () => {
      throw new Error('network should not be called when cache exists');
    };
    const cachedResult = await getStoryTranslations({
      root,
      segments: ['hmr_11000100011'],
      fetchResource: offlineFetch,
    });
    assert.equal(cachedResult.names['ナイア'], '奈亚');
    assert.equal(cachedResult.dialogues['これなに？'], '这是什么？');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getStoryTranslations handles optional segments parameter and merges/deduplicates segments', async () => {
  const root = makeTempRoot();
  const requestedUrls: string[] = [];

  try {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === `${NEW_UPSTREAM_BASE}/names/zh_Hans.json`) {
        return new Response(ENC_SHORT_ASCII, { status: 200 });
      }
      if (url === `${NEW_UPSTREAM_BASE}/novels/hmr_11000100011/zh_Hans.json`) {
        return new Response(ENC_CJK_MULTI_BLOCK, { status: 200 });
      }
      if (url === `${NEW_UPSTREAM_BASE}/novels/hmr_11000100012/zh_Hans.json`) {
        return new Response(ENC_SEG2, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    const namesOnly = await getStoryTranslations({ root, fetchResource: mockFetch });
    assert.deepEqual(namesOnly, { names: { a: 'b' }, dialogues: {} });

    const merged = await getStoryTranslations({
      root,
      segments: [
        'stories\\dotabyss-hmr_11000100011.txt',
        'hmr_11000100011',
        'dotabyss-hmr_11000100012.txt',
      ],
      fetchResource: mockFetch,
    });

    assert.equal(
      requestedUrls.filter(u => u.includes('/novels/hmr_11000100011/')).length,
      1,
      'duplicate segment references across Windows/POSIX forms should only fetch once'
    );
    assert.equal(merged.dialogues['これなに？'], '这是什么？');
    assert.equal(merged.dialogues['seg2'], '第二段');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getStoryTranslations blocks path traversal segments and never reads files outside novels/', async () => {
  const root = makeTempRoot();
  const requestedUrls: string[] = [];

  try {
    // Plant a secret zh_Hans.json outside library/translations/novels
    const outsideTarget = path.join(root, 'secret/zh_Hans.json');
    fs.mkdirSync(path.dirname(outsideTarget), { recursive: true });
    fs.writeFileSync(outsideTarget, JSON.stringify({ LEAKED: 'should-not-read' }), 'utf8');

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === `${NEW_UPSTREAM_BASE}/names/zh_Hans.json`) {
        return new Response(ENC_SHORT_ASCII, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    const result = await getStoryTranslations({
      root,
      segments: [
        '..\\..\\..\\secret',
        '../../../secret',
        'dotabyss-..',
        '.',
        '.txt',
        '',
        'foo/..',
      ],
      fetchResource: mockFetch,
    });

    assert.deepEqual(result, { names: { a: 'b' }, dialogues: {} });
    assert.deepEqual(
      requestedUrls,
      [`${NEW_UPSTREAM_BASE}/names/zh_Hans.json`],
      'invalid/traversal segments must not trigger upstream fetches'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getStoryTranslations rejects non-object JSON payloads and prevents __proto__ pollution', async () => {
  const root = makeTempRoot();

  try {
    const nonObjectPayloads = [ENC_JSON_ARRAY, 'null', '"hello"', '123'];
    for (const payload of nonObjectPayloads) {
      const mockFetch: typeof fetch = async () => new Response(payload, { status: 200 });
      const res = await getStoryTranslations({
        root,
        segments: [],
        fetchResource: mockFetch,
      });
      assert.deepEqual(res, { names: {}, dialogues: {} }, `expected {} for non-object payload ${payload}`);
      assert.equal(
        fs.existsSync(path.join(root, 'library/translations/names/zh_Hans.json')),
        false,
        `non-object payload ${payload} must not be cached`
      );
    }

    const protoPayload = '{"__proto__":{"polluted":"yes"},"ok":"正常","bad":123}';
    const protoFetch: typeof fetch = async () => new Response(protoPayload, { status: 200 });
    const protoResult = await getStoryTranslations({
      root,
      segments: ['hmr_11000100011'],
      fetchResource: protoFetch,
    });
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(protoResult.names['ok'], '正常');
    assert.equal(protoResult.names['bad'], undefined);
    assert.equal(protoResult.dialogues['ok'], '正常');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getStoryTranslations stops immediately on 404 and does not cache corrupt payloads', async () => {
  const root = makeTempRoot();
  const requestedUrls: string[] = [];

  try {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/names/')) {
        return new Response('ENC:!!!invalid!!!', { status: 200 });
      }
      return new Response('Repository or file not found', { status: 404 });
    };

    const result = await getStoryTranslations({
      root,
      segments: ['missing_seg'],
      fetchResource: mockFetch,
    });

    assert.deepEqual(result, { names: {}, dialogues: {} });
    assert.equal(
      requestedUrls.filter(u => u.includes('/novels/missing_seg/')).length,
      1,
      '404 should not trigger redundant fallback requests for missing chapters'
    );
    assert.equal(
      fs.existsSync(path.join(root, 'library/translations/names/zh_Hans.json')),
      false,
      'corrupt payload must not be written to cache'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getStoryTranslations recovers when local cache is corrupt and falls back to Gitee mirror on 5xx', async () => {
  const root = makeTempRoot();
  const requestedUrls: string[] = [];

  try {
    const namesFile = path.join(root, 'library/translations/names/zh_Hans.json');
    fs.mkdirSync(path.dirname(namesFile), { recursive: true });
    fs.writeFileSync(namesFile, 'ENC:corrupt-cache!!!', 'utf8');

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.startsWith(NEW_UPSTREAM_BASE)) {
        return new Response('Upstream error', { status: 503 });
      }
      if (url === `${FALLBACK_UPSTREAM_BASE}/names/zh_Hans.json`) {
        return new Response(ENC_SHORT_ASCII, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    const result = await getStoryTranslations({
      root,
      segments: [],
      fetchResource: mockFetch,
    });

    assert.deepEqual(requestedUrls, [
      `${NEW_UPSTREAM_BASE}/names/zh_Hans.json`,
      `${FALLBACK_UPSTREAM_BASE}/names/zh_Hans.json`,
    ]);
    assert.deepEqual(result, { names: { a: 'b' }, dialogues: {} });
    assert.equal(JSON.parse(fs.readFileSync(namesFile, 'utf8')).a, 'b');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getStoryTranslations supports ENC payload stored in local cache file', async () => {
  const root = makeTempRoot();
  try {
    const namesFile = path.join(root, 'library/translations/names/zh_Hans.json');
    fs.mkdirSync(path.dirname(namesFile), { recursive: true });
    fs.writeFileSync(namesFile, ENC_CJK_MULTI_BLOCK, 'utf8');

    const offlineFetch: typeof fetch = async () => {
      throw new Error('should not hit network when local ENC cache is valid');
    };
    const result = await getStoryTranslations({
      root,
      segments: [],
      fetchResource: offlineFetch,
    });

    assert.equal(result.names['ナイア'], '奈亚');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getStoryTranslations still returns parsed data when cache directory cannot be written', async () => {
  const root = makeTempRoot();
  let fetchCalls = 0;

  try {
    // Block cache file creation by making `library` a regular file instead of a directory.
    fs.writeFileSync(path.join(root, 'library'), 'blocking file', 'utf8');

    const mockFetch: typeof fetch = async () => {
      fetchCalls++;
      return new Response(ENC_SHORT_ASCII, { status: 200 });
    };

    const result = await getStoryTranslations({
      root,
      segments: [],
      fetchResource: mockFetch,
    });

    assert.deepEqual(result, { names: { a: 'b' }, dialogues: {} });
    assert.equal(fetchCalls, 1, 'cache write failure should not trigger redundant fallback fetch');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
