const {total}=require('../lib/vars');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('t',()=>assert.equal(total([1,2,3]),6));
