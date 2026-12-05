const {formatBytes}=require('../lib/old');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('fmt',()=>assert.equal(formatBytes(512),'512 B'));
