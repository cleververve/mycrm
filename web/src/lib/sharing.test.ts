import { describe, expect, it } from 'vitest';

import type { FieldMeta, ObjectShare, RecordData, RecordShare, ShareAccess, UserShare } from '../api';
import { compareRows, withRow } from './assignments';
import {
  NO_SHARES,
  NO_USER_SHARES,
  RECIPIENT_KINDS,
  RECIPIENT_OBJECT,
  SHARE_ACCESS_OPTIONS,
  SHARE_ROWS,
  SHARES_PAGE,
  SUBORDINATES_HINT,
  accessLabel,
  canShareRecord,
  canShareWith,
  defaultShareAccess,
  excludedRecipients,
  firstShares,
  hasMoreShares,
  hasObjectShares,
  noObjectShares,
  objectShareKey,
  ownerOf,
  effectiveSharing,
  readAllHint,
  readWriteHint,
  recipientLabel,
  recipientOf,
  shareProblem,
  sharedByName,
  sharedRecordPath,
  throughOf,
  userShareKey,
  withMoreShares,
} from './sharing';

/** Строка пользователя, как её отдаёт сервер. */
const share = (user_id: string, user_name: string, access: ShareAccess = 'read'): RecordShare => ({
  user_id,
  user_name,
  role_id: null,
  role_name: null,
  group_id: null,
  group_name: null,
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

/** Строка группы, как её отдаёт сервер. */
const groupShare = (group_id: string, group_name: string, access: ShareAccess = 'read'): RecordShare => ({
  ...share('U0', 'Olga', access),
  user_id: null,
  user_name: null,
  group_id,
  group_name,
});

const ANNA = share('U1', 'Anna');
const DANA = share('U2', 'Dana');
const SALES = roleShare('R1', 'Sales');
const BUYERS = roleShare('R2', 'Buyers');
const TEAM = groupShare('G1', 'Team');

describe('sharing', () => {
  it('labels the two access levels', () => {
    expect(SHARE_ACCESS_OPTIONS).toEqual([
      { value: 'read', label: 'Read' },
      { value: 'edit', label: 'Read and edit' },
    ]);
    expect(NO_SHARES).toBe('This record is not shared with anyone.');
  });

  it('labels the kinds of recipient and searches each among its own records', () => {
    expect(RECIPIENT_KINDS).toEqual([
      { value: 'user', label: 'User' },
      { value: 'role', label: 'Role' },
      { value: 'group', label: 'Group' },
    ]);
    expect(RECIPIENT_OBJECT).toEqual({ user: 'app_user', role: 'role', group: 'user_group' });
  });

  it('tells the recipient of a row: a user, a role or a group', () => {
    expect(recipientOf(ANNA)).toEqual({ kind: 'user', id: 'U1', name: 'Anna' });
    expect(recipientOf(SALES)).toEqual({ kind: 'role', id: 'R1', name: 'Sales' });
    expect(recipientOf(TEAM)).toEqual({ kind: 'group', id: 'G1', name: 'Team' });
    expect([ANNA, SALES, TEAM].map((s) => recipientLabel(recipientOf(s)))).toEqual(['Anna', 'Sales (role)', 'Team (group)']);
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
    expect(shareProblem('group', 'G1', 'U0', [TEAM])).toBe('This group already has access: change it in the table above.');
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
    expect(excludedRecipients('group', [...list, TEAM], 'U0', 'SYS')).toEqual(['G1']);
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

  it('treats a record closed by its own visibility as private', () => {
    expect(effectiveSharing({ sharing: 'read' }, 'Owner')).toBe('read');
    const closed = { sharing: 'read', record_visibility: true } as const;
    expect(effectiveSharing(closed, 'Related')).toBe('read');
    expect(effectiveSharing(closed, 'Managers')).toBe('private');
    expect(effectiveSharing(closed)).toBe('private');
    expect(effectiveSharing({ ...closed, sharing: 'read_write' }, 'Owner')).toBe('private');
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

/** Строка обзора пользователя, как её отдаёт сервер: открыта ему самому, если роль не названа. */
const userRow = (record_id: string, role?: { id: string; name: string }): UserShare => ({
  object: 'account',
  object_label: 'Account',
  record_id,
  record_name: `Name of ${record_id}`,
  record_deleted: false,
  role_id: role?.id ?? null,
  role_name: role?.name ?? null,
  group_id: null,
  group_name: null,
  access: 'read',
  created_by_id: 'U0',
  created_by_name: 'Olga',
  created_date: '2026-12-16T10:00:00Z',
});
/** Строка обзора объекта: запись и строка её перечня. */
const objectRow = (record_id: string, share: RecordShare): ObjectShare => ({
  ...share,
  record_id,
  record_name: `Name of ${record_id}`,
  record_deleted: false,
});

describe('sharing overview for an administrator', () => {
  it('labels the access level as the Sharing panel does', () => {
    expect(accessLabel('read')).toBe('Read');
    expect(accessLabel('edit')).toBe('Read and edit');
    expect(SHARES_PAGE).toBe(50);
  });

  it('appends the next page, skipping rows already shown, and counts rows received', () => {
    const first = firstShares({ shares: [userRow('A1'), userRow('A2')], total: 5 });
    expect(first).toEqual({ rows: [userRow('A1'), userRow('A2')], total: 5, next: 2 });
    expect(hasMoreShares(first)).toBe(true);
    // Пока листали, перечни поменялись: A2 сдвинулась на следующую страницу.
    const more = withMoreShares(first, { shares: [userRow('A2'), userRow('A3'), userRow('A4')], total: 6 }, userShareKey);
    expect(more.rows.map(userShareKey)).toEqual(['A1/', 'A2/', 'A3/', 'A4/']);
    expect(more.total).toBe(6);
    // Следующая догрузка — после всех полученных строк, а не показанных.
    expect(more.next).toBe(5);
    expect(hasMoreShares(more)).toBe(true);
    expect(hasMoreShares(withMoreShares(more, { shares: [userRow('A5')], total: 6 }, userShareKey))).toBe(false);
    expect(hasMoreShares(firstShares({ shares: [], total: 0 }))).toBe(false);
  });

  it('keys a user row by the record and the role it comes through', () => {
    expect(userShareKey(userRow('A1'))).toBe('A1/');
    expect(userShareKey(userRow('A1', { id: 'R1', name: 'Sales' }))).toBe('A1/R1');
    expect(userShareKey({ ...userRow('A1'), group_id: 'G1', group_name: 'Team' })).toBe('A1/G1');
  });

  it('keys an object row by the record and the recipient', () => {
    expect(objectShareKey(objectRow('A1', ANNA))).toBe('A1/U1');
    expect(objectShareKey(objectRow('A1', SALES))).toBe('A1/R1');
  });

  it('links a record unless it is in the recycle bin or gone', () => {
    expect(sharedRecordPath('account', userRow('A1'))).toBe('/o/account/A1');
    expect(sharedRecordPath('account', { ...userRow('A1'), record_deleted: true })).toBeNull();
    expect(sharedRecordPath('account', { ...userRow('A1'), record_name: null })).toBeNull();
    expect(sharedRecordPath('item', objectRow('A2', ANNA))).toBe('/o/item/A2');
  });

  it('tells whether a record is open to the user directly, through a role or a group', () => {
    expect(throughOf(userRow('A1'))).toBeNull();
    expect(throughOf(userRow('A1', { id: 'R1', name: 'Sales' }))).toEqual({ kind: 'role', id: 'R1', name: 'Sales' });
    const team = { ...userRow('A1'), group_id: 'G1', group_name: 'Team' };
    expect(throughOf(team)).toEqual({ kind: 'group', id: 'G1', name: 'Team' });
  });

  it('explains an empty overview and what it does not show', () => {
    expect(NO_USER_SHARES).toBe('No records are shared with this user.');
    expect(SUBORDINATES_HINT).toBe(
      'Records shared with people who report to this user are open to this user too and are not listed here.',
    );
    expect(noObjectShares('Account')).toBe('No Account records are shared manually.');
  });

  it('says manual sharing gives nothing where every user edits every record', () => {
    expect(readWriteHint('read_write', 'Account')).toBe(
      'Manual sharing has no effect while every user can edit all Account records.',
    );
    expect(readWriteHint('private', 'Account')).toBeNull();
    expect(readWriteHint('read', 'Account')).toBeNull();
    expect(readWriteHint('master', 'Account')).toBeNull();
  });

  it('shows the overview of an object with an owner field that is not a detail', () => {
    const owner = { name: 'owner_id', references: 'app_user' } as FieldMeta;
    const other = { name: 'owner_id', references: 'account' } as FieldMeta;
    expect(hasObjectShares({ sharing: 'private', fields: [owner] })).toBe(true);
    expect(hasObjectShares({ sharing: 'read_write', fields: [owner] })).toBe(true);
    expect(hasObjectShares({ sharing: 'master', fields: [owner] })).toBe(false);
    expect(hasObjectShares({ sharing: 'read', fields: [] })).toBe(false);
    expect(hasObjectShares({ sharing: 'read', fields: [other] })).toBe(false);
  });

  it('shows who shared a record in the user overview too', () => {
    expect(sharedByName(userRow('A1'))).toBe('Olga');
    expect(sharedByName({ ...userRow('A1'), created_by_id: null, created_by_name: null })).toBe('—');
  });
});

describe('recipientOf: a response without the role keys', () => {
  it('treats a row with no role_id key as a user row', () => {
    const { role_id: _id, role_name: _name, ...bare } = ANNA;
    expect(recipientOf(bare as RecordShare)).toEqual({ kind: 'user', id: 'U1', name: 'Anna' });
  });
});
