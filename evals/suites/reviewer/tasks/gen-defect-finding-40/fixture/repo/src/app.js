// gen-1040
// pad-1040-0
// pad-1040-1
// pad-1040-2
// pad-1040-3
// pad-1040-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
