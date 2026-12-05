// seed-13
// pad-13-0
// pad-13-1
// pad-13-2
// pad-13-3
// pad-13-4
// pad-13-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
