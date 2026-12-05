// gen-1115
// pad-1115-0
// pad-1115-1
// pad-1115-2
// pad-1115-3
// pad-1115-4
// pad-1115-5
// pad-1115-6
// pad-1115-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
