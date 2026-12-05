// gen-1106
// pad-1106-0
// pad-1106-1
// pad-1106-2
// pad-1106-3
// pad-1106-4
// pad-1106-5
// pad-1106-6
// pad-1106-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
