/** Strip trailing `/` without a regex (CodeQL js/polynomial-redos on `/\/+$/`). */
export function stripTrailingSlashes(value) {
  let s = String(value ?? "");
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end -= 1;
  return end === s.length ? s : s.slice(0, end);
}
