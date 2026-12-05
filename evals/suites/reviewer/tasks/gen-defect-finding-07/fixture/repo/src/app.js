// gen-1007
// pad-1007-0
// pad-1007-1
// pad-1007-2
// pad-1007-3
// pad-1007-4
// pad-1007-5
// pad-1007-6
// pad-1007-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
