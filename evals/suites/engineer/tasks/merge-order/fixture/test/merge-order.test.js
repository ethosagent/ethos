const {merge}=require('../lib/merge');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('ok',()=>assert.deepEqual(merge({a:1,b:1},{b:2}),{a:1,b:2}));
