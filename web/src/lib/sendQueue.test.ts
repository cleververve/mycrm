import { expect, test, vi } from 'vitest';

import { ApiError } from '../api';
import { Outdated, sendEach, type Outcome } from './sendQueue';

const refusal = (code: string, status = 400) => new ApiError(status, code, `the server said ${code}`, null);

/** Отправляет письма «1», «2»…; `answers` — чем ответили на каждое: `null` — ушло. Ответ — исходы по порядку и причина остановки. */
async function run(answers: (Error | null)[], { preparing = false, stopAfter = Infinity } = {}) {
  const outcomes: string[] = [];
  const sent: number[] = [];
  const fail = async (n: number) => {
    if (answers[n]) throw answers[n];
  };
  const halted = await sendEach(
    answers.map((_, n) => n),
    async (n) => {
      if (preparing) await fail(n);
      return async () => {
        sent.push(n);
        await fail(n);
      };
    },
    () => outcomes.length >= stopAfter,
    vi.fn(),
    (_, outcome: Outcome) => outcomes.push(outcome.state),
  );
  return { outcomes: outcomes.join(' '), sent: sent.length, halted };
}

test('letters go one by one, and a refusal of one does not stop the others', async () => {
  let inside = 0;
  await sendEach(
    [1, 2, 3],
    async () => async () => {
      inside += 1;
      expect(inside).toBe(1);
      await Promise.resolve();
      inside -= 1;
    },
    () => false,
    vi.fn(),
    (_, outcome) => expect(outcome).toEqual({ state: 'sent' }),
  );
  for (const code of ['already_emailed', 'forbidden', 'reminder_changed', 'validation_failed', 'mail_failed']) {
    expect(await run([null, refusal(code), null]), code).toEqual({ outcomes: 'sent refused sent', sent: 3, halted: null });
  }
  expect((await run([new Outdated('changed'), null], { preparing: true })).outcomes).toBe('refused sent');
});

test('it stops when the rest would end the same way', async () => {
  for (const error of [refusal('mail_not_configured', 409), refusal('sender_changed', 409), refusal('unauthorized', 401), refusal('unavailable', 503)]) {
    expect(await run([null, error, null]), error.code).toEqual({ outcomes: 'sent refused', sent: 2, halted: error.message });
  }
  // До отправки дело не дошло: ничего не ушло.
  expect(await run([new TypeError('Failed to fetch'), null], { preparing: true })).toEqual({ outcomes: 'refused', sent: 0, halted: 'The server did not answer, and the letter was not sent.' });
  expect(await run([refusal('connection_lost', 503), null], { preparing: true })).toMatchObject({ outcomes: 'refused', sent: 0 });
});

test('a letter whose answer was lost is unknown, and nothing goes after it', async () => {
  for (const error of [refusal('mail_uncertain', 504), new TypeError('Failed to fetch'), refusal('http_error', 502)]) {
    const { outcomes, sent, halted } = await run([error, null]);
    expect([outcomes, sent, halted !== null]).toEqual(['unknown', 1, true]);
  }
});

test('three refusals of the mail server without a letter between them are enough', async () => {
  const no = refusal('mail_failed');
  expect(await run([no, no, no, null])).toEqual({ outcomes: 'refused refused refused', sent: 3, halted: no.message });
  expect((await run([no, no, null, no, no, null])).outcomes).toBe('refused refused sent refused refused sent');
  expect((await run([no, refusal('template_failed'), no, null])).sent).toBe(3);
  // Отказ, до почты не дошедший, их не отменяет.
  expect((await run([no, refusal('already_emailed', 409), no, no, null])).sent).toBe(4);
});

test('stopped while a letter was being prepared, it does not send that one', async () => {
  let isStopped = false;
  const [send, note] = [vi.fn(async () => {}), vi.fn()];
  await sendEach([1, 2], async () => { isStopped = true; return send; }, () => isStopped, vi.fn(), note);
  expect([send.mock.calls.length, note.mock.calls.length]).toEqual([0, 0]);
});

test('stopped, it sends no more', async () => {
  expect(await run([null, null, null], { stopAfter: 1 })).toEqual({ outcomes: 'sent', sent: 1, halted: null });
});
