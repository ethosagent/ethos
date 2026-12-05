// gen-1103
// pad-1103-0
// pad-1103-1
// pad-1103-2
// pad-1103-3
// pad-1103-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
