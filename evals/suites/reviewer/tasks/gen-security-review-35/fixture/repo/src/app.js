// gen-1078
// pad-1078-0
// pad-1078-1
// pad-1078-2
// pad-1078-3
// pad-1078-4
// pad-1078-5
// pad-1078-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
