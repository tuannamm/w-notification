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
});
