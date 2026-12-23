// The API contracts: what the Workers return (and, where they validate one,
// what they accept) on the routes Cookie-Web uses most. Each is a zod schema
// derived from the handler's own output. Fields a client reads are typed;
// objects accept keys they do not name, so a new field never breaks one.
//
// They are checked in tests only: every Worker's tests run real handler
// output through expectContract (shared/test/contracts.js). Nothing here runs
// in a Worker. `npm run contracts` writes the JSON Schema bundle
// contracts/api.schema.json, which Cookie-Web vendors to check its fake API.
// Change a response shape and you change its schema here, regenerate, and
// update Cookie-Web's fake API to match.
import { z } from 'zod';
import { calendarEventsList } from './calendar.js';
import { timelineItems } from './timeline.js';
import { errorBody } from './common.js';
import {
  documentCreated,
  documentDetail,
  documentMentions,
  documentOutgoingLinks,
  documentUpdateRequest,
  documentUpdated,
  documentVersionDetail,
  documentVersionRestored,
  documentVersionSaved,
  documentVersionsList,
  documentsMeta,
  documentsPage,
  documentsSearch,
  documentsWorkspace,
  relatedDocuments,
} from './documents.js';
import {
  draftConflict,
  draftDetail,
  draftSaveRequest,
  draftSaved,
  draftStar,
  draftStarRequest,
  draftsList,
} from './drafts.js';
import {
  emailExpirySettings,
  emailExpiryUpdate,
  emailsList,
  journalEmails,
  emailsState,
  searchEmails,
  searchResults,
} from './emails.js';
import {
  messageCalendarInvite,
  messageDetail,
  messageExpiry,
  messagePatch,
  messagePatchRequest,
  snoozeTasks,
} from './messages.js';
import {
  eveningReview,
  taskItemCreateRequest,
  taskItemDetail,
  taskItemResponse,
  taskItemUpdateRequest,
  taskItemsCalendar,
  taskItemsList,
  taskItemsPage,
} from './tasks.js';

/**
 * @typedef {{
 *   worker: string,
 *   method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
 *   path: string,
 *   kind: 'response' | 'request',
 *   status?: number,
 *   schema: z.ZodType,
 * }} Contract
 */

/** @param {Omit<Contract, 'kind'>} contract @returns {Contract} */
const response = (contract) => ({ kind: 'response', status: 200, ...contract });
/** @param {Omit<Contract, 'kind' | 'status'>} contract @returns {Contract} */
const request = (contract) => ({ kind: 'request', ...contract });

const EMAILS = 'cookie-web-emails';
const SEARCH = 'cookie-web-search';
const MESSAGES = 'cookie-web-messages';
const DRAFTS = 'cookie-web-drafts';
const TASKS = 'cookie-web-tasks';
const CALENDAR = 'cookie-web-calendar';

