import { describe, expect, it } from 'vitest';

import type { RecordData, RecordShare, ShareAccess } from '../api';
import { compareRows, withRow } from './assignments';
import {
  NO_SHARES,
  RECIPIENT_KINDS,
  RECIPIENT_OBJECT,
  SHARE_ACCESS_OPTIONS,
  SHARE_ROWS,
  canShareRecord,
  canShareWith,
  defaultShareAccess,
  excludedRecipients,
  ownerOf,
  readAllHint,
  recipientOf,
  shareProblem,
  sharedByName,
} from './sharing';

/** Строка пользователя, как её отдаёт сервер. */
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
/** Строка роли, как её отдаёт сервер. */
const roleShare = (role_id: string, role_name: string, access: ShareAccess = 'read'): RecordShare => ({
  ...share('U0', 'Olga', access),
  user_id: null,
  user_name: null,
  role_id,
  role_name,
});

const ANNA = share('U1', 'Anna');
const DANA = share('U2', 'Dana');
const SALES = roleShare('R1', 'Sales');
const BUYERS = roleShare('R2', 'Buyers');

describe('sharing', () => {
  it('labels the two access levels', () => {
    expect(SHARE_ACCESS_OPTIONS).toEqual([
      { value: 'read', label: 'Read' },
      { value: 'edit', label: 'Read and edit' },
    ]);
    expect(NO_SHARES).toBe('This record is not shared with anyone.');
  });

  it('labels the two kinds of recipient and searches each among its own records', () => {
    expect(RECIPIENT_KINDS).toEqual([
      { value: 'user', label: 'User' },
      { value: 'role', label: 'Role' },
    ]);
    expect(RECIPIENT_OBJECT).toEqual({ user: 'app_user', role: 'role' });
  });

  it('tells the recipient of a row: a user or a role', () => {
    expect(recipientOf(ANNA)).toEqual({ kind: 'user', id: 'U1', name: 'Anna' });
    expect(recipientOf(SALES)).toEqual({ kind: 'role', id: 'R1', name: 'Sales' });
    // Получатель в корзине называется, как и прежде.
    expect(recipientOf({ ...SALES, deleted: true })).toEqual({ kind: 'role', id: 'R1', name: 'Sales' });
  });

  it('keys a row by the recipient and orders users and roles together by name', () => {
    expect(SHARE_ROWS.key(DANA)).toBe('U2');
    expect(SHARE_ROWS.key(SALES)).toBe('R1');
    expect(SHARE_ROWS.name(SALES)).toBe('Sales');
    expect(compareRows(SHARE_ROWS, BUYERS, DANA)).toBeLessThan(0);
    expect(compareRows(SHARE_ROWS, SALES, DANA)).toBeGreaterThan(0);
    const ids = (list: readonly RecordShare[]) => list.map((s) => SHARE_ROWS.key(s));
    expect(ids(withRow(SHARE_ROWS, [BUYERS, DANA], SALES))).toEqual(['R2', 'U2', 'R1']);
    expect(ids(withRow(SHARE_ROWS, [BUYERS, SALES], ANNA))).toEqual(['U1', 'R2', 'R1']);
    // Смена уровня роли заменяет её строку на месте.
    const changed = roleShare('R2', 'Buyers', 'edit');
    expect(withRow(SHARE_ROWS, [BUYERS, DANA], changed)).toEqual([changed, DANA]);
  });

  it('explains why the chosen user cannot be added', () => {
    expect(shareProblem('user', '', 'U0', [ANNA])).toBeNull();
    expect(shareProblem('user', 'U0', 'U0', [ANNA])).toBe('This user owns the record.');
    expect(shareProblem('user', 'U1', 'U0', [ANNA])).toBe('This user already has access: change it in the table above.');
    expect(shareProblem('user', 'U2', 'U0', [ANNA])).toBeNull();
    // Владелец неизвестен — мешает только то, что пользователь уже в перечне.
    expect(shareProblem('user', 'U2', null, [ANNA])).toBeNull();
  });

  it('explains why the chosen role cannot be added', () => {
    expect(shareProblem('role', '', 'U0', [SALES])).toBeNull();
    expect(shareProblem('role', 'R1', 'U0', [ANNA, SALES])).toBe(
      'This role already has access: change it in the table above.',
    );
    expect(shareProblem('role', 'R2', 'U0', [ANNA, SALES])).toBeNull();
  });

  it('allows sharing only with a chosen user who is neither the owner nor already listed', () => {
    expect(canShareWith('user', '', 'U0', [])).toBe(false);
    expect(canShareWith('user', 'U0', 'U0', [])).toBe(false);
    expect(canShareWith('user', 'U1', 'U0', [ANNA])).toBe(false);
    expect(canShareWith('user', 'U2', 'U0', [ANNA])).toBe(true);
    expect(canShareWith('user', 'U2', null, [])).toBe(true);
  });

  it('allows sharing only with a chosen role that is not listed yet', () => {
    expect(canShareWith('role', '', 'U0', [])).toBe(false);
    expect(canShareWith('role', 'R1', 'U0', [SALES])).toBe(false);
    expect(canShareWith('role', 'R2', 'U0', [SALES])).toBe(true);
  });

  it('keeps out of the search those who cannot be added', () => {
    const list = [ANNA, SALES, DANA];
    // Пользователи: владелец, служебный пользователь и те, кто в перечне; роли перечня — нет.
    expect(excludedRecipients('user', list, 'U0', 'SYS')).toEqual(['U0', 'SYS', 'U1', 'U2']);
    // Сервер прежней сборки служебного пользователя не называет; у записи может не быть владельца.
    expect(excludedRecipients('user', list, null, undefined)).toEqual(['U1', 'U2']);
    // Роли: только те, что в перечне.
    expect(excludedRecipients('role', list, 'U0', 'SYS')).toEqual(['R1']);
    expect(excludedRecipients('role', [], 'U0', 'SYS')).toEqual([]);
  });

  it('suggests Read and edit and explains why where everyone already reads every record', () => {
    expect(defaultShareAccess('read')).toBe('edit');
    expect(defaultShareAccess('private')).toBe('read');
    expect(defaultShareAccess('read_write')).toBe('read');
    expect(defaultShareAccess('master')).toBe('read');
    expect(readAllHint('read', 'Account')).toBe(
      'Everyone can already read Account records: “Read” access adds nothing while that is so.',
    );
    expect(readAllHint('private', 'Account')).toBeNull();
    expect(readAllHint('read_write', 'Account')).toBeNull();
    expect(readAllHint('master', 'Account')).toBeNull();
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
});
