import { describe, expect, it, vi } from 'vitest';
import { getRelatedDocuments } from '../../src/documents/relatedDocuments.js';
import { createMockSql } from '../helpers.js';

const id = crypto.randomUUID();
const path = new URL(`https://tasks.example/documents/related?document=${id}`);
const env = { MEILISEARCH_URL: 'https://search.example', MEILISEARCH_API_KEY: 'test' };
const note = (title, tags = []) => ({
  id: crypto.randomUUID(),
  title,
  tags,
  emoji: '📄',
  text: title,
  sharedTarget: null,
});

describe('personal wiki', () => {
  it('checks ownership before search and sends only the id and owner filter', async () => {
    const searchSimilarDocuments = vi.fn().mockResolvedValue({ hits: [] });
    const client = { index: vi.fn(() => ({ searchSimilarDocuments })) };
    expect((await getRelatedDocuments(createMockSql(), 'owner', path, env, client)).status).toBe(
      404,
    );
    expect(client.index).not.toHaveBeenCalled();
    const sql = createMockSql([[note('Private notes')], []]);
    await getRelatedDocuments(sql, 'owner', path, env, client);
    expect(client.index).toHaveBeenCalledWith('documents');
    expect(searchSimilarDocuments).toHaveBeenCalledWith({
      id,
      embedder: 'default',
      filter: "user_id = 'owner'",
      attributesToRetrieve: ['id'],
      limit: 16,
      rankingScoreThreshold: 0.75,
    });
  });

  it('keeps strong title and body matches if search is unavailable and ignores boilerplate', async () => {
    const source = note('Orchard meeting notes');
    source.text += ' The apple harvest and our plans';
    const rows = [
      note('The daily meeting notes and our agenda'),
      note('Apple'),
      note('Orchard costs'),
      { ...note('Fruit'), text: 'Apple harvest' },
      { ...note('Bin orders'), sharedTarget: 'task' },
    ];
    const sql = createMockSql([[source], rows]);
    const client = {
      index: () => ({ searchSimilarDocuments: vi.fn().mockRejectedValue(new Error('Offline')) }),
    };
    const response = await getRelatedDocuments(sql, 'owner', path, env, client);
    const { suggestions } = await response.json();
    expect(suggestions.map((row) => row.title)).toEqual(['Bin orders', 'Orchard costs', 'Fruit']);
    expect(suggestions[0]).not.toHaveProperty('text');
  });

  it('prioritises multiple signals and caps the result at five', async () => {
    const source = note('Orchard harvest', ['orchard']);
    const rows = Array.from({ length: 8 }, (_, i) => note(`Entry ${i}`, ['orchard']));
    rows.push(note('Orchard harvest yields', ['orchard']));
    const sql = createMockSql([[source], rows]);
    const { suggestions } = await (await getRelatedDocuments(sql, 'owner', path, {})).json();
    expect(suggestions).toHaveLength(5);
    expect(suggestions[0].title).toBe('Orchard harvest yields');
  });
});
