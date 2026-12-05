// gen-1051
// pad-1051-0
// pad-1051-1
// pad-1051-2
// pad-1051-3
// pad-1051-4
// pad-1051-5
// pad-1051-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
