// Rows the migrated schema requires before a suite can write what it tests:
// users, threads and messages with their NOT NULL columns filled in. Each
// takes overrides for the columns a test cares about.

/**
 * @param {any} sql
 * @param {Record<string, any>} [fields]
 * @returns {Promise<string>} the user id
 */
export async function insertUser(sql, fields = {}) {
  const id = fields.id ?? crypto.randomUUID();
  const row = { auth0_sub: `auth0|${id}`, email: `${id}@example.test`, ...fields, id };
  await sql`INSERT INTO users ${sql(row)}`;
  return id;
}

/**
 * @param {any} sql
 * @param {Record<string, any>} [fields]
 * @returns {Promise<string>} the thread id
 */
export async function insertThread(sql, fields = {}) {
  const [{ id }] = await sql`
    INSERT INTO threads ${sql({ last_message_at: new Date(), ...fields })} RETURNING id`;
  return id;
}

/**
 * The screening trigger (0088) decides screening_status on insert, from the
 * owner's sender decisions, so a status given here is set by an update
 * afterwards, as holding or blocking mail later would.
 * @param {any} sql
 * @param {Record<string, any>} [fields] must include user_id and thread_id
 * @returns {Promise<string>} the message id
 */
export async function insertMessage(sql, fields = {}) {
  const { screening_status: screening, ...rest } = fields;
  const row = { from_address: 'sender@example.com', sent_at: new Date(), ...rest };
  const [{ id }] = await sql`INSERT INTO messages ${sql(row)} RETURNING id`;
  if (screening) await sql`UPDATE messages SET screening_status = ${screening} WHERE id = ${id}`;
  return id;
}
