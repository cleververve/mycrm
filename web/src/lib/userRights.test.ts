import { describe, expect, it } from 'vitest';

import type { ObjectInfo, UserRights } from '../api';
import { givenBy, objectsWithRights } from './userRights';

const RIGHTS: UserRights = {
  is_admin: false,
  roles: [
    { id: 'R9', name: 'Main', main: true },
    { id: 'R2', name: 'Alpha', main: false },
    { id: 'R1', name: 'Beta', main: false },
  ],
  objects: { lead: { read: ['R1'], create: [], edit: [], delete: [], view_all: [], modify_all: [] } },
};

describe('userRights', () => {
  it('names the roles in the order of the roles of the user', () => {
    expect(givenBy(RIGHTS, ['R1', 'R2', 'R9'])).toBe('Main, Alpha, Beta');
    expect(givenBy(RIGHTS, ['R1'])).toBe('Beta');
    expect(givenBy(RIGHTS, [])).toBe('');
    // Роль назначили, пока обзор открыт.
    expect(givenBy(RIGHTS, ['R5', 'R1'])).toBe('Beta, R5');
  });

  it('lists only the objects the roles open', () => {
    const objects = ['account', 'lead', 'toString'].map((name) => ({ name }) as ObjectInfo);
    expect(objectsWithRights(objects, RIGHTS).map((o) => o.name)).toEqual(['lead']);
  });
});
