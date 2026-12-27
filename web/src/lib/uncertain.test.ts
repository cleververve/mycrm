import { describe, expect, it } from 'vitest';

import { ApiError } from '../api';
import { isUncertain } from './uncertain';

describe('an answer that did not arrive', () => {
  it('is not a refusal, and a server that is busy refuses before anything is written', () => {
    const errors = [new TypeError('Failed to fetch'), new ApiError(503, 'http_error', '', null), new ApiError(503, 'connection_lost', '', null), new ApiError(503, 'flows_busy', '', null), new ApiError(503, 'unavailable', '', null), new ApiError(503, 'busy', '', null), new ApiError(409, 'conflict', '', null), new ApiError(400, 'trigger_failed', '', null)];
    expect(errors.map(isUncertain)).toEqual([true, true, true, false, false, false, false, false]);
  });
});
