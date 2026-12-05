// gen-1133
// pad-1133-0
// pad-1133-1
// pad-1133-2
// pad-1133-3
// pad-1133-4
// pad-1133-5
// pad-1133-6
// pad-1133-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
