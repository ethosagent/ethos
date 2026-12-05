// gen-1159
// pad-1159-0
// pad-1159-1
// pad-1159-2
// pad-1159-3
// pad-1159-4
// pad-1159-5
// pad-1159-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
