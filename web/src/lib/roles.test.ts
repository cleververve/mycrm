import { describe, expect, it } from 'vitest';

import type { RecordData, RoleAssignment } from '../api';
import { compareRows, focusAfterRemove as focusAfterRowRemove, withRow, withoutRow } from './assignments';
import {
  MAIN_ROLE_HINT,
  MAIN_ROW_HINT,
  ROLES_PANELS,
  ROLE_ROWS,
  addProblem,
  addedByName,
  assignedLabel,
  assignmentIds,
  canAdd,
  excludedFromSearch,
  mainRoleOf,
  removable,
  rowKey,
  rowName,
  type RolesPanel,
} from './roles';

/** Дополнительная роль `roleId` у пользователя `userId`. */
const assignment = (userId: string, userName: string, roleId: string, roleName: string): RoleAssignment => ({
  user_id: userId,
  user_name: userName,
  role_id: roleId,
  role_name: roleName,
  role_deleted: false,
  main: false,
  created_by_id: 'U0',
  created_by_name: 'Olga',
  created_date: '2026-12-16T10:00:00Z',
});
/** Основная роль: автора и даты нет. */
const main = (a: RoleAssignment): RoleAssignment => ({
  ...a,
  main: true,
  created_by_id: null,
  created_by_name: null,
  created_date: null,
});
/** Перечень, который нельзя поменять на месте: перечень панели — состояние React. */
const frozen = (...list: RoleAssignment[]) => Object.freeze(list.map((a) => Object.freeze({ ...a })));

// Роли пользователя Dana (U2): панель «Roles».
const ANALYST = assignment('U2', 'Dana', 'R1', 'Analyst');
const MANAGER = assignment('U2', 'Dana', 'R2', 'Manager');
const SALES = assignment('U2', 'Dana', 'R3', 'Sales Rep');
const roleIds = (list: readonly RoleAssignment[]) => list.map((a) => a.role_id);

// Пользователи роли Sales Rep (R3): панель «Users».
const ANNA = assignment('U1', 'Anna', 'R3', 'Sales Rep');
const DANA = SALES;
const MIKE = assignment('U3', 'Mike', 'R3', 'Sales Rep');
const userIds = (list: readonly RoleAssignment[]) => list.map((a) => a.user_id);

// Операции над перечнем (lib/assignments.ts) на строках панелей ролей: ключ и порядок — по панели.
const compareAssignments = (panel: RolesPanel, a: RoleAssignment, b: RoleAssignment) =>
  compareRows(ROLE_ROWS[panel], a, b);
const withAssignment = (panel: RolesPanel, list: readonly RoleAssignment[], a: RoleAssignment) =>
  withRow(ROLE_ROWS[panel], list, a);
const withoutAssignment = (panel: RolesPanel, list: readonly RoleAssignment[], key: string) =>
  withoutRow(ROLE_ROWS[panel], list, key);
const focusAfterRemove = (panel: RolesPanel, list: readonly RoleAssignment[], key: string) =>
  focusAfterRowRemove(ROLE_ROWS[panel], list, key, removable);

