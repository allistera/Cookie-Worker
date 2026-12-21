// The one assertion the contract tests use: real handler output must parse
// with its schema in shared/contracts.
import { expect } from 'vitest';
import { contracts } from '../contracts/index.js';

/**
 * Asserts that `body` (a parsed JSON response, or a request body) satisfies
 * the named contract, and returns it for further assertions.
 *
 * @template T
 * @param {import('../contracts/index.js').ContractName} name
 * @param {T} body
 * @returns {T}
 */
export function expectContract(name, body) {
  const contract = contracts[name];
  if (!contract) throw new Error(`No contract named ${name}`);
  const result = contract.schema.safeParse(body);
  if (!result.success) {
    expect.fail(
      `${name} (${contract.method} ${contract.path}) does not match its contract:\n` +
        result.error.issues
          .map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('\n'),
    );
  }
  return body;
}

/**
 * Reads a Response's JSON body and asserts it satisfies the named contract.
 *
 * @param {import('../contracts/index.js').ContractName} name
 * @param {Response} response
 * @returns {Promise<any>}
 */
export async function expectContractResponse(name, response) {
  return expectContract(name, await response.clone().json());
}
