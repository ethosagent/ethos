// gen-1039
// pad-1039-0
// pad-1039-1
// pad-1039-2
// pad-1039-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
