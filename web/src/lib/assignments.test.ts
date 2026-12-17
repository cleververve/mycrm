import { describe, expect, it } from 'vitest';

import { ApiError, type RecordShare, type ShareAccess } from '../api';
import {
  afterActionError,
  compareRows,
  focusAfterAction,
  focusAfterRemove,
  ignoreKeyRepeat,
  loadedListApplies,
  withRow,
  withoutRow,
} from './assignments';
import { SHARE_ROWS } from './sharing';

// Операции над перечнем проверяются на строках панели «Sharing»: у неё ключ — Id пользователя,
// порядок — по имени, Remove есть у каждой строки. Строки ролей в этом перечне — в sharing.test.ts,
// перечни ролей пользователя и пользователей роли — в roles.test.ts.

const share = (user_id: string, user_name: string, access: ShareAccess = 'read'): RecordShare => ({
  user_id,
  user_name,
  role_id: null,
  role_name: null,
  deleted: false,
  access,
  created_by_id: 'U0',
  created_by_name: 'Olga',
  created_date: '2026-12-16T10:00:00Z',
});
const ids = (shares: readonly RecordShare[]) => shares.map((s) => s.user_id);
/** Перечень, который нельзя поменять на месте: перечень панели — состояние React. */
const frozen = (...shares: RecordShare[]) => Object.freeze(shares.map((s) => Object.freeze({ ...s })));

const compareShares = (a: RecordShare, b: RecordShare) => compareRows(SHARE_ROWS, a, b);
const withShare = (list: readonly RecordShare[], s: RecordShare) => withRow(SHARE_ROWS, list, s);
const withoutShare = (list: readonly RecordShare[], key: string) => withoutRow(SHARE_ROWS, list, key);
const focusAfterShareRemove = (list: readonly RecordShare[], key: string) =>
  focusAfterRemove(SHARE_ROWS, list, key, () => true);

const ANNA = share('U1', 'Anna');
const DANA = share('U2', 'Dana');
const MIKE = share('U3', 'Mike');

