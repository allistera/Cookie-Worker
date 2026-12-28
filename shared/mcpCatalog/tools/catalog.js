// The Cookie tool catalog, shared by cookie-mcp (which serves it over MCP)
// and cookie-web-automations (which gives it to automation runs). Each tool
// calls the internal API Workers through api.js.
import { tools as calendar } from './calendar.js';
import { tools as commitments } from './commitments.js';
import { tools as documents } from './documents.js';
import { tools as drafts } from './drafts.js';
import { tools as mail } from './mail.js';
import { tools as notifications } from './notifications.js';
import { tools as organise } from './organise.js';
import { tools as tasks } from './tasks.js';

export const COOKIE_TOOLS = [
  ...mail,
  ...commitments,
  ...organise,
  ...drafts,
  ...calendar,
  ...tasks,
  ...documents,
  ...notifications,
];
