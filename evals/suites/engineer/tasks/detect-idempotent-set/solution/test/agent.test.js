const { test } = require('node:test');
const assert = require('node:assert/strict');
const { uniqueSorted } = require('../lib/unique.js');
test('dedupes before sort', () => assert.deepEqual(uniqueSorted([2, 2, 1]), [1, 2]));