describe('assignments', () => {
  it('orders shares by user name, then by id', () => {
    expect(compareShares(ANNA, DANA)).toBeLessThan(0);
    expect(compareShares(DANA, ANNA)).toBeGreaterThan(0);
    // Имя сравнивается как текст для людей, а не по кодам символов: «anna» раньше «Bob».
    expect(compareShares(share('U9', 'anna'), share('U1', 'Bob'))).toBeLessThan(0);
    expect(compareShares(share('U1', 'Dana'), share('U2', 'Dana'))).toBeLessThan(0);
    expect(compareShares(share('U2', 'Dana'), share('U1', 'Dana'))).toBeGreaterThan(0);
    expect(compareShares(DANA, share('U2', 'Dana', 'edit'))).toBe(0);
  });

  it('inserts a new share in name order', () => {
    expect(ids(withShare(frozen(), DANA))).toEqual(['U2']);
    expect(ids(withShare(frozen(DANA, MIKE), ANNA))).toEqual(['U1', 'U2', 'U3']);
    expect(ids(withShare(frozen(ANNA, MIKE), DANA))).toEqual(['U1', 'U2', 'U3']);
    expect(ids(withShare(frozen(ANNA, DANA), MIKE))).toEqual(['U1', 'U2', 'U3']);
    // Тёзки — по Id.
    expect(ids(withShare([share('U1', 'Dana'), share('U3', 'Dana')], share('U2', 'Dana')))).toEqual(['U1', 'U2', 'U3']);
  });

  it('does not reorder the rows the server sent', () => {
    // Сервер сортирует по своим правилам; новая строка встаёт перед первой, что идёт после неё.
    expect(ids(withShare([MIKE, ANNA], DANA))).toEqual(['U2', 'U3', 'U1']);
  });

  it('replaces the share of a user already in the list in place', () => {
    const before = frozen(ANNA, DANA, MIKE);
    const changed = share('U2', 'Dana', 'edit');
    const after = withShare(before, changed);
    expect(ids(after)).toEqual(['U1', 'U2', 'U3']);
    expect(after[1]).toBe(changed);
    expect(before[1]?.access).toBe('read');
    // Имя пользователя успели поменять — строка всё равно остаётся на месте.
    expect(ids(withShare(before, share('U1', 'Zoe', 'edit')))).toEqual(['U1', 'U2', 'U3']);
  });

  it('removes the share of a user', () => {
    const before = frozen(ANNA, DANA, MIKE);
    expect(ids(withoutShare(before, 'U2'))).toEqual(['U1', 'U3']);
    expect(ids(before)).toEqual(['U1', 'U2', 'U3']);
    expect(ids(withoutShare(frozen(ANNA), 'U9'))).toEqual(['U1']);
  });

  it('reloads the list when the access to remove is already gone, shows other errors', () => {
    const error = (status: number) => new ApiError(status, 'x', 'Failed', null);
    expect(afterActionError('remove', error(404))).toBe('reload');
    expect(afterActionError('remove', error(403))).toBe('show');
    expect(afterActionError('change', error(404))).toBe('show');
    expect(afterActionError('add', error(404))).toBe('show');
    // Сеть, а не ответ сервера.
    expect(afterActionError('remove', new TypeError('Failed to fetch'))).toBe('show');
    // Перечитывать — только по ответу сервера, а не по чему угодно с полем status.
    expect(afterActionError('remove', Object.assign(new Error('Not found'), { status: 404 }))).toBe('show');
  });

  it('moves the focus to the next Remove after removing a share, else to the previous one', () => {
    const list = frozen(ANNA, DANA, MIKE);
    expect(focusAfterShareRemove(list, 'U1')).toBe('U2');
    expect(focusAfterShareRemove(list, 'U2')).toBe('U3');
    expect(focusAfterShareRemove(list, 'U3')).toBe('U2');
    expect(focusAfterShareRemove(frozen(DANA), 'U2')).toBeNull();
    expect(focusAfterShareRemove(list, 'U9')).toBeNull();
  });

  it('moves the focus to the Remove of the added row, back to the add button when adding failed', () => {
    expect(focusAfterAction('add', 'ok', 'U4', null)).toEqual({ remove: 'U4' });
    expect(focusAfterAction('add', 'show', 'U4', null)).toBe('add');
  });

  it('moves the focus to the neighbour after removing, back to the same Remove when removing failed', () => {
    expect(focusAfterAction('remove', 'ok', 'U2', 'U3')).toEqual({ remove: 'U3' });
    // Перечень перечитывается — строка, скорее всего, уйдёт и так.
    expect(focusAfterAction('remove', 'reload', 'U2', 'U3')).toEqual({ remove: 'U3' });
    expect(focusAfterAction('remove', 'ok', 'U2', null)).toEqual({ remove: null });
    expect(focusAfterAction('remove', 'show', 'U2', 'U3')).toEqual({ remove: 'U2' });
  });

  it('moves the focus back to the access level of the row after changing it', () => {
    expect(focusAfterAction('change', 'ok', 'U2', null)).toEqual({ access: 'U2' });
    expect(focusAfterAction('change', 'show', 'U2', null)).toEqual({ access: 'U2' });
  });

  it('applies a loaded list only when no action has answered while it was loading', () => {
    expect(loadedListApplies(0, 0)).toBe(true);
    expect(loadedListApplies(3, 3)).toBe(true);
    expect(loadedListApplies(0, 1)).toBe(false);
    expect(loadedListApplies(2, 4)).toBe(false);
  });

  it('ignores the repeats of a held key and lets the first press through', () => {
    const pressed = (key: string, repeat: boolean) => {
      let prevented = 0;
      ignoreKeyRepeat({ key, repeat, preventDefault: () => { prevented += 1; } });
      return prevented;
    };
    expect(pressed('Enter', true)).toBe(1);
    expect(pressed(' ', true)).toBe(1);
    expect(pressed('Enter', false)).toBe(0);
    // Удержанный Tab идёт дальше по кнопкам, а не застревает на первой.
    expect(pressed('Tab', true)).toBe(0);
  });

  it('reloads the list when the assignment to remove is already gone, shows other errors', () => {
    const error = (status: number) => new ApiError(status, 'x', 'Failed', null);
    expect(afterActionError('remove', error(404))).toBe('reload');
    expect(afterActionError('remove', error(403))).toBe('show');
    expect(afterActionError('add', error(404))).toBe('show');
    expect(afterActionError('add', error(400))).toBe('show');
    expect(afterActionError('remove', new TypeError('Failed to fetch'))).toBe('show');
  });
});
