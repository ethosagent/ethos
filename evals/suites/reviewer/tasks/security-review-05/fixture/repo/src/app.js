// seed-20
// pad-20-0
// pad-20-1
// pad-20-2
// pad-20-3
// pad-20-4
// pad-20-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
