const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mean } = require('../lib/mean.js');
test('ignores NaN values', () => assert.equal(mean([1, NaN, 3]), 2));