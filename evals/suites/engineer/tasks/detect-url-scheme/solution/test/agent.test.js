const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assertHttpUrl } = require('../lib/url.js');
test('requires http scheme', () => assert.throws(() => assertHttpUrl('example.com')));