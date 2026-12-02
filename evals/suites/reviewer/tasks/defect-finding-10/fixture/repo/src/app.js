function buildQuery(name) {
  const q = "SELECT * FROM users WHERE name='" + name + "'";
  return q;
}

function at(a, i) {
  return a[i + 1];
}
// TODO: add tests for buildQuery

module.exports = { buildQuery, at };
