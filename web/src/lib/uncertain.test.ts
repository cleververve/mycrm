import { describe, expect, it } from 'vitest';

import { ApiError } from '../api';
import { isUncertain } from './uncertain';

describe('an answer that did not arrive', () => {
  it('is not a refusal, and flows that are busy refuse before anything is written', () => {
    const errors = [new TypeError('Failed to fetch'), new ApiError(503, 'http_error', '', null), new ApiError(503, 'flows_busy', '', null), new ApiError(400, 'trigger_failed', '', null)];
    expect(errors.map(isUncertain)).toEqual([true, true, false, false]);
  });
});
