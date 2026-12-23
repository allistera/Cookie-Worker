import { createSql, endSql } from '../../../shared/db.js';
import { engines } from './assets.js';
import { extract } from './extract.js';
import { processBatch } from './jobs.js';

export default {
  /** @param {ScheduledController} _event @param {Env & {BLOB_READ_WRITE_TOKEN:string}} env */
  async scheduled(_event, env) {
    const sql = createSql(env.HYPERDRIVE.connectionString);
    try {
      const counts = await processBatch(sql, env, (bytes, start, retry) =>
        extract(bytes, start, engines, retry),
      );
      if (counts.processed || counts.failed) console.log('File indexing batch', counts);
    } finally {
      await endSql(sql);
    }
  },
};
