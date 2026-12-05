// gen-1070
// pad-1070-0
// pad-1070-1
// pad-1070-2
// pad-1070-3
// pad-1070-4
// pad-1070-5
// pad-1070-6
// pad-1070-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
