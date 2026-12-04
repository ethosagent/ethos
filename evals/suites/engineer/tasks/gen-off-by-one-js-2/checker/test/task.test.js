const {take}=require('../lib/take');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('take',()=>assert.deepEqual(take([1,2,3,4,5],3),[1,2,3]));
