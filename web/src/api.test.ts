import { afterEach, expect, it, vi } from 'vitest';

import { api, ApiError } from './api';
import { setTexts } from './lib/i18n';
import { uncertainError } from './lib/uncertain';

const answers = (status: number, body: unknown) => {
  const fetched = vi.fn((_url: string, _init: RequestInit) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })),
  );
  vi.stubGlobal('fetch', fetched);
  return () => fetched.mock.calls.at(-1)![1].headers as Record<string, string>;
};
const at = (pathname: string, code: string) => {
  vi.stubGlobal('window', { location: { pathname } });
  setTexts({ code, locale: code, direction: 'ltr', texts: {} });
};
afterEach(() => {
  vi.unstubAllGlobals();
  setTexts({ code: 'en', locale: null, direction: 'ltr', texts: {} });
});

it('asks for translated names on a working page and only for translated messages on a setup page', async () => {
  const headers = answers(200, { templates: [] });
  at('/o/account', 'uk');
  await api.listQuoteTemplates();
  expect([headers()['x-language'], headers()['x-message-language']]).toEqual(['uk', undefined]);
  at('/quote-templates', 'uk');
  await api.listQuoteTemplates();
  expect([headers()['x-language'], headers()['x-message-language']]).toEqual([undefined, 'uk']);
  // Файл уходит мимо общего запроса, а отказ нужен на том же языке.
  await api.setQuoteTemplateLogo('1', null);
  expect(headers()['x-message-language']).toBe('uk');
  at('/quote-templates', 'en');
  await api.listQuoteTemplates();
  expect([headers()['x-language'], headers()['x-message-language']]).toEqual([undefined, undefined]);
});

it('names the number of a request that broke down', async () => {
  const failed = async (status: number, error: object) => {
    answers(status, { error: { code: 'x', message: 'internal server error', field: null, ...error } });
    return (await api.me().catch((e: unknown) => e)) as ApiError;
  };
  const error = await failed(500, { request_id: '1a2b3c4d' });
  expect([error.message, error.requestId]).toEqual(['internal server error (error code: 1a2b3c4d)', '1a2b3c4d']);
  expect(uncertainError('the plan', 'Look at the list.', error).message).toMatch(/Look at the list\. \(error code: 1a2b3c4d\)$/);
  expect((await failed(409, {})).message).toBe('internal server error');
});

it('brings the line of the code that is wrong', async () => {
  answers(400, { error: { code: 'invalid_script', message: 'рядок 2: Unexpected token', field: 'source', line: 2 } });
  const error = await api.createTrigger('account', {} as never).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect(error).toMatchObject({ line: 2, code: 'invalid_script' });
});
