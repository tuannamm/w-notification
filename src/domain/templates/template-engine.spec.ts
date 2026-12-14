import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NotificationConfigError,
  TemplateRenderError,
  loadTemplatesFromFile,
  parseTemplates,
  renderTemplate,
} from './template-engine';

describe('template-engine', () => {
  it('parses valid templates and extracts required placeholders', () => {
    const registry = parseTemplates({
      'item.assigned': {
        title: 'Assigned: {{title}}',
        body: 'Item {{title}} (#{{count}}) in {{group}}',
      },
      'simple.notice': {
        title: 'Hello',
        body: 'No placeholders here',
      },
    });

    expect(registry.size).toBe(2);
    const assigned = registry.get('item.assigned')!;
    expect([...assigned.requiredParams].sort()).toEqual([
      'count',
      'group',
      'title',
    ]);
    expect(registry.get('simple.notice')!.requiredParams.size).toBe(0);
  });

  it.each([
    ['null', null],
    ['array', []],
    ['empty object', {}],
    ['invalid key with spaces', { 'bad key': { title: 'a', body: 'b' } }],
    ['unknown property', { 'ok.key': { title: 'a', body: 'b', extra: 1 } }],
    ['blank title', { 'ok.key': { title: '   ', body: 'b' } }],
    ['blank body', { 'ok.key': { title: 'a', body: '' } }],
    ['unclosed placeholder', { 'ok.key': { title: 'Hi {{name', body: 'b' } }],
    ['unmatched closing braces', { 'ok.key': { title: 'Hi}}', body: 'b' } }],
    ['empty placeholder', { 'ok.key': { title: 'Hi {{}}', body: 'b' } }],
    ['dotted placeholder', { 'ok.key': { title: 'a', body: '{{a.b}}' } }],
    ['nested braces', { 'ok.key': { title: 'a', body: '{{a{{b}}}}' } }],
    ['unsafe param', { 'ok.key': { title: 'a', body: '{{__proto__}}' } }],
  ])('rejects invalid template config (%s)', (_label, raw) => {
    expect(() => parseTemplates(raw)).toThrow(NotificationConfigError);
  });

  it('loads valid JSON templates file and fails on missing or corrupt files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wnotif-tpl-'));
    try {
      const validPath = join(dir, 'templates.json');
      writeFileSync(
        validPath,
        JSON.stringify({
          'item.created': { title: 'Created', body: 'Item {{name}}' },
        }),
      );
      const reg = loadTemplatesFromFile(validPath);
      expect(reg.has('item.created')).toBe(true);

      const badJsonPath = join(dir, 'bad.json');
      writeFileSync(badJsonPath, '{not valid json');
      expect(() => loadTemplatesFromFile(badJsonPath)).toThrow(
        NotificationConfigError,
      );

      expect(() => loadTemplatesFromFile(join(dir, 'missing.json'))).toThrow(
        NotificationConfigError,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders string and numeric params without double interpolation', () => {
    const registry = parseTemplates({
      'item.updated': {
        title: 'Item {{label}}',
        body: 'Count {{count}} — note: {{note}}',
      },
    });

    const rendered = renderTemplate(registry, 'item.updated', {
      label: '{{note}}',
      count: 42,
      note: 'A long note '.repeat(50).trim(),
    });

    expect(rendered.title).toBe('Item {{note}}');
    expect(rendered.body).toContain('Count 42 — note: A long note');
  });

  it('selects configured text from an event field and preserves the fallback', () => {
    const registry = parseTemplates({
      notice: {
        title: 'Notice',
        body: '{{reason}}',
        select: {
          reason: { field: 'data.code', values: { SYSTEM: 'Translated' } },
        },
      },
    });
    const render = (data: unknown) =>
      renderTemplate(registry, 'notice', { reason: 'Human text' }, { data })
        .body;
    expect(render({ code: 'SYSTEM' })).toBe('Translated');
    expect(render({ code: null })).toBe('Human text');
    expect(render({})).toBe('Human text');
    expect(render({ code: 'UNKNOWN' })).toBe('Human text');
    expect(render({ code: 'toString' })).toBe('Human text');
    expect(() =>
      parseTemplates({
        notice: {
          title: 'N',
          body: '{{reason}}',
          select: { reason: { field: 'data.__proto__.x', values: { A: 'A' } } },
        },
      }),
    ).toThrow(NotificationConfigError);
  });

  it('throws TemplateRenderError for unknown template or missing/invalid params', () => {
    const registry = parseTemplates({
      'item.assigned': { title: 'Hi', body: 'Item {{name}}' },
    });

    expect(() => renderTemplate(registry, 'missing.key', {})).toThrow(
      TemplateRenderError,
    );
    try {
      renderTemplate(registry, 'missing.key', {});
    } catch (err) {
      expect((err as TemplateRenderError).reason).toBe('unknown-template');
    }

    try {
      renderTemplate(registry, 'item.assigned', {});
      throw new Error('expected error');
    } catch (err) {
      expect(err).toBeInstanceOf(TemplateRenderError);
      expect((err as TemplateRenderError).reason).toBe(
        'missing-template-param',
      );
    }

    try {
      renderTemplate(registry, 'item.assigned', { name: Number.NaN });
      throw new Error('expected error');
    } catch (err) {
      expect(err).toBeInstanceOf(TemplateRenderError);
      expect((err as TemplateRenderError).reason).toBe(
        'invalid-template-param',
      );
    }
  });

  describe('parameter format (date & plural)', () => {
    it('formats ISO dates in UTC across styles and falls back safely on invalid/non-ISO dates', () => {
      const registry = parseTemplates({
        'due.ddmm': {
          title: 'Due {{dueDate}}',
          body: '{{dueDate}}',
          format: { dueDate: { type: 'date', style: 'dd/MM' } },
        },
        'due.ddmmyyyy': {
          title: 'Due',
          body: '{{dueDate}}',
          format: { dueDate: { type: 'date', style: 'dd/MM/yyyy' } },
        },
        'due.mmdd': {
          title: 'Due',
          body: '{{dueDate}}',
          format: { dueDate: { type: 'date', style: 'MM/dd' } },
        },
        'due.mmddyyyy': {
          title: 'Due',
          body: '{{dueDate}}',
          format: { dueDate: { type: 'date', style: 'MM/dd/yyyy' } },
        },
        'due.monthDay': {
          title: 'Due',
          body: '{{dueDate}}',
          format: { dueDate: { type: 'date', style: 'monthDay', locale: 'en' } },
        },
        'due.short': {
          title: 'Due',
          body: '{{dueDate}}',
          format: { dueDate: { type: 'date', style: 'short' } },
        },
        'due.medium': {
          title: 'Due',
          body: '{{dueDate}}',
          format: { dueDate: { type: 'date', style: 'medium' } },
        },
      });

      expect(
        renderTemplate(registry, 'due.ddmm', { dueDate: '2026-12-15' }),
      ).toEqual({ title: 'Due 15/12', body: '15/12' });
      expect(
        renderTemplate(registry, 'due.ddmm', {
          dueDate: '2026-01-05T00:00:00.000Z',
        }).body,
      ).toBe('05/01');
      expect(
        renderTemplate(registry, 'due.ddmmyyyy', { dueDate: '2026-01-05' }).body,
      ).toBe('05/01/2026');
      expect(
        renderTemplate(registry, 'due.mmdd', { dueDate: '2026-01-05' }).body,
      ).toBe('01/05');
      expect(
        renderTemplate(registry, 'due.mmddyyyy', { dueDate: '2026-01-05' }).body,
      ).toBe('01/05/2026');
      expect(
        renderTemplate(registry, 'due.monthDay', { dueDate: '2026-12-15' }).body,
      ).toBe('Dec 15');
      expect(
        renderTemplate(registry, 'due.monthDay', { dueDate: '2026-01-05' }).body,
      ).toBe('Jan 5');
      expect(
        renderTemplate(
          registry,
          'due.short',
          { dueDate: '2026-12-15' },
          undefined,
          'en',
        ).body,
      ).toBe('12/15/26');
      expect(
        renderTemplate(
          registry,
          'due.medium',
          { dueDate: '2026-12-15' },
          undefined,
          'en',
        ).body,
      ).toBe('Dec 15, 2026');

      // Invalid/rollover calendar dates fall back to raw string
      expect(
        renderTemplate(registry, 'due.ddmm', { dueDate: '2026-02-30' }).body,
      ).toBe('2026-02-30');
      expect(
        renderTemplate(registry, 'due.ddmm', { dueDate: 'not-a-date' }).body,
      ).toBe('not-a-date');

      // Non-string date param throws TemplateRenderError('invalid-template-param')
      expect(() =>
        renderTemplate(registry, 'due.ddmm', { dueDate: 12345 }),
      ).toThrow(
        expect.objectContaining({
          name: 'TemplateRenderError',
          reason: 'invalid-template-param',
        }),
      );
    });

    it('formats plural params using Intl.PluralRules and runtime locale fallback without double interpolation', () => {
      const registry = parseTemplates({
        'task.due_soon': {
          title: 'Due: {{title}}',
          body: '{{title}} in {{daysLeft}} ({{dueDate}})',
          format: {
            daysLeft: {
              type: 'plural',
              zero: 'today',
              one: '{{value}} day',
              other: '{{value}} days',
            },
            dueDate: {
              type: 'date',
              style: 'monthDay',
            },
          },
        },
      });

      expect(
        renderTemplate(
          registry,
          'task.due_soon',
          { title: '{{daysLeft}}', daysLeft: 1, dueDate: '2026-12-15' },
          undefined,
          'en',
        ),
      ).toEqual({
        title: 'Due: {{daysLeft}}',
        body: '{{daysLeft}} in 1 day (Dec 15)',
      });
      expect(
        renderTemplate(
          registry,
          'task.due_soon',
          { title: 'Task', daysLeft: 2, dueDate: '2026-12-15' },
          undefined,
          'en',
        ).body,
      ).toBe('Task in 2 days (Dec 15)');
      expect(
        renderTemplate(
          registry,
          'task.due_soon',
          { title: 'Task', daysLeft: 3, dueDate: '2026-01-05' },
          undefined,
          'en',
        ).body,
      ).toBe('Task in 3 days (Jan 5)');
      expect(
        renderTemplate(
          registry,
          'task.due_soon',
          { title: 'Task', daysLeft: 0, dueDate: '2026-12-15' },
          undefined,
          'en',
        ).body,
      ).toBe('Task in 0 days (Dec 15)');

      expect(() =>
        renderTemplate(registry, 'task.due_soon', {
          title: 'Task',
          daysLeft: '2',
          dueDate: '2026-12-15',
        }),
      ).toThrow(
        expect.objectContaining({
          name: 'TemplateRenderError',
          reason: 'invalid-template-param',
        }),
      );
    });

    it.each([
      [
        'format not an object',
        { notice: { title: 'N', body: '{{d}}', format: [] } },
      ],
      [
        'format param not in requiredParams',
        {
          notice: {
            title: 'N',
            body: 'Static',
            format: { d: { type: 'date', style: 'dd/MM' } },
          },
        },
      ],
      [
        'unknown format type',
        {
          notice: {
            title: 'N',
            body: '{{d}}',
            format: { d: { type: 'currency' } },
          },
        },
      ],
      [
        'invalid date style',
        {
          notice: {
            title: 'N',
            body: '{{d}}',
            format: { d: { type: 'date', style: 'iso' } },
          },
        },
      ],
      [
        'invalid date locale tag',
        {
          notice: {
            title: 'N',
            body: '{{d}}',
            format: { d: { type: 'date', style: 'dd/MM', locale: 'en_US' } },
          },
        },
      ],
      [
        'extra key in date format',
        {
          notice: {
            title: 'N',
            body: '{{d}}',
            format: { d: { type: 'date', style: 'dd/MM', extra: 1 } },
          },
        },
      ],
      [
        'missing other in plural format',
        {
          notice: {
            title: 'N',
            body: '{{n}}',
            format: { n: { type: 'plural', one: '{{value}} day' } },
          },
        },
      ],
      [
        'unknown placeholder in plural format',
        {
          notice: {
            title: 'N',
            body: '{{n}}',
            format: { n: { type: 'plural', other: '{{bad}} days' } },
          },
        },
      ],
      [
        'extra key in plural format',
        {
          notice: {
            title: 'N',
            body: '{{n}}',
            format: {
              n: { type: 'plural', other: '{{value}} days', extra: 'x' },
            },
          },
        },
      ],
    ])('rejects invalid format config (%s)', (_label, raw) => {
      expect(() => parseTemplates(raw)).toThrow(NotificationConfigError);
    });

    it('renders export.completed plural rowCount and export.failed errorCode selectors in vi/en', () => {
      const viRegistry = parseTemplates({
        'export.completed': {
          title: 'Xuất dữ liệu hoàn tất',
          body: 'Tệp {{fileName}} ({{rowCount}} dòng) đã sẵn sàng để tải xuống',
        },
        'export.failed': {
          title: 'Xuất dữ liệu thất bại',
          body: 'Không thể xuất dữ liệu {{type}} ({{format}}): {{errorCode}}',
          select: {
            errorCode: {
              field: 'data.errorCode',
              values: {
                FORBIDDEN: 'Bạn không có quyền xuất dữ liệu này.',
                EXPORT_TOO_LARGE: 'Dữ liệu xuất vượt quá giới hạn dung lượng hoặc số dòng.',
              },
            },
          },
        },
      });
      const enRegistry = parseTemplates({
        'export.completed': {
          title: 'Export ready',
          body: 'File {{fileName}} ({{rowCount}}) is ready to download',
          format: {
            rowCount: {
              type: 'plural',
              locale: 'en',
              one: '{{value}} row',
              other: '{{value}} rows',
            },
          },
        },
        'export.failed': {
          title: 'Export failed',
          body: 'Could not export {{type}} ({{format}}): {{errorCode}}',
          select: {
            errorCode: {
              field: 'data.errorCode',
              values: {
                FORBIDDEN: 'You do not have permission to export this data.',
                EXPORT_TOO_LARGE: 'The export exceeds the maximum size or row limit.',
              },
            },
          },
        },
      });

      expect(
        renderTemplate(
          viRegistry,
          'export.completed',
          { fileName: 'dx-projects.csv', rowCount: 42 },
          undefined,
          'vi',
        ),
      ).toEqual({
        title: 'Xuất dữ liệu hoàn tất',
        body: 'Tệp dx-projects.csv (42 dòng) đã sẵn sàng để tải xuống',
      });
      expect(
        renderTemplate(
          enRegistry,
          'export.completed',
          { fileName: 'dx-projects.csv', rowCount: 0 },
          undefined,
          'en',
        ).body,
      ).toBe('File dx-projects.csv (0 rows) is ready to download');
      expect(
        renderTemplate(
          enRegistry,
          'export.completed',
          { fileName: 'dx-projects.csv', rowCount: 1 },
          undefined,
          'en',
        ).body,
      ).toBe('File dx-projects.csv (1 row) is ready to download');
      expect(
        renderTemplate(
          enRegistry,
          'export.completed',
          { fileName: 'dx-projects.csv', rowCount: 42 },
          undefined,
          'en',
        ).body,
      ).toBe('File dx-projects.csv (42 rows) is ready to download');

      expect(
        renderTemplate(
          viRegistry,
          'export.failed',
          { type: 'projects', format: 'csv', errorCode: 'EXPORT_TOO_LARGE' },
          { data: { errorCode: 'EXPORT_TOO_LARGE' } },
          'vi',
        ).body,
      ).toBe('Không thể xuất dữ liệu projects (csv): Dữ liệu xuất vượt quá giới hạn dung lượng hoặc số dòng.');
      expect(
        renderTemplate(
          enRegistry,
          'export.failed',
          { type: 'projects', format: 'csv', errorCode: 'FORBIDDEN' },
          { data: { errorCode: 'FORBIDDEN' } },
          'en',
        ).body,
      ).toBe('Could not export projects (csv): You do not have permission to export this data.');
      expect(
        renderTemplate(
          enRegistry,
          'export.failed',
          { type: 'projects', format: 'csv', errorCode: 'CUSTOM_UNKNOWN' },
          { data: { errorCode: 'CUSTOM_UNKNOWN' } },
          'en',
        ).body,
      ).toBe('Could not export projects (csv): CUSTOM_UNKNOWN');
    });
  });
});
