const {ok}=require('../lib/cmp');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('eq',()=>assert.equal(ok(13),true));
