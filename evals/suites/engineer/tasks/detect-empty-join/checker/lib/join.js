function joinParts(parts) {
  if (parts.length === 0) throw new Error('empty');
  return parts.join('-');
}
module.exports = { joinParts };