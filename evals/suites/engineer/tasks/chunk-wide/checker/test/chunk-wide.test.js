const {chunk}=require('../lib/chunk');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('ok',()=>assert.deepEqual(chunk([1,2,3,4],2),[[1,2],[3,4]]));
