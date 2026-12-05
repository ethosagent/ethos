// gen-1014
// pad-1014-0
// pad-1014-1
// pad-1014-2
// pad-1014-3
// pad-1014-4
// pad-1014-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
