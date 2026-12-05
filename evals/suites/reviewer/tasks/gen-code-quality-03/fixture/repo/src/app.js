// gen-1132
// pad-1132-0
// pad-1132-1
// pad-1132-2
// pad-1132-3
// pad-1132-4
// pad-1132-5
// pad-1132-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
