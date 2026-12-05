// gen-1067
// pad-1067-0
// pad-1067-1
// pad-1067-2
// pad-1067-3
// pad-1067-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
