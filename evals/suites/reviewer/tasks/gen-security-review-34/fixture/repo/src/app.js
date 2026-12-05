// gen-1077
// pad-1077-0
// pad-1077-1
// pad-1077-2
// pad-1077-3
// pad-1077-4
// pad-1077-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
