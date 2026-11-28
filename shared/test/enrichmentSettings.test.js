import { describe, expect, test } from 'vitest';
import {
  DEFAULT_ENRICHMENT_SETTINGS,
  normalizeEnrichmentSettings,
  validateEnrichmentSettings,
} from '../enrichmentSettings.js';

describe('enrichment settings', () => {
  test.each([null, 'settings', []])('rejects non-object settings: %j', (input) => {
    expect(validateEnrichmentSettings(input)).toEqual({
      error: 'enrichmentSettings must be an object',
    });
  });

  test.each([null, 'schedule', []])('rejects non-object schedules: %j', (schedule) => {
    expect(validateEnrichmentSettings({ model: 'gpt-6-luna', schedule })).toEqual({
      error: 'schedule must be an object',
    });
  });

  test.each([
    ['enabled', 'yes', 'schedule.enabled must be a boolean'],
    ['days', null, 'schedule.days must contain supported days'],
    ['days', [], 'schedule.days must contain supported days'],
    ['days', ['holiday'], 'schedule.days must contain supported days'],
    ['intervalHours', 5, 'schedule.intervalHours is not supported'],
    ['timezone', 'UTC', 'schedule.timezone must be Europe/London'],
  ])('rejects invalid schedule %s = %j', (field, value, error) => {
    const input = normalizeEnrichmentSettings();
    input.schedule[field] = value;
    expect(validateEnrichmentSettings(input)).toEqual({ error });
  });

  test.each(['startHour', 'endHour'])('rejects invalid %s boundaries', (field) => {
    for (const value of [-1, 24, 1.5, '9']) {
      const input = normalizeEnrichmentSettings();
      input.schedule[field] = value;
      expect(validateEnrichmentSettings(input)).toEqual({
        error: 'schedule hours must be between 0 and 23, with start before end',
      });
    }
  });

  test('normalizes duplicate days and defaults the omitted timezone', () => {
    const input = normalizeEnrichmentSettings();
    input.schedule.days = ['sun', 'mon', 'sun'];
    expect(
      validateEnrichmentSettings({
        ...input,
        schedule: { ...input.schedule, timezone: undefined },
      }),
    ).toEqual({
      value: {
        ...input,
        schedule: { ...input.schedule, days: ['mon', 'sun'], timezone: 'Europe/London' },
      },
    });
  });

  test('repairs invalid persisted fields using the configured fallback model', () => {
    const normalized = normalizeEnrichmentSettings(
      { model: 'unknown', schedule: { days: ['invalid'], startHour: -1, endHour: 24 } },
      'gpt-6.1-terra',
    );
    expect(normalized).toEqual({ ...DEFAULT_ENRICHMENT_SETTINGS, model: 'gpt-6.1-terra' });
    normalized.schedule.days.pop();
    expect(DEFAULT_ENRICHMENT_SETTINGS.schedule.days).toHaveLength(7);
  });

  test.each(['gpt-5-nano', 'gpt-5.6-luna', 'gpt-4.1-nano'])(
    'reads settings saved with the retired %s back as the default model',
    (model) => {
      const saved = { ...normalizeEnrichmentSettings(), model };
      expect(normalizeEnrichmentSettings(saved).model).toBe('gpt-6-luna');
      expect(validateEnrichmentSettings(saved)).toEqual({ error: 'model is not supported' });
    },
  );

  test('defaults to GPT-6 Luna every hour from 09:00 through 19:00 UK time', () => {
    expect(normalizeEnrichmentSettings()).toEqual(DEFAULT_ENRICHMENT_SETTINGS);
    expect(DEFAULT_ENRICHMENT_SETTINGS.schedule).toMatchObject({
      enabled: true,
      startHour: 9,
      endHour: 19,
      intervalHours: 1,
      timezone: 'Europe/London',
    });
  });

  test('validates supported models and coherent schedules', () => {
    const input = normalizeEnrichmentSettings();
    expect(validateEnrichmentSettings(input)).toEqual({ value: input });
    expect(validateEnrichmentSettings({ ...input, model: 'unknown' }).error).toMatch(/model/);
    expect(
      validateEnrichmentSettings({
        ...input,
        schedule: { ...input.schedule, startHour: 20, endHour: 9 },
      }).error,
    ).toMatch(/hours/);
  });
});
