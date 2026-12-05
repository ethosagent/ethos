// gen-1096
// pad-1096-0
// pad-1096-1
// pad-1096-2
// pad-1096-3
// pad-1096-4
// pad-1096-5
// pad-1096-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
