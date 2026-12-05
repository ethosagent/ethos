const {countVowels}=require('../lib/vowels');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('v',()=>assert.equal(countVowels('Ethos'),2));
