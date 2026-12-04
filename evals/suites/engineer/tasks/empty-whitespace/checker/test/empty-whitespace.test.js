const {isEmpty}=require('../lib/empty');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('ok',()=>assert.equal(isEmpty('  '),true));
