function mean(nums) {
  const clean = nums.filter((n) => !Number.isNaN(n));
  if (clean.length === 0) return NaN;
  return clean.reduce((a, b) => a + b, 0) / clean.length;
}
module.exports = { mean };