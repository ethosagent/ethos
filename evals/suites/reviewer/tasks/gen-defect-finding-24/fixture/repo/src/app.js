// gen-1024
// pad-1024-0
// pad-1024-1
// pad-1024-2
// pad-1024-3
// pad-1024-4
// pad-1024-5
// pad-1024-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