describe('roles', () => {
  it('names the two panels', () => {
    expect(ROLES_PANELS.user).toEqual({
      title: 'Roles',
      className: 'user-roles',
      rowObject: 'role',
      column: 'Role',
      searchLabel: 'Role to add',
      empty: 'No additional roles.',
    });
    expect(ROLES_PANELS.role).toEqual({
      title: 'Users',
      className: 'role-users',
      rowObject: 'app_user',
      column: 'User',
      searchLabel: 'User to add',
      empty: 'No users have this role.',
    });
    expect(MAIN_ROLE_HINT).toBe('Change it by editing the user.');
    expect(MAIN_ROW_HINT).toBe('Change it on the user’s card.');
  });

  it('keys and names a row by the role on the user card and by the user on the role card', () => {
    expect(rowKey('user', DANA)).toBe('R3');
    expect(rowName('user', DANA)).toBe('Sales Rep');
    expect(rowKey('role', DANA)).toBe('U2');
    expect(rowName('role', DANA)).toBe('Dana');
  });

  it('orders the roles of a user by role name, the users of a role by user name, then by id', () => {
    expect(compareAssignments('user', ANALYST, MANAGER)).toBeLessThan(0);
    expect(compareAssignments('user', MANAGER, ANALYST)).toBeGreaterThan(0);
    expect(compareAssignments('role', ANNA, DANA)).toBeLessThan(0);
    expect(compareAssignments('role', MIKE, DANA)).toBeGreaterThan(0);
    // Сравнивается своё название: у Anna роль та же, у ролей Dana — один и тот же пользователь.
    expect(compareAssignments('user', ANNA, DANA)).toBe(0);
    expect(compareAssignments('role', ANALYST, MANAGER)).toBe(0);
    // Как сервер — без учёта регистра: «analyst» раньше «Buyer».
    expect(
      compareAssignments('user', assignment('U2', 'Dana', 'R9', 'analyst'), assignment('U2', 'Dana', 'R1', 'Buyer')),
    ).toBeLessThan(0);
    // Тёзки — по ключу строки.
    const dana2 = assignment('U5', 'Dana', 'R3', 'Sales Rep');
    expect(compareAssignments('role', DANA, dana2)).toBeLessThan(0);
    expect(compareAssignments('role', dana2, DANA)).toBeGreaterThan(0);
    expect(compareAssignments('role', DANA, main(DANA))).toBe(0);
  });

  it('inserts a new row in name order', () => {
    expect(roleIds(withAssignment('user', frozen(), MANAGER))).toEqual(['R2']);
    expect(roleIds(withAssignment('user', frozen(MANAGER, SALES), ANALYST))).toEqual(['R1', 'R2', 'R3']);
    expect(roleIds(withAssignment('user', frozen(ANALYST, SALES), MANAGER))).toEqual(['R1', 'R2', 'R3']);
    expect(roleIds(withAssignment('user', frozen(ANALYST, MANAGER), SALES))).toEqual(['R1', 'R2', 'R3']);
    expect(userIds(withAssignment('role', frozen(ANNA, MIKE), DANA))).toEqual(['U1', 'U2', 'U3']);
    // Основные роли в перечне пользователей роли стоят по имени вместе с остальными.
    expect(userIds(withAssignment('role', frozen(main(ANNA), main(MIKE)), DANA))).toEqual(['U1', 'U2', 'U3']);
  });

  it('does not reorder the rows the server sent', () => {
    expect(roleIds(withAssignment('user', frozen(SALES, ANALYST), MANAGER))).toEqual(['R2', 'R3', 'R1']);
  });

  it('replaces a repeated assignment in place', () => {
    const before = frozen(ANNA, DANA, MIKE);
    const again = { ...DANA, user_name: 'Zoe' };
    const after = withAssignment('role', before, again);
    expect(userIds(after)).toEqual(['U1', 'U2', 'U3']);
    expect(after[1]).toBe(again);
    expect(before[1]?.user_name).toBe('Dana');
  });

  it('removes a row by its key', () => {
    const before = frozen(ANALYST, MANAGER, SALES);
    expect(roleIds(withoutAssignment('user', before, 'R2'))).toEqual(['R1', 'R3']);
    expect(roleIds(before)).toEqual(['R1', 'R2', 'R3']);
    expect(userIds(withoutAssignment('role', frozen(ANNA, DANA, MIKE), 'U2'))).toEqual(['U1', 'U3']);
    // На карточке пользователя ключ — роль: Id пользователя строку не снимает.
    expect(roleIds(withoutAssignment('user', before, 'U2'))).toEqual(['R1', 'R2', 'R3']);
  });

  it('tells the user and the role of an assignment from the card and the chosen row', () => {
    expect(assignmentIds('user', 'U2', 'R3')).toEqual({ userId: 'U2', roleId: 'R3' });
    expect(assignmentIds('role', 'R3', 'U2')).toEqual({ userId: 'U2', roleId: 'R3' });
  });

  it('explains why the chosen role or user cannot be added', () => {
    // Карточка пользователя: основная роль известна из его записи.
    expect(addProblem('user', '', [ANALYST], 'R5')).toBeNull();
    expect(addProblem('user', '', [ANALYST], null)).toBeNull();
    expect(addProblem('user', 'R5', [ANALYST], 'R5')).toBe('This is the user’s main role.');
    expect(addProblem('user', 'R1', [ANALYST], 'R5')).toBe('The user already has this role.');
    expect(addProblem('user', 'R2', [ANALYST], 'R5')).toBeNull();
    expect(addProblem('user', 'R2', [ANALYST], null)).toBeNull();
    // Карточка роли: основную показывает строка перечня.
    expect(addProblem('role', 'U1', [main(ANNA), DANA])).toBe('This is the user’s main role.');
    expect(addProblem('role', 'U2', [main(ANNA), DANA])).toBe('The user already has this role.');
    expect(addProblem('role', 'U3', [main(ANNA), DANA])).toBeNull();
    expect(addProblem('role', '', [main(ANNA), DANA])).toBeNull();
  });

  it('allows adding only a chosen role that the user does not have yet', () => {
    expect(canAdd('user', '', [], null)).toBe(false);
    expect(canAdd('user', 'R5', [], 'R5')).toBe(false);
    expect(canAdd('user', 'R1', [ANALYST], 'R5')).toBe(false);
    expect(canAdd('user', 'R2', [ANALYST], 'R5')).toBe(true);
    expect(canAdd('role', 'U1', [main(ANNA)])).toBe(false);
    expect(canAdd('role', 'U2', [main(ANNA)])).toBe(true);
    expect(canAdd('role', '', [])).toBe(false);
  });

  it('keeps out of the search what cannot be added', () => {
    // Карточка пользователя: основная роль и роли из перечня; служебный пользователь тут ни при чём.
    expect(excludedFromSearch('user', [ANALYST, MANAGER], 'R5', 'SYS')).toEqual(['R5', 'R1', 'R2']);
    expect(excludedFromSearch('user', [ANALYST], null, 'SYS')).toEqual(['R1']);
    // Карточка роли: служебный пользователь и все пользователи перечня, с основной ролью тоже.
    expect(excludedFromSearch('role', [main(ANNA), DANA], null, 'SYS')).toEqual(['SYS', 'U1', 'U2']);
    // Сервер прежней сборки служебного пользователя не называет.
    expect(excludedFromSearch('role', [main(ANNA)], null, undefined)).toEqual(['U1']);
    expect(excludedFromSearch('role', [], null, undefined)).toEqual([]);
  });

  it('labels main and additional assignments', () => {
    expect(assignedLabel(main(ANNA))).toBe('Main role');
    expect(assignedLabel(ANNA)).toBe('Additional');
  });

  it('shows who added the role, or a dash for the main role and for a gone author', () => {
    expect(addedByName(ANNA)).toBe('Olga');
    expect(addedByName(main(ANNA))).toBe('—');
    expect(addedByName({ ...ANNA, created_by_id: null, created_by_name: null })).toBe('—');
  });

  it('takes the main role and its name from the names the user card has loaded', () => {
    const user = (role_id: unknown) => ({ id: 'U2', name: 'Dana', role_id }) as RecordData;
    const names = { R3: { name: 'Sales Rep', object: 'role' } };
    expect(mainRoleOf(user('R3'), names)).toEqual({ id: 'R3', name: 'Sales Rep' });
    // Названия нет, если роль лежит в корзине.
    expect(mainRoleOf(user('R7'), names)).toEqual({ id: 'R7', name: undefined });
    expect(mainRoleOf(user(''), names)).toBeNull();
    expect(mainRoleOf(user(null), names)).toBeNull();
    expect(mainRoleOf({ id: 'U2', name: 'Dana' }, names)).toBeNull();
  });

  it('moves the focus to the next Remove after removing a row, else to the previous one', () => {
    const list = frozen(ANALYST, MANAGER, SALES);
    expect(focusAfterRemove('user', list, 'R1')).toBe('R2');
    expect(focusAfterRemove('user', list, 'R2')).toBe('R3');
    expect(focusAfterRemove('user', list, 'R3')).toBe('R2');
    expect(focusAfterRemove('user', frozen(MANAGER), 'R2')).toBeNull();
    expect(focusAfterRemove('user', list, 'R9')).toBeNull();
    // У основной роли Remove нет: фокус идёт дальше, к строке, где он есть.
    const users = frozen(ANNA, main(DANA), MIKE, main(assignment('U4', 'Zoe', 'R3', 'Sales Rep')));
    expect(focusAfterRemove('role', users, 'U1')).toBe('U3');
    expect(focusAfterRemove('role', users, 'U3')).toBe('U1');
    expect(focusAfterRemove('role', frozen(ANNA, main(DANA)), 'U1')).toBeNull();
    expect(focusAfterRemove('role', frozen(ANNA, main(DANA), MIKE), 'U3')).toBe('U1');
  });
});
