// gen-1016
// pad-1016-0
// pad-1016-1
// pad-1016-2
// pad-1016-3
// pad-1016-4
// pad-1016-5
// pad-1016-6
// pad-1016-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
