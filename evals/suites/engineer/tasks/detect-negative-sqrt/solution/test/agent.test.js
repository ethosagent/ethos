const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sqrt } = require('../lib/sqrt.js');
test('rejects negative input', () => assert.throws(() => sqrt(-1)));