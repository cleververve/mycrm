// @vitest-environment jsdom
// Проводка обзора «Manual sharing» в настройке объекта (MC-18): он есть у объекта с полем владельца,
// не дочернего, и получает имя, подпись и настройку доступа объекта. Сервер подменён на уровне
// модуля `../api`.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FieldMeta, FieldType, ObjectDescribe, Sharing } from '../api';
import { closingWarns, installDomStubs, restoreDomStubs } from '../test/dom';
import { SetupObject } from './SetupObject';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  getLayout: vi.fn(),
  listTriggers: vi.fn(),
  listRules: vi.fn(),
  listApprovalProcesses: vi.fn(),
  listPlanTemplates: vi.fn(),
  listFlows: vi.fn(),
  listObjectShares: vi.fn(),
  setSharing: vi.fn(),
}));

// Только то, что страница зовёт; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: {
    describe: mocks.describe,
    getLayout: mocks.getLayout,
    listTriggers: mocks.listTriggers,
    listRules: mocks.listRules,
    listApprovalProcesses: mocks.listApprovalProcesses,
    listPlanTemplates: mocks.listPlanTemplates,
    listFlows: mocks.listFlows,
    listObjectShares: mocks.listObjectShares,
    setSharing: mocks.setSharing,
  },
}));

const ME = { id: 'U1', name: 'Ann', username: 'ann', is_admin: true };
vi.mock('../App', () => ({ useObjects: () => ({ objects: [], me: ME, reload: () => {} }) }));

function field(name: string, type: FieldType, extra: Partial<FieldMeta> = {}): FieldMeta {
  return {
    name,
    label: name,
    type,
    required: false,
    read_only: false,
    system: false,
    custom: false,
    length: null,
    precision: null,
    scale: null,
    references: null,
    controlling_field: null,
    picklist_values: null,
    dependencies: null,
    rollup: null,
    formula: null,
    default_checked: null,
    track_history: false,
    searchable: false,
    external_id: false,
    money: false,
    text_format: null,
    ...extra,
  };
}

/** Объект `invoice` (подпись — Invoice); поле владельца — по `withOwner`. */
function invoice(sharing: Sharing | 'master', withOwner = true): ObjectDescribe {
  return {
    name: 'invoice',
    label: 'Invoice',
    key_prefix: 'a01',
    name_format: null,
    custom: true,
    sharing,
    permissions: { read: true, create: true, edit: true, delete: true, view_all: true, modify_all: true },
    fields: [
      field('id', 'id', { system: true, read_only: true }),
      field('name', 'text', { label: 'Name', required: true }),
      ...(withOwner ? [field('owner_id', 'lookup', { label: 'Owner', references: 'app_user' })] : []),
    ],
    child_relationships: [],
  };
}

async function open(describe: ObjectDescribe) {
  mocks.describe.mockResolvedValue(describe);
  mocks.getLayout.mockResolvedValue(null);
  mocks.listTriggers.mockResolvedValue([]);
  mocks.listRules.mockResolvedValue([]);
  mocks.listApprovalProcesses.mockResolvedValue([]);
  mocks.listPlanTemplates.mockResolvedValue({ available: true, templates: [] });
  mocks.listFlows.mockResolvedValue([]);
  mocks.listObjectShares.mockResolvedValue({ shares: [], total: 0 });
  const router = createMemoryRouter([{ path: '/setup/:object', element: <SetupObject /> }], {
    initialEntries: [`/setup/${describe.name}`],
  });
  render(<RouterProvider router={router} />);
  // Раздел настройки доступа — рядом с ним обзор.
  await screen.findByRole('heading', { name: 'Records of other users' });
  return router;
}

beforeEach(installDomStubs);
afterEach(() => {
  cleanup();
  restoreDomStubs();
  vi.resetAllMocks();
});

