// Согласование (MC-33, docs/approvals.md): черновик процесса, слова состояний и счётчик в меню.

import { createContext, useContext } from 'react';

import type {
  ApprovalLevel,
  ApprovalProcess,
  ApprovalProcessInput,
  ApprovalRequest,
  ApprovalRequestLevel,
  ApprovalStep,
  Approver,
  FieldMeta,
  ListFilter,
  ObjectDescribe,
  Person,
} from '../api';
import { editableFields, fromFormValue, isReference, toFormValue, type FormValue } from './fields';
import { conditionsKey } from './filters';
import { t } from './i18n';

/** На месте id в адресе страницы процесса, которого ещё нет. */
export const NEW_PROCESS = 'new';
/** Уровней в процессе не больше. */
export const MAX_LEVELS = 20;
export const APPROVALS_PATH = '/approvals';

export const APPROVER_KINDS: { value: Approver['kind']; label: string }[] = [
  { value: 'manager', label: t('The manager of whoever submits') },
  { value: 'user', label: t('User') },
  { value: 'role', label: t('Role') },
  { value: 'group', label: t('Group') },
  { value: 'field', label: t('User in a field of the record') },
];

export const APPROVAL_STEPS: { value: ApprovalStep; label: string }[] = [
  { value: 'submit', label: t('When submitted') },
  { value: 'approve', label: t('When approved') },
  { value: 'reject', label: t('When rejected') },
  { value: 'withdraw', label: t('When recalled or withdrawn by a change') },
];

const NO_CONDITIONS: ListFilter = { conditions: [] };

/** Уровень в редакторе: ключ держит его поля при перестановке. */
export interface LevelDraft {
  key: number;
  level: ApprovalLevel;
}

/** Правка поля: `field` пуст, пока его не выбрали. */
export interface UpdateDraft {
  key: number;
  field: string;
  value: FormValue;
}

export interface ProcessDraft {
  label: string;
  active: boolean;
  condition: ListFilter;
  levels: LevelDraft[];
  updates: Record<ApprovalStep, UpdateDraft[]>;
}

export function newLevel(key: number): LevelDraft {
  return { key, level: { label: '', condition: NO_CONDITIONS, watch: [], approver: { kind: 'manager' }, everyone: false } };
}

/** Поля, которые процесс вправе менять: те же, что пользователь, кроме главной записи. */
export function updatableFields(describe: ObjectDescribe): FieldMeta[] {
  return editableFields(describe).filter((f) => f.type !== 'masterdetail');
}

export function toProcessDraft(process: ApprovalProcess | null, describe: ObjectDescribe): ProcessDraft {
  const fields = updatableFields(describe);
  const updates = Object.fromEntries(
    APPROVAL_STEPS.map(({ value: step }) => [
      step,
      Object.entries(process?.updates[step] ?? {}).flatMap(([name, value], key) => {
        const field = fields.find((f) => f.name === name);
        return field ? [{ key, field: name, value: toFormValue(field, value) }] : [];
      }),
    ]),
  ) as Record<ApprovalStep, UpdateDraft[]>;
  return {
    label: process?.label ?? '',
    active: process?.active ?? true,
    condition: process?.condition ?? NO_CONDITIONS,
    levels: process ? process.levels.map((level, key) => ({ key, level })) : [newLevel(0)],
    updates,
  };
}

/** Записи, на которые ссылаются правки полей: редактору нужны их названия. */
export function updateRecordIds(draft: ProcessDraft, describe: ObjectDescribe): string[] {
  return Object.values(draft.updates)
    .flat()
    .flatMap(({ field, value }) => {
      const meta = describe.fields.find((f) => f.name === field);
      return meta && isReference(meta) && typeof value === 'string' && value !== '' ? [value] : [];
    });
}

/** Другой вид согласующего: выбранный раньше к нему не относится. */
export function withApprover(level: ApprovalLevel, kind: Approver['kind']): ApprovalLevel {
  const approver: Approver = kind === 'manager' ? { kind } : kind === 'field' ? { kind, field: '' } : { kind, id: '' };
  return { ...level, approver, everyone: level.everyone && (kind === 'role' || kind === 'group') };
}

