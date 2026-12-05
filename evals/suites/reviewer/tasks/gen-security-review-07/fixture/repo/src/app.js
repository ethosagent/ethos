// gen-1050
// pad-1050-0
// pad-1050-1
// pad-1050-2
// pad-1050-3
// pad-1050-4
// pad-1050-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
