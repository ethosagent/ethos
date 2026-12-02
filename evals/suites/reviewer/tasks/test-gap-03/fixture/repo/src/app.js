// seed-26
// pad-26-0
// pad-26-1
// pad-26-2
// pad-26-3
// pad-26-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
