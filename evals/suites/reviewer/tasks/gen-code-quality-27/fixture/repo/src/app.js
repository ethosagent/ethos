// gen-1156
// pad-1156-0
// pad-1156-1
// pad-1156-2
// pad-1156-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
