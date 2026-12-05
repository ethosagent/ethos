// gen-1069
// pad-1069-0
// pad-1069-1
// pad-1069-2
// pad-1069-3
// pad-1069-4
// pad-1069-5
// pad-1069-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
