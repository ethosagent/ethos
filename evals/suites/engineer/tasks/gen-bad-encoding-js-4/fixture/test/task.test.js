const {readLatin}=require('../lib/enc');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('enc',()=>assert.equal(readLatin(Buffer.from('café','utf8')),'café'));
