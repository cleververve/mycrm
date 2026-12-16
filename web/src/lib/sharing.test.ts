import { describe, expect, it } from 'vitest';

import type { RecordShare, ShareAccess } from '../api';
import {
  NO_SHARES,
  SHARE_ACCESS_OPTIONS,
  canShareWith,
  compareShares,
  shareProblem,
  withShare,
  withoutShare,
} from './sharing';

const share = (user_id: string, user_name: string, access: ShareAccess = 'read'): RecordShare => ({
  user_id,
  user_name,
  access,
  created_by_id: 'U0',
  created_by_name: 'Olga',
  created_date: '2026-12-16T10:00:00Z',
});
const ids = (shares: RecordShare[]) => shares.map((s) => s.user_id);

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
    expect(ids(withShare([], DANA))).toEqual(['U2']);
    expect(ids(withShare([DANA, MIKE], ANNA))).toEqual(['U1', 'U2', 'U3']);
    expect(ids(withShare([ANNA, MIKE], DANA))).toEqual(['U1', 'U2', 'U3']);
    expect(ids(withShare([ANNA, DANA], MIKE))).toEqual(['U1', 'U2', 'U3']);
    // Тёзки — по Id.
    expect(ids(withShare([share('U1', 'Dana'), share('U3', 'Dana')], share('U2', 'Dana')))).toEqual(['U1', 'U2', 'U3']);
  });

  it('does not reorder the rows the server sent', () => {
    // Сервер сортирует по своим правилам; новая строка встаёт перед первой, что идёт после неё.
    expect(ids(withShare([MIKE, ANNA], DANA))).toEqual(['U2', 'U3', 'U1']);
  });

  it('replaces the share of a user already in the list in place', () => {
    const before = [ANNA, DANA, MIKE];
    const changed = share('U2', 'Dana', 'edit');
    const after = withShare(before, changed);
    expect(ids(after)).toEqual(['U1', 'U2', 'U3']);
    expect(after[1]).toBe(changed);
    expect(DANA.access).toBe('read');
    // Имя пользователя успели поменять — строка всё равно остаётся на месте.
    expect(ids(withShare(before, share('U1', 'Zoe', 'edit')))).toEqual(['U1', 'U2', 'U3']);
  });

  it('removes the share of a user', () => {
    expect(ids(withoutShare([ANNA, DANA, MIKE], 'U2'))).toEqual(['U1', 'U3']);
    expect(ids(withoutShare([ANNA], 'U9'))).toEqual(['U1']);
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
});
