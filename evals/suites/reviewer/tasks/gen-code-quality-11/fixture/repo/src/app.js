// gen-1140
// pad-1140-0
// pad-1140-1
// pad-1140-2
// pad-1140-3
// pad-1140-4
// pad-1140-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
