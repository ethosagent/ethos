const {charLen}=require('../lib/len');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('len',()=>assert.equal(charLen('🙂🙂🙂'),3));
