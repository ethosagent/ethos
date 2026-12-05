// seed-6
// pad-6-0
// pad-6-1
// pad-6-2
// pad-6-3
// pad-6-4
// pad-6-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
