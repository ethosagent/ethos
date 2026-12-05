// gen-1013
// pad-1013-0
// pad-1013-1
// pad-1013-2
// pad-1013-3
// pad-1013-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
