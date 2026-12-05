const {lastN}=require('../lib/slice');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('ok',()=>assert.deepEqual(lastN([1,2,3,4],2),[3,4]));
