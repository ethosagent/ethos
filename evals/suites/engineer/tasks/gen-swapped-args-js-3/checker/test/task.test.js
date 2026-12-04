const {sub}=require('../lib/arith');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('sub',()=>assert.equal(sub(10,6),4));
