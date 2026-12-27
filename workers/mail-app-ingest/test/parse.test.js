import { describe, expect, test } from 'vitest';
import {
  canonicalizeMessageId,
  capString,
  htmlToText,
  MAX_FUTURE_MS,
  MAX_HEADER_VALUE,
  MAX_HEADERS,
  MAX_LOOP_HEADERS,
  MAX_MESSAGE_ID,
  MAX_UNSUBSCRIBE_HEADER_VALUE,
  parseEmail,
} from '../src/parse.js';
import { fakeMessage, simpleFixture } from './helpers.js';

describe('canonicalizeMessageId', () => {
  test('wraps bare ids and normalizes existing brackets', () => {
    expect(canonicalizeMessageId('bare-id@example.com')).toBe('<bare-id@example.com>');
    expect(canonicalizeMessageId('<already@example.com>')).toBe('<already@example.com>');
    expect(canonicalizeMessageId('  <spaced@example.com>  ')).toBe('<spaced@example.com>');
  });

  test('returns null for empty or oversized values', () => {
    expect(canonicalizeMessageId('')).toBeNull();
    expect(canonicalizeMessageId('<>')).toBeNull();
    expect(canonicalizeMessageId(`<${'a'.repeat(MAX_MESSAGE_ID)}@example.com>`)).toBeNull();
  });
});

