const {toUtcHour}=require('../lib/tz');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('utc',()=>assert.equal(toUtcHour('2020-06-01T05:00:00Z'),5));
