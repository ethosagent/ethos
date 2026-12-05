const {uniqueSorted}=require('../lib/uniq');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('ok',()=>assert.deepEqual(uniqueSorted([3,1,3]),[1,3]));
