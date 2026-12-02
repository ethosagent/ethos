const {pick}=require('../lib/pick');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('pick',()=>assert.deepEqual(pick({a:1,b:2,c:3},['a','c']),{a:1,c:3}));