describe('SetupObject: the Manual sharing overview', () => {
  it('is shown for an object with an owner and gets its name, label and sharing', async () => {
    await open(invoice('read_write'));
    const section = (await screen.findByRole('heading', { name: 'Manual sharing' })).closest('section')!;
    expect(section.classList.contains('object-shares')).toBe(true);
    expect(await within(section).findByText('No Invoice records are shared manually.')).toBeTruthy();
    expect(
      within(section).getByText('Manual sharing has no effect while every user can edit all Invoice records.'),
    ).toBeTruthy();
    expect(mocks.listObjectShares).toHaveBeenCalledWith('invoice', { offset: 0, limit: 50 }, expect.any(AbortSignal));
    // Рядом с настройкой доступа.
    const sharing = screen.getByRole('heading', { name: 'Records of other users' }).closest('section')!;
    expect(sharing.nextElementSibling).toBe(section);
  });

  it('is not shown for a detail object', async () => {
    await open(invoice('master'));
    expect(screen.getByText(/Invoice is a detail object/)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Manual sharing' })).toBeNull();
    expect(mocks.listObjectShares).not.toHaveBeenCalled();
  });

  it('is not shown for an object without an owner field', async () => {
    await open(invoice('read', false));
    expect(screen.getByText(/Invoice records have no owner/)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Manual sharing' })).toBeNull();
    expect(mocks.listObjectShares).not.toHaveBeenCalled();
  });
});

describe('SetupObject: access to records of other users', () => {
  const radio = (name: RegExp) => screen.getByRole<HTMLInputElement>('radio', { name });
  const box = (name: RegExp) => screen.getByRole<HTMLInputElement>('checkbox', { name });

  const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save access' });

  it('saves the choice with a button, only what was changed, and shows the answer', async () => {
    await open(invoice('private'));
    expect(box(/^Managers/).checked).toBe(true);
    expect(box(/^Visibility of each record/).checked).toBe(false);
    expect(save().disabled).toBe(true);

    // Стрелки проходят через более широкие настройки: на сервер не уходит ничего.
    fireEvent.click(radio(/^Read and edit/));
    expect(radio(/^Read and edit/).checked).toBe(true);
    expect(screen.getByText('After saving, everyone will see and change all Invoice records.')).toBeTruthy();
    fireEvent.click(radio(/^Read only/));
    expect(screen.getByText('After saving, everyone will see all Invoice records.')).toBeTruthy();
    fireEvent.click(radio(/^Same as related records/));
    expect(screen.getByText('After saving, whoever sees a related record will also see its Invoice records.')).toBeTruthy();
    fireEvent.click(box(/^Managers/));
    expect(closingWarns()).toBe(true);
    expect(mocks.setSharing).not.toHaveBeenCalled();

    mocks.setSharing.mockResolvedValueOnce({ ...invoice('related'), manager_access: false });
    fireEvent.click(save());
    await vi.waitFor(() => expect(closingWarns()).toBe(false));
    expect(mocks.setSharing.mock.calls).toEqual([['invoice', { sharing: 'related', manager_access: false }]]);
    expect([radio(/^Same as related records/).checked, box(/^Managers/).checked, save().disabled]).toEqual([true, false, true]);
    expect(screen.queryByText(/^After saving/)).toBeNull();

    // Уже, чем сейчас: предупреждать не о чем.
    fireEvent.click(radio(/^Private/));
    expect(screen.queryByText(/^After saving/)).toBeNull();
    fireEvent.click(radio(/^Same as related records/));
    fireEvent.click(box(/^Visibility of each record/));
    mocks.setSharing.mockResolvedValueOnce({ ...invoice('related'), manager_access: false, record_visibility: true });
    fireEvent.click(save());
    expect(await screen.findByText(/except those visible to the owner only/)).toBeTruthy();
    expect(mocks.setSharing).toHaveBeenLastCalledWith('invoice', { record_visibility: true });
    // Что ещё открывается и что остаётся закрытым.
    fireEvent.click(radio(/^Read only/));
    fireEvent.click(box(/^Managers/));
    expect(screen.getByText(/^After saving/).textContent).toBe(
      "After saving, everyone will see all Invoice records. Records with limited visibility stay closed. After saving, managers will have the owner's access to Invoice records of their subordinates.",
    );
  });

  it('forgets the choice once it is saved: a setting changed by a colleague later is not put back', async () => {
    await open(invoice('private'));
    fireEvent.click(radio(/^Read and edit/));
    mocks.setSharing.mockResolvedValueOnce(invoice('read_write'));
    fireEvent.click(save());
    await vi.waitFor(() => expect(closingWarns()).toBe(false));
    // Свежее описание пришло с ответом на другое сохранение: доступ тем временем закрыли.
    mocks.setSharing.mockResolvedValueOnce(invoice('private'));
    fireEvent.click(box(/^Managers/));
    fireEvent.click(save());
    await vi.waitFor(() => expect(radio(/^Private/).checked).toBe(true));
    expect(save().disabled).toBe(true);
    fireEvent.click(box(/^Managers/));
    mocks.setSharing.mockResolvedValueOnce(invoice('private'));
    fireEvent.click(save());
    await vi.waitFor(() => expect(mocks.setSharing).toHaveBeenCalledTimes(3));
    expect(mocks.setSharing).toHaveBeenLastCalledWith('invoice', { manager_access: false });
  });

  it('asks before the choice is lost, and does not take it to another object', async () => {
    const router = await open(invoice('private'));
    fireEvent.click(radio(/^Read and edit/));
    mocks.describe.mockResolvedValue({ ...invoice('private'), name: 'line' });
    await act(() => router.navigate('/setup/line'));
    expect(router.state.location.pathname).toBe('/setup/invoice');
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await vi.waitFor(() => expect(mocks.describe).toHaveBeenLastCalledWith('line', expect.anything()));
    await vi.waitFor(() => expect(radio(/^Private/).checked).toBe(true));
    expect(save().disabled).toBe(true);
  });

  it('shows why closed records cannot be opened all at once', async () => {
    await open({ ...invoice('read_write'), record_visibility: true });
    expect(screen.queryByText(/Manual sharing has no effect/)).toBeNull();
    // Доступ становится уже: записей больше никому не откроется.
    fireEvent.click(radio(/^Read only/));
    expect(screen.queryByText(/^After saving/)).toBeNull();
    fireEvent.click(radio(/^Read and edit/));
    mocks.setSharing.mockRejectedValueOnce(new Error('some records are visible only to their owners'));
    fireEvent.click(box(/^Visibility of each record/));
    fireEvent.click(save());
    expect(await screen.findByText(/some records are visible only to their owners/)).toBeTruthy();
    // Не сохранилось — и не выглядит сохранённым.
    expect([save().disabled, closingWarns()]).toEqual([false, true]);
  });

  it('has nothing to limit without an owner or under a master record', async () => {
    await open(invoice('read', false));
    expect(radio(/^Private/).disabled && radio(/^Same as related records/).disabled).toBe(true);
    expect(radio(/^Read only/).disabled).toBe(false);
    expect(screen.queryByRole('checkbox', { name: /^Managers/ })).toBeNull();
    cleanup();
    await open(invoice('master'));
    expect(screen.queryByRole('checkbox', { name: /^Managers/ })).toBeNull();
  });
});

describe('SetupObject: the fields', () => {
  it('lists them with links to their pages and to the wizard, and edits nothing in place', async () => {
    await open(invoice('private'));
    const section = within(screen.getByRole('heading', { name: 'Fields' }).closest('section')!);
    expect(section.getByRole('link', { name: 'New field' }).getAttribute('href')).toBe('/setup/invoice/new-field');
    expect((await section.findByRole('link', { name: 'Owner' })).getAttribute('href')).toBe('/setup/invoice/fields/owner_id');
    expect(section.queryByRole('button', { name: /Edit field|Values/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add field' })).toBeNull();
  });
});

describe('SetupObject: the flows', () => {
  it('are shown for an object with records of its own, not for users', async () => {
    await open(invoice('private'));
    await screen.findByRole('heading', { name: 'Flows' });
    await vi.waitFor(() => expect(mocks.listFlows).toHaveBeenCalledWith('invoice', expect.any(AbortSignal)));
    cleanup();
    mocks.listFlows.mockClear();
    mocks.describe.mockResolvedValue({ ...invoice('private'), name: 'app_user', label: 'User' });
    render(<RouterProvider router={createMemoryRouter([{ path: '/setup/:object', element: <SetupObject /> }], { initialEntries: ['/setup/app_user'] })} />);
    await screen.findByRole('heading', { name: 'Validation rules' });
    expect(screen.queryByRole('heading', { name: 'Flows' })).toBeNull();
    expect(mocks.listFlows).not.toHaveBeenCalled();
  });
});
