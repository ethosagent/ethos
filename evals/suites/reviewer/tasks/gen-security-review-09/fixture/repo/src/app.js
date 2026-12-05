// gen-1052
// pad-1052-0
// pad-1052-1
// pad-1052-2
// pad-1052-3
// pad-1052-4
// pad-1052-5
// pad-1052-6
// pad-1052-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
