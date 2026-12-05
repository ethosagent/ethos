// gen-1142
// pad-1142-0
// pad-1142-1
// pad-1142-2
// pad-1142-3
// pad-1142-4
// pad-1142-5
// pad-1142-6
// pad-1142-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
