function assertHttpUrl(u) {
  if (!/^https?:\/\//.test(u)) throw new Error('scheme required');
  return u;
}
module.exports = { assertHttpUrl };