describe('parseEmail', () => {
  test('normalizes a simple fixture', async () => {
    const record = await parseEmail(fakeMessage(simpleFixture));
    expect(record.messageId).toBe('<simple@example.com>');
    expect(record.fromAddress).toBe('alice@example.com');
    expect(record.recipients.to[0].address).toBe('inbox@example.org');
    expect(record.subject).toBe('Hello there');
    expect(record.bodyText).toContain('simple message body');
    expect(record.headers.length).toBeGreaterThan(0);
    expect(record.rawSize).toBeGreaterThan(0);
  });

  test('canonicalizes bare Message-IDs to angle-bracket form', async () => {
    const raw = simpleFixture.replace(
      'Message-ID: <simple@example.com>',
      'Message-ID: bare-id@example.com',
    );
    const record = await parseEmail(fakeMessage(raw));
    expect(record.messageId).toBe('<bare-id@example.com>');
  });

  test('splits and canonicalizes bare References / In-Reply-To headers', async () => {
    const raw = `From: a@example.com
To: b@example.com
Subject: Re: x
Message-ID: <child@example.com>
In-Reply-To: parent@example.com
References: parent@example.com grandparent@example.com
Date: Wed, 08 Jul 2026 12:00:00 +0000
Content-Type: text/plain

Body`;
    const record = await parseEmail(fakeMessage(raw));
    expect(record.references).toEqual(['<parent@example.com>', '<grandparent@example.com>']);
  });

  test('creates deterministic synthetic ids without Message-ID', async () => {
    const raw = simpleFixture.replace('Message-ID: <simple@example.com>\n', '');
    const one = await parseEmail(fakeMessage(raw));
    const two = await parseEmail(fakeMessage(raw));
    expect(one.messageId).toBe(two.messageId);
    expect(one.messageId).toMatch(/^<synthetic-/u);
  });

  test('derives text from html-only mail', async () => {
    const record = await parseEmail(
      fakeMessage(`From: a@example.com
To: b@example.com
Subject: HTML
Message-ID: <html@example.com>
Content-Type: text/html; charset=utf-8

<style>.x{}</style><p>Hello&nbsp;<strong>world</strong></p><script>x()</script>`),
    );
    expect(record.bodyText).toBe('Hello world');
    expect(record.bodyHtml).toContain('<p>');
  });

  test('starts a truncated plain-text body with a notice that gives the message size', async () => {
    const raw = `From: a@example.com
To: b@example.com
Subject: Long
Message-ID: <long@example.com>
Content-Type: text/plain; charset=utf-8

${'a'.repeat(600 * 1024)}`;
    const record = await parseEmail(fakeMessage(raw));
    expect(record.truncated).toBe(true);
    expect(record.bodyText).toMatch(/^\[Cookie: this message was too large to store in full\./u);
    expect(record.bodyText).toContain('Only its first 512 KB of text is kept');
    expect(record.bodyText).toContain('the full message is 600 KB.');
    // The snippet previews the text itself, so the notice does not leak into it.
    expect(record.snippet).not.toContain('too large');
  });

  test('leaves a complete plain-text body without a notice', async () => {
    const record = await parseEmail(fakeMessage(simpleFixture));
    expect(record.truncated).toBe(false);
    expect(record.bodyText).not.toContain('too large to store');
  });

  test('caps bodies and marks truncated', () => {
    const capped = capString('a'.repeat(600 * 1024), 512 * 1024);
    expect(capped.truncated).toBe(true);
    expect(new TextEncoder().encode(capped.value).byteLength).toBeLessThanOrEqual(512 * 1024);
  });

  test('drops only the partial character a byte cut leaves at the end', () => {
    expect(capString('\u00e9\u00e9\u00e9', 3).value).toBe('\u00e9');
  });

  // Both used to be regexes that rescanned a long run from every position:
  // 100,000 characters took about 25 s and the invocation hit its CPU limit
  // before the message was stored or forwarded.
  test('turns 100,000 non-breaking spaces in an HTML-only body into text quickly', async () => {
    const nbsp = '\u00a0'.repeat(100_000);
    const record = await parseEmail(
      fakeMessage(`From: a@example.com
To: b@example.com
Subject: Spaces
Message-ID: <nbsp@example.com>
Content-Type: text/html; charset=utf-8

<p>a${nbsp}b</p>`),
    );
    expect(record.bodyText).toBe(`a${nbsp}b`);
  });

  test('truncates a body with a long run of invalid bytes quickly', async () => {
    const head = new TextEncoder().encode(`From: a@example.com
To: b@example.com
Subject: Invalid bytes
Message-ID: <invalid@example.com>
Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: 8bit

`);
    // Each 0xFF decodes to a three-byte U+FFFD; the run is followed by text,
    // so it sits inside the 512 KB cut and not at its end.
    const invalid = new Uint8Array(150_000).fill(0xff);
    const tail = new TextEncoder().encode(`a${'b'.repeat(100 * 1024)}`);
    const raw = new Uint8Array(head.length + invalid.length + tail.length);
    raw.set(head);
    raw.set(invalid, head.length);
    raw.set(tail, head.length + invalid.length);

    // The production message hands over bytes, not a string.
    const record = await parseEmail(
      fakeMessage(/** @type {any} */ (raw), { rawSize: raw.byteLength }),
    );

    expect(record.truncated).toBe(true);
    expect(record.bodyText).toContain(`${'\uFFFD'.repeat(150_000)}ab`);
    expect(record.bodyText.endsWith('b')).toBe(true);
  });

  test('retains attachment bytes and permits null filenames', async () => {
    const record = await parseEmail(
      fakeMessage(`From: a@example.com
To: b@example.com
Subject: Attachment
Message-ID: <attachment@example.com>
Content-Type: multipart/mixed; boundary="x"

--x
Content-Type: text/plain

Hi
--x
Content-Type: image/png
Content-Disposition: inline
Content-Transfer-Encoding: base64

aGVsbG8=
--x--`),
    );
    expect(record.attachments[0]).toMatchObject({ filename: null, mime_type: 'image/png' });
    expect(record.attachments[0].size).toBeGreaterThan(0);
    expect(new TextDecoder().decode(record.attachments[0].content)).toBe('hello');
  });

  test('strips NUL values', async () => {
    const record = await parseEmail(
      fakeMessage(simpleFixture.replace('Hello there', 'Hello\0there')),
    );
    expect(record.subject).toBe('Hellothere');
  });

  test('replaces oversized Message-ID with synthetic id', async () => {
    const raw = simpleFixture.replace(
      '<simple@example.com>',
      `<${'a'.repeat(MAX_MESSAGE_ID)}@example.com>`,
    );
    const record = await parseEmail(fakeMessage(raw));
    expect(record.messageId).toMatch(/^<synthetic-/u);
  });

  test('falls back to envelope sender when From cannot be parsed', async () => {
    const record = await parseEmail(
      fakeMessage(simpleFixture.replace('From: Alice <alice@example.com>', 'From: ???'), {
        from: 'bounce@example.com',
      }),
    );
    expect(record.fromAddress).toBe('bounce@example.com');
  });

  test('htmlToText handles common entities and block spacing', () => {
    expect(htmlToText('<div>A&amp;B<br>C &lt; D &quot;x&quot;</div>')).toBe('A&B\nC < D "x"');
    expect(htmlToText('&amp;lt;b&amp;gt; &amp;#39;ok&amp;#39;')).toBe('&lt;b&gt; &#39;ok&#39;');
  });

  test('clamps far-future Date headers to now', async () => {
    const farFuture = new Date(Date.now() + MAX_FUTURE_MS + 60_000).toUTCString();
    const raw = simpleFixture.replace(
      'Date: Wed, 08 Jul 2026 12:00:00 +0000',
      `Date: ${farFuture}`,
    );
    const before = Date.now();
    const record = await parseEmail(fakeMessage(raw));
    const after = Date.now();
    expect(record.sentAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(record.sentAt.getTime()).toBeLessThanOrEqual(after + 1000);
  });

  test('caps headers at MAX_HEADERS and bounds values', async () => {
    const extra = Array.from(
      { length: MAX_HEADERS + 20 },
      (_, i) => `X-Extra-${i}: ${'v'.repeat(MAX_HEADER_VALUE + 50)}`,
    ).join('\n');
    const raw = simpleFixture.replace(
      'Content-Type: text/plain; charset=utf-8',
      `${extra}\nContent-Type: text/plain; charset=utf-8`,
    );
    const record = await parseEmail(fakeMessage(raw));
    expect(record.headers.length).toBeLessThanOrEqual(MAX_HEADERS + MAX_LOOP_HEADERS);
    // Only the late Content-Type outlives the cap; the late X-Extra-* do not.
    expect(record.headers.slice(MAX_HEADERS).map((header) => header.key)).toEqual(['content-type']);
    expect(record.headers.every((header) => header.value.length <= MAX_HEADER_VALUE)).toBe(true);
  });

  test('keeps a long List-Unsubscribe whole and caps it at its own bound', async () => {
    const url = `https://example.com/unsubscribe?token=${'t'.repeat(5000)}`;
    const raw = simpleFixture.replace(
      'Content-Type: text/plain; charset=utf-8',
      [
        `List-Unsubscribe: <${url}>`,
        'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
        `X-Long: ${'v'.repeat(5000)}`,
        `List-Unsubscribe: <https://example.com/${'u'.repeat(MAX_UNSUBSCRIBE_HEADER_VALUE)}>`,
        'Content-Type: text/plain; charset=utf-8',
      ].join('\n'),
    );

    const record = await parseEmail(fakeMessage(raw));
    const values = (/** @type {string} */ key) =>
      record.headers.filter((header) => header.key === key).map((header) => header.value);

    expect(values('list-unsubscribe')[0]).toBe(`<${url}>`);
    expect(values('list-unsubscribe')[1]).toHaveLength(MAX_UNSUBSCRIBE_HEADER_VALUE);
    expect(values('list-unsubscribe-post')).toEqual(['List-Unsubscribe=One-Click']);
    expect(values('x-long')[0]).toHaveLength(MAX_HEADER_VALUE);
  });

  // Out-of-office suppression reads the stored headers, so a List-Id or
  // Auto-Submitted placed after the first MAX_HEADERS must survive the cap or
  // an auto-reply would answer a list or another auto-responder.
  test('keeps loop-relevant headers past MAX_HEADERS, within their own bound', async () => {
    const extra = Array.from({ length: MAX_HEADERS + 5 }, (_, i) => `X-Extra-${i}: v`).join('\n');
    const late = [
      'List-Id: <news.example.com>',
      'Auto-Submitted: auto-replied',
      'Precedence: bulk',
      'X-Unrelated: dropped',
      ...Array.from({ length: MAX_LOOP_HEADERS + 10 }, (_, i) => `List-Extra-${i}: v`),
    ].join('\n');
    const raw = simpleFixture.replace(
      'Content-Type: text/plain; charset=utf-8',
      `${extra}\n${late}\nContent-Type: text/plain; charset=utf-8`,
    );

    const record = await parseEmail(fakeMessage(raw));
    const keys = record.headers.map((header) => header.key);

    expect(keys).toEqual(expect.arrayContaining(['list-id', 'auto-submitted', 'precedence']));
    expect(keys).not.toContain('x-unrelated');
    expect(record.headers).toHaveLength(MAX_HEADERS + MAX_LOOP_HEADERS);
  });
});