/** Every contract by name. Names are stable: Cookie-Web refers to them. */
export const contracts = /** @type {const} */ ({
  error: response({ worker: '*', method: 'GET', path: '*', status: 400, schema: errorBody }),

  'emails.list': response({ worker: EMAILS, method: 'GET', path: '/emails', schema: emailsList }),
  'emails.journal': response({
    worker: EMAILS,
    method: 'GET',
    path: '/emails/journal',
    schema: journalEmails,
  }),
  'emails.state': response({
    worker: EMAILS,
    method: 'GET',
    path: '/emails/state',
    schema: emailsState,
  }),
  'emails.expiry': response({
    worker: EMAILS,
    method: 'GET',
    path: '/emails/expiry',
    schema: emailExpirySettings,
  }),
  'emails.expiry.update.request': request({
    worker: EMAILS,
    method: 'PUT',
    path: '/emails/expiry',
    schema: emailExpiryUpdate,
  }),
  'emails.expiry.update': response({
    worker: EMAILS,
    method: 'PUT',
    path: '/emails/expiry',
    schema: emailExpirySettings,
  }),
  'search.emails': response({
    worker: SEARCH,
    method: 'GET',
    path: '/search?ids=',
    schema: searchEmails,
  }),
  'search.results': response({
    worker: SEARCH,
    method: 'GET',
    path: '/search?scope=&q=',
    schema: searchResults,
  }),
  'timeline.items': response({
    worker: SEARCH,
    method: 'GET',
    path: '/timeline?from=&to=',
    schema: timelineItems,
  }),

  'messages.snoozeTasks': response({
    worker: MESSAGES,
    method: 'GET',
    path: '/messages/snooze-tasks',
    schema: snoozeTasks,
  }),
  'messages.get': response({
    worker: MESSAGES,
    method: 'GET',
    path: '/messages',
    schema: messageDetail,
  }),
  'messages.calendarInvite': response({
    worker: MESSAGES,
    method: 'GET',
    path: '/messages/calendar-invite',
    schema: messageCalendarInvite,
  }),
  'messages.expiry': response({
    worker: MESSAGES,
    method: 'GET',
    path: '/messages/expiry',
    schema: messageExpiry,
  }),
  'messages.patch.request': request({
    worker: MESSAGES,
    method: 'PATCH',
    path: '/messages',
    schema: messagePatchRequest,
  }),
  'messages.patch': response({
    worker: MESSAGES,
    method: 'PATCH',
    path: '/messages',
    schema: messagePatch,
  }),

  'drafts.list': response({ worker: DRAFTS, method: 'GET', path: '/drafts', schema: draftsList }),
  'drafts.get': response({
    worker: DRAFTS,
    method: 'GET',
    path: '/drafts/:id',
    schema: draftDetail,
  }),
  'drafts.save.request': request({
    worker: DRAFTS,
    method: 'PATCH',
    path: '/drafts/:id',
    schema: draftSaveRequest,
  }),
  'drafts.create': response({
    worker: DRAFTS,
    method: 'POST',
    path: '/drafts',
    status: 201,
    schema: draftSaved,
  }),
  'drafts.update': response({
    worker: DRAFTS,
    method: 'PATCH',
    path: '/drafts/:id',
    schema: draftSaved,
  }),
  'drafts.update.conflict': response({
    worker: DRAFTS,
    method: 'PATCH',
    path: '/drafts/:id',
    status: 409,
    schema: draftConflict,
  }),
  'drafts.star.request': request({
    worker: DRAFTS,
    method: 'PUT',
    path: '/drafts/:id/star',
    schema: draftStarRequest,
  }),
  'drafts.star': response({
    worker: DRAFTS,
    method: 'PUT',
    path: '/drafts/:id/star',
    schema: draftStar,
  }),

  'tasks.evening': response({
    worker: TASKS,
    method: 'GET',
    path: '/tasks/evening',
    schema: eveningReview,
  }),
  'taskItems.list': response({
    worker: TASKS,
    method: 'GET',
    path: '/task-items',
    schema: taskItemsList,
  }),
  'taskItems.page': response({
    worker: TASKS,
    method: 'GET',
    path: '/task-items?view=page',
    schema: taskItemsPage,
  }),
  'taskItems.detail': response({
    worker: TASKS,
    method: 'GET',
    path: '/task-items?view=detail',
    schema: taskItemDetail,
  }),
  'taskItems.calendar': response({
    worker: TASKS,
    method: 'GET',
    path: '/task-items?view=calendar',
    schema: taskItemsCalendar,
  }),
  'taskItems.create.request': request({
    worker: TASKS,
    method: 'POST',
    path: '/task-items',
    schema: taskItemCreateRequest,
  }),
  'taskItems.create': response({
    worker: TASKS,
    method: 'POST',
    path: '/task-items',
    status: 201,
    schema: taskItemResponse,
  }),
  'taskItems.update.request': request({
    worker: TASKS,
    method: 'PATCH',
    path: '/task-items',
    schema: taskItemUpdateRequest,
  }),
  'taskItems.update': response({
    worker: TASKS,
    method: 'PATCH',
    path: '/task-items',
    schema: taskItemResponse,
  }),

  'documents.workspace': response({
    worker: TASKS,
    method: 'GET',
    path: '/documents',
    schema: documentsWorkspace,
  }),
  'documents.get': response({
    worker: TASKS,
    method: 'GET',
    path: '/documents?id=',
    schema: documentDetail,
  }),
  'documents.page': response({
    worker: TASKS,
    method: 'GET',
    path: '/documents?view=page',
    schema: documentsPage,
  }),
  'documents.meta': response({
    worker: TASKS,
    method: 'GET',
    path: '/documents?view=meta',
    schema: documentsMeta,
  }),
  'documents.search': response({
    worker: TASKS,
    method: 'GET',
    path: '/documents?q=',
    schema: documentsSearch,
  }),
  'documents.create': response({
    worker: TASKS,
    method: 'POST',
    path: '/documents',
    status: 201,
    schema: documentCreated,
  }),
  'documents.update.request': request({
    worker: TASKS,
    method: 'PATCH',
    path: '/documents',
    schema: documentUpdateRequest,
  }),
  'documents.update': response({
    worker: TASKS,
    method: 'PATCH',
    path: '/documents',
    schema: documentUpdated,
  }),
  'documents.versions.list': response({
    worker: TASKS,
    method: 'GET',
    path: '/documents/versions?document=',
    schema: documentVersionsList,
  }),
  'documents.versions.get': response({
    worker: TASKS,
    method: 'GET',
    path: '/documents/versions?id=',
    schema: documentVersionDetail,
  }),
  'documents.versions.name': response({
    worker: TASKS,
    method: 'POST',
    path: '/documents/versions',
    status: 201,
    schema: documentVersionSaved,
  }),
  'documents.versions.rename': response({
    worker: TASKS,
    method: 'PATCH',
    path: '/documents/versions',
    schema: documentVersionSaved,
  }),
  'documents.versions.restore': response({
    worker: TASKS,
    method: 'POST',
    path: '/documents/versions/restore',
    schema: documentVersionRestored,
  }),
  'documents.related': response({
    worker: TASKS,
    method: 'GET',
    path: '/documents/related?document=',
    schema: relatedDocuments,
  }),
  'documents.links.mentions': response({
    worker: TASKS,
    method: 'GET',
    path: '/documents/links?type=&id=',
    schema: documentMentions,
  }),
  'documents.links.outgoing': response({
    worker: TASKS,
    method: 'GET',
    path: '/documents/links?document=',
    schema: documentOutgoingLinks,
  }),

  'calendarEvents.list': response({
    worker: CALENDAR,
    method: 'GET',
    path: '/calendar-events',
    schema: calendarEventsList,
  }),
});

/** @typedef {keyof typeof contracts} ContractName */

/**
 * The JSON Schema bundle Cookie-Web vendors: every contract's schema under
 * $defs, and the route each one describes.
 */
function buildJsonSchemaBundle() {
  const names = /** @type {ContractName[]} */ (Object.keys(contracts)).sort();
  /** @type {Record<string, unknown>} */
  const defs = {};
  /** @type {Record<string, unknown>} */
  const routes = {};
  for (const name of names) {
    const { schema, ...route } = contracts[name];
    // One $schema for the bundle, at its root.
    const json = z.toJSONSchema(schema);
    delete json.$schema;
    defs[name] = json;
    routes[name] = { ...route, $ref: `#/$defs/${name}` };
  }
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'Cookie Worker API contracts',
    description:
      'Generated from Cookie-Worker shared/contracts by `npm run contracts`; do not edit by hand. ' +
      'Objects allow properties they do not list.',
    routes,
    $defs: defs,
  };
}

/** contracts/api.schema.json as `npm run contracts` writes it. */
export function renderJsonSchemaBundle() {
  return `${JSON.stringify(buildJsonSchemaBundle(), null, 2)}\n`;
}
