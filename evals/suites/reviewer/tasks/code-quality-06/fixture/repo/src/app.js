// seed-5
// pad-5-0
// pad-5-1
// pad-5-2
// pad-5-3
// pad-5-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
