// seed-12
// pad-12-0
// pad-12-1
// pad-12-2
// pad-12-3
// pad-12-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
