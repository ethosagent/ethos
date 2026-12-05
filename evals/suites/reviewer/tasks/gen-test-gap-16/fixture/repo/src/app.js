// gen-1102
// pad-1102-0
// pad-1102-1
// pad-1102-2
// pad-1102-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
