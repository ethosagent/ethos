// gen-1021
// pad-1021-0
// pad-1021-1
// pad-1021-2
// pad-1021-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
