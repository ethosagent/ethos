const { test } = require('node:test');
const assert = require('node:assert/strict');
const { joinParts } = require('../lib/join.js');
test('rejects empty array', () => assert.throws(() => joinParts([])));