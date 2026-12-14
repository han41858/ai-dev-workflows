import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sum } from '../src/sum.mjs';
test('덧셈을 유지한다', () => assert.equal(sum(3, 2), 5));
