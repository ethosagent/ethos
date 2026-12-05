// gen-1041
// pad-1041-0
// pad-1041-1
// pad-1041-2
// pad-1041-3
// pad-1041-4
// pad-1041-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
