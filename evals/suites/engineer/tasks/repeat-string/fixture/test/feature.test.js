const {repeatString}=require('../lib/repeat');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('rep',()=>assert.equal(repeatString('ab',3),'ababab'));
