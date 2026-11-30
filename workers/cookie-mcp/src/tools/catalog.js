import { tools as calendar } from './calendar.js';
import { tools as documents } from './documents.js';
import { tools as drafts } from './drafts.js';
import { tools as mail } from './mail.js';
import { tools as organise } from './organise.js';
import { tools as tasks } from './tasks.js';

export const COOKIE_TOOLS = [...mail, ...organise, ...drafts, ...calendar, ...tasks, ...documents];
