// Exercise the real Worker routers and SQL with an authenticated test user.
// The route and status come from the same metadata Cookie-Web vendors.
import { createTaskTree } from '../../workers/cookie-web-tasks/src/tasks/taskItems.js';
import { handleCommitments } from '../../workers/cookie-web-messages/src/commitments.js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { contracts } from '../../shared/contracts/index.js';
import { expectContract, expectContractResponse } from '../../shared/test/contracts.js';
import { createMigratedDatabase, hasTestDatabase } from './index.js';
import { insertUser } from './fixtures.js';
import { seedMailbox } from './mail.js';

const user = crypto.randomUUID();
const address = 'ada@example.com';
const timeZone = 'UTC';
const color = '#1a73e8';
const name = 'Research';
const title = 'Notes';
const today = new Date().toISOString().slice(0, 10);
let db, sql, mail;
const pending = [];
vi.mock('../../shared/db.js', async (importOriginal) => ({
  ...(await importOriginal()),
  withUserSql: (_request, _env, _ctx, _options, handle) => handle(sql, user, 1),
}));

describe.skipIf(!hasTestDatabase())('Cookie-Web API contracts on Postgres', () => {
  beforeAll(async () => {
    db = await createMigratedDatabase('API routes');
    sql = postgres(db.url, { max: 3, onnotice: () => undefined });
    await insertUser(sql, { id: user });
    mail = await seedMailbox(sql, user);
  });
  afterAll(async () => {
    await Promise.all(pending);
    await sql?.end();
    await db?.drop();
  });

  async function call(key, body, parameter = '', query = '') {
    const { worker, method, path, status } = contracts[key];
    const { default: api } = await import(`../../workers/${worker}/src/worker.js`);
    if (body !== undefined) expectContract(key + '.request', body);
    const url = 'https://example.test' + path.replace(':id', parameter) + query;
    const request = new Request(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const response = await api.fetch(
      request,
      { HYPERDRIVE: { connectionString: db.url }, OWNER_EMAIL: user + '@example.test' },
      { waitUntil: (job) => pending.push(job) },
    );
    expect(
      response.status,
      key + ' ' + (response.ok ? '' : (await response.clone().json()).error),
    ).toBe(status);
    return expectContractResponse(key, response);
  }
  it.each([
    'messages.contacts',
    'messages.subscriptions',
    'messages.attachments',
    'messages.commitments',
    'messages.feeds',
    'messages.feedItems',
    'messages.people',
    'messages.readLater',
    'emails.senders',
    'emails.spamRetention',
    'emails.composePreferences',
    'emails.outOfOffice',
    'labels.list',
    'categories.list',
    'rules.list',
    'calendars.list',
    'googleCalendar.status',
    'calendarFeeds.list',
    'tasks.list',
    'taskItems.tree',
    'taskProgress.get',
    'taskActivity.list',
    'taskFilters',
    'taskHabits.list',
    'taskTemplates.list',
    'tasks.dailyNoteSeed',
    'tasks.enrichmentSettings',
    'tasks.interests',
    'todoist',
    'files.list',
    'recycleBin.list',
    'documents.templates',
    'savedViews',
    'spaces.list',
    'automations.list',
    'mcpConnections.list',
    'reminders',
    'ntfy',
    'send.scheduled',
  ])('%s', async (key) => {
    await call(key);
  });
  it('contacts and personal dates', async () => {
    await call('messages.contactInsights.update', { address, notes: 'Met at work' });
    for (const key of ['messages.contactInsights', 'messages.people.detail'])
      await call(key, undefined, '', '?address=' + address);
    await call('messages.people.keepInTouch', { address, action: 'set', days: 30, today });
    const birthday = {
      address,
      kind: 'birthday',
      label: 'Birthday',
      month: 2,
      day: 5,
      year: null,
      repeatsYearly: true,
      today,
    };
    const { date } = await call('messages.people.dates.create', birthday);
    await call('messages.people.dates.update', { ...birthday, id: date.id, day: 6 });
    await call('messages.people');
    await call('messages.people.dates.delete', undefined, '', '?id=' + date.id);
  });
  it('commitment scan on an empty mailbox and a saved commitment', async () => {
    const empty = await insertUser(sql);
    const scan = await handleCommitments(
      new Request('https://example.test/messages/commitments', { method: 'POST' }),
      sql,
      empty,
      'test',
    );
    await expectContractResponse('messages.commitments.scan', scan);
    const [{ id }] =
      await sql`INSERT INTO commitments (user_id,message_id,quote) VALUES (${user},${mail.received},'I will send it') RETURNING id`;
    await call('messages.commitments');
    await call('messages.commitments.update', { id, status: 'completed' });
  });
  it('the generated plan after saving and completing its parent', async () => {
    const saved = await createTaskTree(
      sql,
      user,
      { content: 'Plan', description: null, subtasks: [{ content: 'Book', description: null }] },
      {},
    );
    const { item } = await expectContractResponse('taskItems.generate', saved);
    await call('tasks.action', { id: item.id, action: 'complete', today });
  });
  it('mail actions and private notes', async () => {
    const messageId = mail.received;
    const { note } = await call('messages.notes.create', {
      messageId,
      scope: 'message',
      body: 'Keep',
    });
    await call('messages.notes.update', { id: note.id, body: 'Review' });
    await call('messages.notes', undefined, '', '?messageId=' + messageId);
    await call('messages.readLater.save', { messageId });
    await call('messages.readLater');
    await call('messages.action', { id: messageId, action: 'mute_thread' });
    await call('messages.action', { id: messageId, action: 'mark_not_important' });
  });
  it('mail preferences', async () => {
    await call('emails.spamRetention.update', { spamRetentionDays: 30 });
    await call('emails.composePreferences.update', {
      revision: 0,
      signatureHtml: '',
      snippets: [],
    });
    await call('emails.outOfOffice.update', { action: 'stop' });
    await call('emails.senders.update', { action: 'settings', enabled: true });
    await call('drafts.create', { text: 'Hello' });
  });
  it('labels and rules', async () => {
    const { label } = await call('labels.create', { name, color });
    await call('labels.update', { id: label.id, name: 'Travel plans' });
    const fields = {
      name,
      kind: 'conditions',
      action: 'apply_label',
      label_id: label.id,
      conditions: [{ field: 'subject', operator: 'contains', value: 'Train' }],
      match_type: 'all',
    };
    await call('rules.preview', fields);
    const { rule } = await call('rules.create', fields);
    await call('rules.list');
    await call('rules.update', { id: rule.id, enabled: false });
    await call('rules.delete', { id: rule.id });
    await call('labels.delete', { id: label.id });
  });
  it('categories', async () => {
    const { category } = await call('categories.create', { name, color });
    await call('categories.update', { id: category.id, name: 'Books' });
    await call('categories.delete', { id: category.id });
  });
  it('calendars, events, feeds and availability', async () => {
    const { calendar } = await call('calendars.create', { name, color });
    const { id } = calendar;
    await call('calendars.update', { id, name: 'Training', color });
    const input = { title, date: today, start: '09:00', duration: 30, calendar: id, timeZone };
    const { event } = await call('calendarEvents.create', input);
    await call('calendarEvents.update', { ...input, id: event.id, title: 'New title' });
    await call('calendarAvailability', {
      from: today,
      to: today,
      timeZone,
      confirmFloatingTimes: true,
      interpretationTimeZone: timeZone,
      calendarIds: [id],
    });
    await call('calendarEvents.delete', { id: event.id });
    await call('calendarFeeds.create', { calendarId: id });
    await call('calendarFeeds.list');
    await call('calendarFeeds.delete', { calendarId: id });
    await call('calendars.delete', { id });
  });
  it('task settings and saved views', async () => {
    await call('taskGoals.update', { daily: 3, weekly: 8 });
    await call('taskFilters.update', { revision: 0, filters: [] });
    await call('savedViews.update', { revision: 0, views: [] });
    await call('tasks.interests.update', { interests: ['Science'], personaliseGithub: false });
    await call('tasks.enrichmentSettings.update', await call('tasks.enrichmentSettings'));
    await call('tasks.dailyNoteSeed.update', { blocks: [] });
    await call('reminders.update', { eventMinutes: 10, taskDue: true, timeZone });
  });
  it('projects and task labels', async () => {
    const { project } = await call('projects.create', { name });
    const { id } = project;
    await call('projects.list');
    await call('projects.update', { id, name: 'Study' });
    await call('projects.reorder', { ids: [id] });
    await call('taskItems.count', undefined, '', '&projects=' + id);
    await call('projects.delete', { id });
    const { label } = await call('taskLabels.create', { name, color });
    await call('taskLabels.list');
    await call('taskLabels.update', { id: label.id, name: 'reading' });
    await call('taskLabels.delete', { id: label.id });
  });
  it('task dependencies, comments and batch edits', async () => {
    const { item } = await call('taskItems.create', { content: 'A' });
    const { item: other } = await call('taskItems.create', { content: 'B' });
    const ids = [item.id, other.id];
    const link = { taskId: item.id, blockerId: other.id };
    await call('taskDependencies.create', link);
    await call('taskDependencies.list', undefined, '', '?task=' + item.id);
    await call('taskDependencies.delete', link);
    const { comment } = await call('taskComments.create', { task: item.id, body: 'Note' });
    await call('taskComments.update', { body: 'Details' }, comment.id);
    await call('taskComments.list', undefined, '', '?task=' + item.id);
    await call('taskTemplates.capture', { ids });
    await call('taskItems.reorder', { ids });
    await call('taskItems.batchComplete', { ids, completed: true });
    await call('taskActivity.list');
    await call('taskItems.delete', { id: item.id });
  });
  it('habits', async () => {
    const input = { name, timeZone, days: [1, 2, 3, 4, 5, 6, 7] };
    const { habit } = await call('taskHabits.create', input);
    const { id, revision } = habit;
    const { habit: changed } = await call(
      'taskHabits.update',
      { ...input, revision, name: 'Walk' },
      id,
    );
    const { habit: done } = await call(
      'taskHabits.completion',
      { revision: changed.revision, date: today, completed: true, timeZone },
      id,
    );
    await call('taskHabits.delete', { revision: done.revision }, id);
  });
  it('task templates', async () => {
    const fields = { name, steps: [{ depth: 0, content: 'Read' }] };
    const { template } = await call('taskTemplates.create', fields);
    const { id, revision } = template;
    await call('taskTemplates.list');
    await call('taskTemplates.get', undefined, id);
    const { template: updated } = await call('taskTemplates.update', { ...fields, revision }, id);
    await call('taskTemplates.apply', { revision: updated.revision }, id);
    await call('taskTemplates.delete', { revision: updated.revision }, id);
  });
  it('document folders, tags and templates', async () => {
    for (const kind of ['folder', 'template']) {
      const input = { kind, title, blocks: [] };
      const created = await call('documents.' + kind + '.create', input);
      const { id } = created[kind];
      await call('documents.' + kind + '.update', { ...input, id, title: 'Changed' });
      if (kind === 'template') {
        await call('documents.template', undefined, '', id);
        await call('documents.templates');
      }
      await call('documents.delete', { kind, id });
    }
    await call('documents.tag.update', { kind: 'tag', name, color });
  });
  it('document versions and recycle bin', async () => {
    const { document } = await call('documents.create', { kind: 'document', title });
    const { version } = await call('documents.versions.name', { document: document.id, name });
    await call('documents.versions.rename', { id: version.id, name: 'Original' });
    await call('documents.versions.restore', { id: version.id });
    await call('documents.delete', { kind: 'document', id: document.id });
    const { items } = await call('recycleBin.list');
    const entry = items.find((row) => row.type === 'document');
    await call('recycleBin.restore', { type: entry.type, id: entry.id });
    await call('documents.delete', { kind: 'document', id: document.id });
    await call('recycleBin.delete', { empty: true, type: 'document' });
  });
  it('spaces', async () => {
    const input = { title, icon: 'ms:work', items: [] };
    const { id, revision } = await call('spaces.create', input);
    await call('spaces.get', undefined, id);
    await call('spaces.list');
    const updated = await call('spaces.update', { ...input, revision, title: 'Travel' }, id);
    await call('spaces.delete', { revision: updated.revision }, id);
  });
  it('automations', async () => {
    const { automation } = await call('automations.create', {
      name,
      instruction: 'List overdue tasks',
      trigger: { type: 'cron', expression: '0 0 * * 1', timeZone },
    });
    await call('automations.update', { id: automation.id, enabled: false });
    await call('automations.list');
    await call('automationRuns.list', undefined, '', '?automationId=' + automation.id);
  });
});
