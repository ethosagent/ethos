// gen-1004
// pad-1004-0
// pad-1004-1
// pad-1004-2
// pad-1004-3
// pad-1004-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
