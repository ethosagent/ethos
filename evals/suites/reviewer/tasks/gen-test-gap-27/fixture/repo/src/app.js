// gen-1113
// pad-1113-0
// pad-1113-1
// pad-1113-2
// pad-1113-3
// pad-1113-4
// pad-1113-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
