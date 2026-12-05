// seed-27
// pad-27-0
// pad-27-1
// pad-27-2
// pad-27-3
// pad-27-4
// pad-27-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
