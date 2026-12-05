// gen-1085
// pad-1085-0
// pad-1085-1
// pad-1085-2
// pad-1085-3
// pad-1085-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
