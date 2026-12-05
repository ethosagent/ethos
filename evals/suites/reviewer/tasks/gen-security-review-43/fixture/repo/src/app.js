// gen-1086
// pad-1086-0
// pad-1086-1
// pad-1086-2
// pad-1086-3
// pad-1086-4
// pad-1086-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
