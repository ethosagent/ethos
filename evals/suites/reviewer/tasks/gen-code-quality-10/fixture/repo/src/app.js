// gen-1139
// pad-1139-0
// pad-1139-1
// pad-1139-2
// pad-1139-3
// pad-1139-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
