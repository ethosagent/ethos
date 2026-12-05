// gen-1169
// pad-1169-0
// pad-1169-1
// pad-1169-2
// pad-1169-3
// pad-1169-4
// pad-1169-5
// pad-1169-6
// pad-1169-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
