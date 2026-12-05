const {readLatin}=require('../lib/enc');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('enc',()=>assert.equal(readLatin(Buffer.from('naïve','utf8')),'naïve'));
