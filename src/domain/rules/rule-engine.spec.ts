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
});