/** Процесс к отправке. Недовыбранное — ошибка с номером уровня: сервер сказал бы то же, но своими словами. */
export function processInput(draft: ProcessDraft, describe: ObjectDescribe): ApprovalProcessInput {
  const fields = updatableFields(describe);
  const updates: ApprovalProcessInput['updates'] = {};
  for (const { value: step, label } of APPROVAL_STEPS) {
    const values: Record<string, unknown> = {};
    for (const { field, value } of draft.updates[step]) {
      const meta = fields.find((f) => f.name === field);
      if (!meta) throw new Error(t('{step}: choose the field to set or remove the line.', { step: label }));
      values[field] = fromFormValue(meta, value);
    }
    if (Object.keys(values).length > 0) updates[step] = values;
  }
  return {
    label: draft.label.trim(),
    active: draft.active,
    condition: draft.condition,
    levels: draft.levels.map(({ level }, index) => {
      const { approver } = level;
      const chosen = approver.kind === 'manager' || (approver.kind === 'field' ? approver.field : approver.id) !== '';
      if (!chosen) throw new Error(t('Level {number}: choose who approves.', { number: index + 1 }));
      return {
        ...(level.id === undefined ? {} : { id: level.id }),
        label: level.label.trim(),
        condition: level.condition,
        watch: level.watch,
        // Имя сервер отдаёт для показа и обратно не принимает.
        approver: 'id' in approver ? { kind: approver.kind, id: approver.id } : approver,
        everyone: level.everyone,
      };
    }),
    updates,
  };
}

/** Всё, что видно в редакторе, одной строкой: по ней узнают несохранённые правки. */
export function processKey(draft: ProcessDraft): string {
  return JSON.stringify([
    draft.label.trim(),
    draft.active,
    conditionsKey(draft.condition),
    draft.levels.map(({ key, level }) => [
      key,
      level.label.trim(),
      conditionsKey(level.condition),
      level.watch,
      level.approver.kind,
      'id' in level.approver ? level.approver.id : 'field' in level.approver ? level.approver.field : '',
      level.everyone,
    ]),
    APPROVAL_STEPS.map(({ value }) => draft.updates[value].map(({ field, value }) => [field, value])),
  ]);
}

/** Кто решает на уровне — словами. `fields` — поля условий с подписями. */
export function describeApprover(level: ApprovalLevel, fields: FieldMeta[]): string {
  const { approver } = level;
  switch (approver.kind) {
    case 'manager':
      return t('manager of whoever submits');
    case 'field':
      return t('user in {field}', { field: fields.find((f) => f.name === approver.field)?.label ?? approver.field });
    case 'user':
      return approver.name ?? t('deleted user');
    default: {
      const name = approver.name ?? (approver.kind === 'role' ? t('deleted role') : t('deleted group'));
      return level.everyone ? t('everyone in {name}', { name }) : name;
    }
  }
}

export const REQUEST_STATUS: Record<ApprovalRequest['status'], string> = {
  pending: t('Waiting for approval'),
  approved: t('Approved'),
  rejected: t('Rejected'),
  recalled: t('Recalled'),
  withdrawn: t('Approved, then changed'),
};

export const LEVEL_STATUS: Record<ApprovalRequestLevel['status'], string> = {
  waiting: t('Not started'),
  pending: t('Waiting'),
  approved: t('Approved'),
  rejected: t('Rejected'),
  skipped: t('Approved before'),
};

/** Уровень, который ждёт решения; `null` — запрос окончен. */
export function currentLevel(request: ApprovalRequest | undefined): ApprovalRequestLevel | null {
  if (request?.status !== 'pending') return null;
  return request.levels.find((level) => level.status === 'pending') ?? null;
}

/** Имена через запятую; удалённый окончательно пользователь — без имени. */
export function peopleNames(people: (Person | null)[]): string {
  return people.map((p) => p?.name ?? t('deleted user')).join(', ');
}

/** Перечитать счётчик в меню: пользователь отправил или решил. Вне приложения (в тестах) — ничего. */
export const ApprovalsChanged = createContext<() => void>(() => {});

export function useApprovalsChanged(): () => void {
  return useContext(ApprovalsChanged);
}
