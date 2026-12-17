import { describe, expect, it } from 'vitest';

import type { RecordData, RecordShare, ShareAccess } from '../api';
import { NO_SHARES, SHARE_ACCESS_OPTIONS, canShareRecord, canShareWith, ownerOf, shareProblem, sharedByName } from './sharing';

const share = (user_id: string, user_name: string, access: ShareAccess = 'read'): RecordShare => ({
  user_id,
  user_name,
  access,
  created_by_id: 'U0',
  created_by_name: 'Olga',
  created_date: '2026-12-16T10:00:00Z',
});

const ANNA = share('U1', 'Anna');
const DANA = share('U2', 'Dana');

describe('sharing', () => {
  it('labels the two access levels', () => {
    expect(SHARE_ACCESS_OPTIONS).toEqual([
      { value: 'read', label: 'Read' },
      { value: 'edit', label: 'Read and edit' },
    ]);
    expect(NO_SHARES).toBe('This record is not shared with anyone.');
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
});
