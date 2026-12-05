// gen-1023
// pad-1023-0
// pad-1023-1
// pad-1023-2
// pad-1023-3
// pad-1023-4
// pad-1023-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
