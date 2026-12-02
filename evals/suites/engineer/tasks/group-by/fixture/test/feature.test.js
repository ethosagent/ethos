const {groupBy}=require('../lib/group');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('g',()=>assert.deepEqual(groupBy([1,2,3,4],x=>x%2),{'0':[2,4],'1':[1,3]}));
