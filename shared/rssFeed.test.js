import { describe, expect, it } from 'vitest';
import { parseFeed, validFeedLink, validFeedUrl } from './rssFeed.js';

describe('validFeedUrl', () => {
  it('accepts credential-free public https URLs', () => {
    expect(validFeedUrl('https://example.com/feed.xml')).toBe('https://example.com/feed.xml');
    expect(validFeedUrl('  https://blog.example.org/rss?full=1  ')).toBe(
      'https://blog.example.org/rss?full=1',
    );
  });

  it('rejects non-https, credential-bearing, private, and IP URLs', () => {
    for (const bad of [
      '',
      null,
      'http://example.com/feed.xml',
      'https://user:pass@example.com/feed.xml',
      'https://127.0.0.1/feed.xml',
      'https://[::1]/feed.xml',
      'https://localhost/feed.xml',
      'https://internal.local/feed.xml',
      'javascript:alert(1)',
      `https://example.com/${'a'.repeat(2000)}`,
    ]) {
      expect(validFeedUrl(bad)).toBeNull();
    }
  });
});

describe('validFeedLink', () => {
  it('resolves relative links against the base URL and rejects unsafe schemes', () => {
    expect(validFeedLink('/posts/hello', 'https://blog.example/')).toBe(
      'https://blog.example/posts/hello',
    );
    expect(validFeedLink('http://blog.example/p/1', null)).toBe('http://blog.example/p/1');
    expect(validFeedLink('javascript:alert(1)', 'https://blog.example/')).toBeNull();
    expect(validFeedLink('data:text/html,hi', 'https://blog.example/')).toBeNull();
    expect(validFeedLink('https://user:pass@blog.example/', null)).toBeNull();
  });
});

describe('parseFeed', () => {
  it('parses RSS 2.0 feeds with CDATA, content:encoded, and relative links', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel>
          <title><![CDATA[Alex's Engineering Blog]]></title>
          <link>https://alex.example</link>
          <item>
            <title>Shipping fast &amp; safely</title>
            <link>/posts/shipping</link>
            <guid>post-1</guid>
            <dc:creator>Alex</dc:creator>
            <pubDate>Mon, 28 Dec 2026 09:00:00 GMT</pubDate>
            <description><![CDATA[<p>Short intro.</p>]]></description>
            <content:encoded><![CDATA[<p>Full <strong>post</strong> body.</p>]]></content:encoded>
          </item>
          <item>
            <title>Broken javascript link</title>
            <link>javascript:alert(1)</link>
          </item>
        </channel>
      </rss>`;

    const feed = parseFeed(xml, 'https://alex.example/feed.xml');
    expect(feed).not.toBeNull();
    expect(feed?.title).toBe("Alex's Engineering Blog");
    expect(feed?.siteUrl).toBe('https://alex.example/');
    expect(feed?.items).toHaveLength(1);
    expect(feed?.items[0]).toEqual({
      guid: 'post-1',
      url: 'https://alex.example/posts/shipping',
      title: 'Shipping fast & safely',
      author: 'Alex',
      summary: 'Short intro.',
      contentHtml: '<p>Full <strong>post</strong> body.</p>',
      publishedAt: new Date('2026-12-28T09:00:00.000Z'),
    });
  });

  it('parses Atom feeds and prefers alternate links and HTML content', () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Design Notes</title>
        <link rel="self" href="https://notes.example/atom.xml"/>
        <link rel="alternate" href="https://notes.example/"/>
        <entry>
          <id>tag:notes.example,2026:42</id>
          <title>Grid Systems</title>
          <link rel="alternate" href="/grid-systems"/>
          <author><name>Sam</name></author>
          <published>2026-12-28T08:15:00Z</published>
          <summary type="text">Plain summary &lt;not html&gt;</summary>
          <content type="html">&lt;p&gt;Article &lt;em&gt;content&lt;/em&gt;&lt;/p&gt;</content>
        </entry>
        <entry>
          <id>tag:notes.example,2026:43</id>
          <title>Plain text entry</title>
          <link href="https://notes.example/plain"/>
          <updated>2026-12-28T07:00:00Z</updated>
          <content type="text">Just text with no HTML.</content>
        </entry>
      </feed>`;

    const feed = parseFeed(xml, 'https://notes.example/atom.xml');
    expect(feed?.title).toBe('Design Notes');
    expect(feed?.siteUrl).toBe('https://notes.example/');
    expect(feed?.items).toHaveLength(2);
    expect(feed?.items[0]).toMatchObject({
      guid: 'tag:notes.example,2026:42',
      url: 'https://notes.example/grid-systems',
      title: 'Grid Systems',
      author: 'Sam',
      contentHtml: '<p>Article <em>content</em></p>',
      publishedAt: new Date('2026-12-28T08:15:00.000Z'),
    });
    expect(feed?.items[1]).toMatchObject({
      contentHtml: null,
      summary: 'Just text with no HTML.',
    });
  });

  it('uses the feed hostname when the feed has no title', () => {
    const feed = parseFeed(
      '<rss><channel><item><title>Hi</title><link>https://example.org/hi</link></item></channel></rss>',
      'https://www.example.org/rss.xml',
    );
    expect(feed?.title).toBe('example.org');
  });

  it('returns null for non-feed documents', () => {
    expect(parseFeed('', 'https://example.com/')).toBeNull();
    expect(
      parseFeed('<!doctype html><html><body>Not a feed</body></html>', 'https://example.com/'),
    ).toBeNull();
  });
});
