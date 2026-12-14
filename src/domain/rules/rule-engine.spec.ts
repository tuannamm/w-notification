import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NotificationConfigError,
  parseTemplates,
} from '../templates/template-engine';
import {
  RuleFieldError,
  evaluateCondition,
  extractRuleExecutionPlan,
  hasPermissionRules,
  isValidEnvelopePath,
  loadRulesFromFile,
  matchRules,
  parseRules,
  resolveEnvelopePath,
  type RuleEvaluationEnvelope,
} from './rule-engine';

describe('rule-engine', () => {
  const templates = parseTemplates({
    'item.assigned': {
      title: 'Assigned',
      body: '{{itemTitle}} in {{groupName}}',
    },
    'request.pending': {
      title: 'Pending',
      body: 'Review {{subjectLabel}}',
    },
    'request.done': {
      title: 'Done',
      body: '{{subjectLabel}}',
    },
  });

  const validRule = {
    event: 'item.assigned',
    version: 1,
    when: [{ field: 'data.silent', notEquals: true }],
    recipients: [{ fromField: 'data.assigneeId' }],
    excludeActor: true,
    template: 'item.assigned',
    params: {
      itemTitle: 'data.itemTitle',
      groupName: 'data.groupName',
    },
    link: {
      type: 'item',
      id: 'data.itemId',
    },
  };

  it('validates envelope paths strictly and blocks prototype pollution segments', () => {
    expect(isValidEnvelopePath('type')).toBe(true);
    expect(isValidEnvelopePath('action')).toBe(true);
    expect(isValidEnvelopePath('actor.type')).toBe(true);
    expect(isValidEnvelopePath('actor.id')).toBe(true);
    expect(isValidEnvelopePath('data.subject.label')).toBe(true);

    expect(isValidEnvelopePath('data.__proto__')).toBe(false);
    expect(isValidEnvelopePath('data.constructor.name')).toBe(false);
    expect(isValidEnvelopePath('data.prototype')).toBe(false);
    expect(isValidEnvelopePath('actor.extra')).toBe(false);
    expect(isValidEnvelopePath('id')).toBe(false);
    expect(isValidEnvelopePath('data')).toBe(false);
    expect(isValidEnvelopePath(' data.x')).toBe(false);
  });

  it('parses valid rules and detects permission rules', () => {
    const rules = parseRules(
      [
        validRule,
        {
          event: 'request.created',
          version: 1,
          recipients: [
            { fromField: 'data.reviewers' },
            {
              permission: 'requests:review',
              when: [{ field: 'data.reviewers', isEmpty: true }],
            },
          ],
          excludeActor: true,
          template: 'request.pending',
          params: { subjectLabel: 'data.subject.label' },
          link: { type: 'data.subject.type', id: 'data.subject.id' },
        },
      ],
      templates,
    );

    expect(rules).toHaveLength(2);
    expect(rules[0].link).toEqual({
      type: 'item',
      typeIsPath: false,
      id: 'data.itemId',
    });
    expect(rules[1].link).toEqual({
      type: 'data.subject.type',
      typeIsPath: true,
      id: 'data.subject.id',
    });
    expect(hasPermissionRules(rules)).toBe(true);
    expect(hasPermissionRules([rules[0]])).toBe(false);
  });

  it.each([
    ['not an array', {}],
    ['bad event format', [{ ...validRule, event: 'ItemAssigned' }]],
    ['non-positive version', [{ ...validRule, version: 0 }]],
    ['unknown rule property', [{ ...validRule, extra: 1 }]],
    ['empty recipients', [{ ...validRule, recipients: [] }]],
    [
      'recipient with both fromField and permission',
      [
        {
          ...validRule,
          recipients: [{ fromField: 'data.a', permission: 'p:r' }],
        },
      ],
    ],
    [
      'recipient with neither fromField nor permission',
      [{ ...validRule, recipients: [{}] }],
    ],
    [
      'condition with multiple operators',
      [
        {
          ...validRule,
          when: [{ field: 'data.x', exists: true, equals: 'a' }],
        },
      ],
    ],
    [
      'condition with unknown operator',
      [{ ...validRule, when: [{ field: 'data.x', matches: '.*' }] }],
    ],
    [
      'condition with non-boolean isEmpty',
      [{ ...validRule, when: [{ field: 'data.x', isEmpty: 'yes' }] }],
    ],
    ['unknown template', [{ ...validRule, template: 'nope.tpl' }]],
    [
      'missing required template param mapping',
      [{ ...validRule, params: { itemTitle: 'data.itemTitle' } }],
    ],
    [
      'unsafe param path',
      [
        {
          ...validRule,
          params: {
            itemTitle: 'data.__proto__',
            groupName: 'data.groupName',
          },
        },
      ],
    ],
    [
      'invalid link id path',
      [{ ...validRule, link: { type: 'item', id: 'plainId' } }],
    ],
  ])('rejects invalid rules config (%s)', (_label, raw) => {
    expect(() => parseRules(raw, templates)).toThrow(NotificationConfigError);
  });

  it('loads rules from file and rejects missing/bad JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wnotif-rules-'));
    try {
      const validPath = join(dir, 'rules.json');
      writeFileSync(validPath, JSON.stringify([validRule]));
      expect(loadRulesFromFile(validPath, templates)).toHaveLength(1);

      const badPath = join(dir, 'bad.json');
      writeFileSync(badPath, '[invalid');
      expect(() => loadRulesFromFile(badPath, templates)).toThrow(
        NotificationConfigError,
      );
      expect(() =>
        loadRulesFromFile(join(dir, 'missing.json'), templates),
      ).toThrow(NotificationConfigError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('evaluates exists, isEmpty, equals, and notEquals conditions accurately', () => {
    const envelope: RuleEvaluationEnvelope = {
      type: 'request',
      action: 'created',
      version: 1,
      actor: { type: 'user', id: 'u-actor' },
      data: {
        emptyArr: [],
        filledArr: ['u-1'],
        blankStr: '   ',
        str: 'hello',
        flag: false,
        nullVal: null,
        nested: { ownerType: 'user' },
      },
    };

    expect(resolveEnvelopePath(envelope, 'type')).toEqual({
      found: true,
      value: 'request',
    });
    expect(resolveEnvelopePath(envelope, 'actor.id')).toEqual({
      found: true,
      value: 'u-actor',
    });
    expect(resolveEnvelopePath(envelope, 'data.toString')).toEqual({
      found: false,
      value: undefined,
    });

    expect(
      evaluateCondition(envelope, { field: 'data.str', exists: true }),
    ).toBe(true);
    expect(
      evaluateCondition(envelope, { field: 'data.nullVal', exists: true }),
    ).toBe(false);
    expect(
      evaluateCondition(envelope, { field: 'data.missing', exists: false }),
    ).toBe(true);

    expect(
      evaluateCondition(envelope, { field: 'data.emptyArr', isEmpty: true }),
    ).toBe(true);
    expect(
      evaluateCondition(envelope, { field: 'data.filledArr', isEmpty: false }),
    ).toBe(true);
    expect(
      evaluateCondition(envelope, { field: 'data.blankStr', isEmpty: true }),
    ).toBe(true);
    expect(
      evaluateCondition(envelope, { field: 'data.flag', isEmpty: true }),
    ).toBe(false);

    expect(
      evaluateCondition(envelope, {
        field: 'data.nested.ownerType',
        equals: 'user',
      }),
    ).toBe(true);
    expect(
      evaluateCondition(envelope, { field: 'data.flag', notEquals: true }),
    ).toBe(true);
    expect(
      evaluateCondition(envelope, { field: 'data.missing', notEquals: true }),
    ).toBe(true);
  });

  it('matches by event, version, and top-level when; extracts string/array recipients and conditional permission', () => {
    const rules = parseRules(
      [
        validRule,
        {
          event: 'request.created',
          version: 1,
          recipients: [
            { fromField: 'data.reviewers' },
            {
              permission: 'requests:review',
              when: [{ field: 'data.reviewers', isEmpty: true }],
            },
          ],
          excludeActor: true,
          template: 'request.pending',
          params: { subjectLabel: 'data.subject.label' },
          link: { type: 'request', id: 'data.requestId' },
        },
      ],
      templates,
    );

    const wrongVersion: RuleEvaluationEnvelope = {
      type: 'item',
      action: 'assigned',
      version: 2,
      actor: { type: 'user', id: 'u-1' },
      data: {},
    };
    expect(matchRules(rules, wrongVersion)).toEqual([]);

    const silentEvent: RuleEvaluationEnvelope = {
      type: 'item',
      action: 'assigned',
      version: 1,
      actor: { type: 'user', id: 'u-1' },
      data: { silent: true },
    };
    expect(matchRules(rules, silentEvent)).toEqual([]);

    const emptyReviewersEvent: RuleEvaluationEnvelope = {
      type: 'request',
      action: 'created',
      version: 1,
      actor: { type: 'user', id: 'u-req' },
      data: {
        requestId: 'req-1',
        subject: { label: 'Entry #1' },
        reviewers: [],
      },
    };
    const [matchedReq] = matchRules(rules, emptyReviewersEvent);
    const planEmpty = extractRuleExecutionPlan(matchedReq, emptyReviewersEvent);
    expect(planEmpty.explicitUserIds).toEqual([]);
    expect(planEmpty.permissions).toEqual(['requests:review']);
    expect(planEmpty.link).toEqual({ type: 'request', id: 'req-1' });

    const withReviewersEvent: RuleEvaluationEnvelope = {
      ...emptyReviewersEvent,
      data: {
        ...emptyReviewersEvent.data,
        reviewers: ['u-rev-1', 'u-rev-2'],
      },
    };
    const planExplicit = extractRuleExecutionPlan(
      matchedReq,
      withReviewersEvent,
    );
    expect(planExplicit.explicitUserIds).toEqual(['u-rev-1', 'u-rev-2']);
    expect(planExplicit.permissions).toEqual([]);
  });

  it('throws RuleFieldError when a matched rule references a missing or invalid field', () => {
    const [rule] = parseRules([validRule], templates);
    const missingParamEnvelope: RuleEvaluationEnvelope = {
      type: 'item',
      action: 'assigned',
      version: 1,
      actor: { type: 'user', id: 'u-1' },
      data: {
        itemId: 'i-1',
        assigneeId: 'u-2',
        itemTitle: 'Title',
      },
    };
    expect(() =>
      extractRuleExecutionPlan(rule, missingParamEnvelope),
    ).toThrow(RuleFieldError);

    const badRecipientEnvelope: RuleEvaluationEnvelope = {
      type: 'item',
      action: 'assigned',
      version: 1,
      actor: { type: 'user', id: 'u-1' },
      data: {
        itemId: 'i-1',
        assigneeId: 12345,
        itemTitle: 'Title',
        groupName: 'Group',
      },
    };
    expect(() =>
      extractRuleExecutionPlan(rule, badRecipientEnvelope),
    ).toThrow(RuleFieldError);
  });

  it.each([
    ['comma injection', 'userA,userB'],
    ['hash injection', 'userA#b'],
    ['colon injection', 'ns:u'],
    ['whitespace padded', ' u-1 '],
    ['empty string', ''],
    ['control char', 'u-1\x07'],
    ['exceeds 128 chars', 'u'.repeat(129)],
  ])(
    'rejects invalid recipient userId (%s) in fromField string and array with RuleFieldError',
    (_label, badId) => {
      const [strRule] = parseRules([validRule], templates);
      expect(() =>
        extractRuleExecutionPlan(strRule, {
          type: 'item',
          action: 'assigned',
          version: 1,
          actor: { type: 'user', id: 'u-1' },
          data: {
            itemId: 'i-1',
            assigneeId: badId,
            itemTitle: 'Title',
            groupName: 'Group',
          },
        }),
      ).toThrow(
        expect.objectContaining({
          name: 'RuleFieldError',
          reason: 'invalid-recipient-field',
        }),
      );

      const [arrRule] = parseRules(
        [
          {
            event: 'request.created',
            version: 1,
            recipients: [{ fromField: 'data.reviewers' }],
            excludeActor: true,
            template: 'request.pending',
            params: { subjectLabel: 'data.subjectLabel' },
          },
        ],
        templates,
      );
      expect(() =>
        extractRuleExecutionPlan(arrRule, {
          type: 'request',
          action: 'created',
          version: 1,
          actor: { type: 'user', id: 'u-1' },
          data: {
            reviewers: ['u-ok', badId],
            subjectLabel: 'Check',
          },
        }),
      ).toThrow(
        expect.objectContaining({
          name: 'RuleFieldError',
          reason: 'invalid-recipient-field',
        }),
      );
    },
  );

  it('extracts nullable conditional recipients (assigneeId + managerId) and rejects non-null invalid ids', () => {
    const dueSoonTemplates = parseTemplates({
      'task.due_soon': {
        title: 'Due soon',
        body: '{{taskKey}} {{title}} {{daysLeft}} {{dueDate}}',
      },
    });
    const [dueSoonRule] = parseRules(
      [
        {
          event: 'task.due_soon',
          version: 1,
          recipients: [
            {
              fromField: 'data.assigneeId',
              when: [{ field: 'data.assigneeId', exists: true }],
            },
            {
              fromField: 'data.managerId',
              when: [{ field: 'data.managerId', exists: true }],
            },
          ],
          excludeActor: false,
          template: 'task.due_soon',
          params: {
            taskKey: 'data.taskKey',
            title: 'data.title',
            dueDate: 'data.dueDate',
            daysLeft: 'data.daysLeft',
          },
          link: { type: 'task', id: 'data.taskId' },
        },
      ],
      dueSoonTemplates,
    );

    const baseData = {
      taskId: 't-1',
      taskKey: 'PRJ-12',
      title: 'Finish API',
      projectId: 'p-1',
      projectName: 'Core',
      dueDate: '2026-12-15',
      daysLeft: 2,
    };
    const makeDueSoonEnvelope = (
      assigneeId: unknown,
      managerId: unknown,
    ): RuleEvaluationEnvelope => ({
      type: 'task',
      action: 'due_soon',
      version: 1,
      actor: { type: 'system', id: 'w-resource-management' },
      data: { ...baseData, assigneeId, managerId },
    });

    const both = extractRuleExecutionPlan(
      dueSoonRule,
      makeDueSoonEnvelope('u-dev', 'u-pm'),
    );
    expect(both.explicitUserIds).toEqual(['u-dev', 'u-pm']);
    expect(both.link).toEqual({ type: 'task', id: 't-1' });

    expect(
      extractRuleExecutionPlan(dueSoonRule, makeDueSoonEnvelope(null, 'u-pm'))
        .explicitUserIds,
    ).toEqual(['u-pm']);
    expect(
      extractRuleExecutionPlan(dueSoonRule, makeDueSoonEnvelope('u-dev', null))
        .explicitUserIds,
    ).toEqual(['u-dev']);
    expect(
      extractRuleExecutionPlan(dueSoonRule, makeDueSoonEnvelope(null, null))
        .explicitUserIds,
    ).toEqual([]);
    expect(
      extractRuleExecutionPlan(dueSoonRule, makeDueSoonEnvelope('u-pm', 'u-pm'))
        .explicitUserIds,
    ).toEqual(['u-pm', 'u-pm']);

    expect(() =>
      extractRuleExecutionPlan(
        dueSoonRule,
        makeDueSoonEnvelope('u-bad,inject', 'u-pm'),
      ),
    ).toThrow(
      expect.objectContaining({
        name: 'RuleFieldError',
        reason: 'invalid-recipient-field',
      }),
    );
  });

  it('extracts exportId, type, format, fileName/errorCode params and export link for export events', () => {
    const exportTemplates = parseTemplates({
      'export.completed': {
        title: 'Export ready',
        body: 'File {{fileName}} ({{rowCount}} rows)',
      },
      'export.failed': {
        title: 'Export failed',
        body: 'Failed {{type}} ({{format}}): {{errorCode}}',
      },
    });
    const exportRules = parseRules(
      [
        {
          event: 'export.completed',
          version: 1,
          recipients: [{ fromField: 'data.requestedBy' }],
          excludeActor: false,
          template: 'export.completed',
          params: {
            exportId: 'data.exportId',
            type: 'data.type',
            format: 'data.format',
            rowCount: 'data.rowCount',
            fileName: 'data.fileName',
          },
          link: { type: 'export', id: 'data.exportId' },
        },
        {
          event: 'export.failed',
          version: 1,
          recipients: [{ fromField: 'data.requestedBy' }],
          excludeActor: false,
          template: 'export.failed',
          params: {
            exportId: 'data.exportId',
            type: 'data.type',
            format: 'data.format',
            errorCode: 'data.errorCode',
          },
          link: { type: 'export', id: 'data.exportId' },
        },
      ],
      exportTemplates,
    );

    const completedEnv: RuleEvaluationEnvelope = {
      type: 'export',
      action: 'completed',
      version: 1,
      actor: { type: 'user', id: 'dx-user-1' },
      data: {
        exportId: 'dx-export-1',
        type: 'project-tasks',
        format: 'xlsx',
        rowCount: 12,
        fileName: 'dx-project-tasks-20261214-1200.xlsx',
        requestedBy: 'dx-user-1',
      },
    };
    const [completedRule] = matchRules(exportRules, completedEnv);
    expect(completedRule).toBeDefined();
    const completedPlan = extractRuleExecutionPlan(completedRule, completedEnv);
    expect(completedPlan.explicitUserIds).toEqual(['dx-user-1']);
    expect(completedPlan.link).toEqual({ type: 'export', id: 'dx-export-1' });
    expect(completedPlan.params).toEqual({
      exportId: 'dx-export-1',
      type: 'project-tasks',
      format: 'xlsx',
      rowCount: 12,
      fileName: 'dx-project-tasks-20261214-1200.xlsx',
    });

    const failedEnv: RuleEvaluationEnvelope = {
      type: 'export',
      action: 'failed',
      version: 1,
      actor: { type: 'user', id: 'dx-user-1' },
      data: {
        exportId: 'dx-export-2',
        type: 'projects',
        format: 'csv',
        errorCode: 'EXPORT_TOO_LARGE',
        requestedBy: 'dx-user-1',
      },
    };
    const [failedRule] = matchRules(exportRules, failedEnv);
    expect(failedRule).toBeDefined();
    const failedPlan = extractRuleExecutionPlan(failedRule, failedEnv);
    expect(failedPlan.explicitUserIds).toEqual(['dx-user-1']);
    expect(failedPlan.link).toEqual({ type: 'export', id: 'dx-export-2' });
    expect(failedPlan.params).toEqual({
      exportId: 'dx-export-2',
      type: 'projects',
      format: 'csv',
      errorCode: 'EXPORT_TOO_LARGE',
    });
  });
});
