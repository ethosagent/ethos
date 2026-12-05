// gen-1148
// pad-1148-0
// pad-1148-1
// pad-1148-2
// pad-1148-3
// pad-1148-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
