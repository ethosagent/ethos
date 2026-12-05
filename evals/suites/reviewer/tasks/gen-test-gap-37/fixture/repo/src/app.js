// gen-1123
// pad-1123-0
// pad-1123-1
// pad-1123-2
// pad-1123-3
// pad-1123-4
// pad-1123-5
// pad-1123-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
