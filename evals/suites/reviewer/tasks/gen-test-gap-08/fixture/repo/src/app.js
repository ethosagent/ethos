// gen-1094
// pad-1094-0
// pad-1094-1
// pad-1094-2
// pad-1094-3
// pad-1094-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
