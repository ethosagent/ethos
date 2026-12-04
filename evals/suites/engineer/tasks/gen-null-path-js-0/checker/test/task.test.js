const {base}=require('../lib/path');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('null',()=>assert.equal(base(null),''));
