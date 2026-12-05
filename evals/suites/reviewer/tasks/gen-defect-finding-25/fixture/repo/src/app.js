// gen-1025
// pad-1025-0
// pad-1025-1
// pad-1025-2
// pad-1025-3
// pad-1025-4
// pad-1025-5
// pad-1025-6
// pad-1025-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
