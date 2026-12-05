// gen-1167
// pad-1167-0
// pad-1167-1
// pad-1167-2
// pad-1167-3
// pad-1167-4
// pad-1167-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
