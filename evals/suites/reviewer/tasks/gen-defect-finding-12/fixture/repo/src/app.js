// gen-1012
// pad-1012-0
// pad-1012-1
// pad-1012-2
// pad-1012-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
