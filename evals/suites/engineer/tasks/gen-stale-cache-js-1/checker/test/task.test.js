const {load,bust}=require('../lib/store');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('bust',()=>{assert.equal(load('k',1),1);bust();assert.equal(load('k',2),2);});
