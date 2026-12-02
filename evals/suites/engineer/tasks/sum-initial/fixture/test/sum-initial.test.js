const {sum}=require('../lib/sum');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('ok',()=>assert.equal(sum([1,2,3]),6));
