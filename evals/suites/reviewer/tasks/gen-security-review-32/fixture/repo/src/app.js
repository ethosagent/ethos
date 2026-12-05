// gen-1075
// pad-1075-0
// pad-1075-1
// pad-1075-2
// pad-1075-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
