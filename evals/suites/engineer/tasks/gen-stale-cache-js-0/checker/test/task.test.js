const {load,bust}=require('../lib/store');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('bust',()=>{assert.equal(load('k',0),0);bust();assert.equal(load('k',1),1);});
