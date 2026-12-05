function sqrt(x) {
  if (x < 0) throw new Error('negative');
  return Math.sqrt(x);
}
module.exports = { sqrt };