// gen-1061
// pad-1061-0
// pad-1061-1
// pad-1061-2
// pad-1061-3
// pad-1061-4
// pad-1061-5
// pad-1061-6
// pad-1061-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
