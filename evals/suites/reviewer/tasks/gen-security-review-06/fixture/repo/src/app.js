// gen-1049
// pad-1049-0
// pad-1049-1
// pad-1049-2
// pad-1049-3
// pad-1049-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
