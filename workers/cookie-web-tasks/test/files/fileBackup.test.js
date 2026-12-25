import { describe, expect, it, vi } from 'vitest';
import { copyMissingFiles } from '../../src/files/fileBackup.js';
import { memoryBucket } from './memoryBucket.js';

describe('copying stored files to the backup bucket', () => {
  it('copies what the backup lacks, with its type and a checksum for R2 to verify', async () => {
    const files = memoryBucket({ 'documents/a': 'one', 'user/b': 'two' });
    const backup = memoryBucket({ 'user/b': 'two' });

    const { summary } = await copyMissingFiles(files, backup, vi.fn());

    expect(summary).toEqual({ copied: 1, waiting: 0, failed: 0, differing: 0 });
    expect(backup.contents()).toEqual({ 'documents/a': 'one', 'user/b': 'two' });
    expect(backup.put).toHaveBeenCalledOnce();
    expect(backup.put.mock.calls[0][2]).toEqual({
      httpMetadata: { contentType: 'text/plain' },
      customMetadata: { from: 'documents/a' },
      md5: 'md5-of-one',
    });
  });

  it('reads every page of both buckets', async () => {
    const all = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`user/${i}`, 'x']));
    const files = memoryBucket(all, { pageSize: 2 });
    const backup = memoryBucket(all, { pageSize: 2 });

    const { summary } = await copyMissingFiles(files, backup, vi.fn());

    expect(summary.copied).toBe(0);
    expect(backup.put).not.toHaveBeenCalled();
  });

  it('never overwrites a copy, and counts one that no longer matches', async () => {
    const files = memoryBucket({ 'user/a': 'changed since' });
    const backup = memoryBucket({ 'user/a': 'original' });

    const { summary } = await copyMissingFiles(files, backup, vi.fn());

    expect(summary).toMatchObject({ copied: 0, differing: 1 });
    expect(backup.contents()).toEqual({ 'user/a': 'original' });
  });

  it('stops at the limit and leaves the rest for the next run', async () => {
    const files = memoryBucket({ 'user/a': '1', 'user/b': '2', 'user/c': '3' });
    const backup = memoryBucket();

    expect((await copyMissingFiles(files, backup, vi.fn(), 2)).summary).toMatchObject({
      copied: 2,
      waiting: 1,
    });
    expect((await copyMissingFiles(files, backup, vi.fn(), 2)).summary).toMatchObject({
      copied: 1,
      waiting: 0,
    });
  });

  it('carries on past a file that fails, and reports once however many do', async () => {
    const files = memoryBucket({ 'user/a': '1', 'user/b': '2', 'user/c': '3' });
    const backup = memoryBucket();
    const failure = new Error('storage outage');
    backup.put.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    const report = vi.fn();

    const { summary } = await copyMissingFiles(files, backup, report);

    expect(summary).toMatchObject({ copied: 1, failed: 2 });
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(failure);
  });

  it('skips a file deleted since it was listed', async () => {
    const files = memoryBucket({ 'user/a': '1' });
    files.get.mockResolvedValueOnce(null);
    const backup = memoryBucket();

    const { summary } = await copyMissingFiles(files, backup, vi.fn());

    expect(summary).toMatchObject({ copied: 0, failed: 0 });
    expect(backup.put).not.toHaveBeenCalled();
  });
});
