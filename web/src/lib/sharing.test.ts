import { describe, expect, it } from 'vitest';

import { ApiError, type RecordData, type RecordShare, type ShareAccess } from '../api';
import {
  NO_SHARES,
  SHARE_ACCESS_OPTIONS,
  afterShareError,
  canShareRecord,
  canShareWith,
  compareShares,
  focusAfterAction,
  focusAfterRemove,
  loadedListApplies,
  ownerOf,
  shareProblem,
  sharedByName,
  withShare,
  withoutShare,
  ignoreKeyRepeat,
} from './sharing';

const share = (user_id: string, user_name: string, access: ShareAccess = 'read'): RecordShare => ({
  user_id,
  user_name,
  access,
  created_by_id: 'U0',
  created_by_name: 'Olga',
  created_date: '2026-12-16T10:00:00Z',
});
const ids = (shares: readonly RecordShare[]) => shares.map((s) => s.user_id);
/** Перечень, который нельзя поменять на месте: перечень панели — состояние React. */
const frozen = (...shares: RecordShare[]) => Object.freeze(shares.map((s) => Object.freeze({ ...s })));

const ANNA = share('U1', 'Anna');
const DANA = share('U2', 'Dana');
const MIKE = share('U3', 'Mike');

describe('sharing', () => {
  it('labels the two access levels', () => {
    expect(SHARE_ACCESS_OPTIONS).toEqual([
      { value: 'read', label: 'Read' },
      { value: 'edit', label: 'Read and edit' },
    ]);
    expect(NO_SHARES).toBe('This record is not shared with anyone.');
  });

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

  it('explains why the chosen user cannot be added', () => {
    expect(shareProblem('', 'U0', [ANNA])).toBeNull();
    expect(shareProblem('U0', 'U0', [ANNA])).toBe('This user owns the record.');
    expect(shareProblem('U1', 'U0', [ANNA])).toBe('This user already has access: change it in the table above.');
    expect(shareProblem('U2', 'U0', [ANNA])).toBeNull();
    // Владелец неизвестен — мешает только то, что пользователь уже в перечне.
    expect(shareProblem('U2', null, [ANNA])).toBeNull();
  });

  it('allows sharing only with a chosen user who is neither the owner nor already listed', () => {
    expect(canShareWith('', 'U0', [])).toBe(false);
    expect(canShareWith('U0', 'U0', [])).toBe(false);
    expect(canShareWith('U1', 'U0', [ANNA])).toBe(false);
    expect(canShareWith('U2', 'U0', [ANNA])).toBe(true);
    expect(canShareWith('U2', null, [])).toBe(true);
  });

  it('lets manage the list only when the server says so', () => {
    expect(canShareRecord({ read: true, edit: true, delete: true, share: true })).toBe(true);
    expect(canShareRecord({ read: true, edit: true, delete: true, share: false })).toBe(false);
    // Ответ сервера до MC-15: ключа нет.
    expect(canShareRecord({ read: true, edit: true, delete: true })).toBe(false);
    expect(canShareRecord(undefined)).toBe(false);
  });

  it('takes the owner and their name from the names the record page has loaded', () => {
    const record = (owner_id: unknown) => ({ id: 'R1', name: 'Acme', owner_id }) as RecordData;
    const names = { U0: { name: 'Olga', object: 'app_user' } };
    expect(ownerOf(record('U0'), names)).toEqual({ id: 'U0', name: 'Olga' });
    // Названия нет, если пользователь в корзине.
    expect(ownerOf(record('U7'), names)).toEqual({ id: 'U7', name: undefined });
    expect(ownerOf(record(''), names)).toBeNull();
    expect(ownerOf(record(null), names)).toBeNull();
    expect(ownerOf({ id: 'R1', name: 'Acme' }, names)).toBeNull();
  });

  it('shows who shared the record, or a dash when they are gone', () => {
    expect(sharedByName(DANA)).toBe('Olga');
    expect(sharedByName({ ...DANA, created_by_id: null, created_by_name: null })).toBe('—');
  });

  it('reloads the list when the access to remove is already gone, shows other errors', () => {
    const error = (status: number) => new ApiError(status, 'x', 'Failed', null);
    expect(afterShareError('remove', error(404))).toBe('reload');
    expect(afterShareError('remove', error(403))).toBe('show');
    expect(afterShareError('change', error(404))).toBe('show');
    expect(afterShareError('add', error(404))).toBe('show');
    // Сеть, а не ответ сервера.
    expect(afterShareError('remove', new TypeError('Failed to fetch'))).toBe('show');
    // Перечитывать — только по ответу сервера, а не по чему угодно с полем status.
    expect(afterShareError('remove', Object.assign(new Error('Not found'), { status: 404 }))).toBe('show');
  });

  it('moves the focus to the next Remove after removing a share, else to the previous one', () => {
    const list = frozen(ANNA, DANA, MIKE);
    expect(focusAfterRemove(list, 'U1')).toBe('U2');
    expect(focusAfterRemove(list, 'U2')).toBe('U3');
    expect(focusAfterRemove(list, 'U3')).toBe('U2');
    expect(focusAfterRemove(frozen(DANA), 'U2')).toBeNull();
    expect(focusAfterRemove(list, 'U9')).toBeNull();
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

  it('leaves the focus alone after changing the access level', () => {
    expect(focusAfterAction('change', 'ok', 'U2', null)).toBeNull();
    expect(focusAfterAction('change', 'show', 'U2', null)).toBeNull();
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
});
