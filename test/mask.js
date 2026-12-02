/**
 * Mask strings, comments and regex literals, keeping length and newlines.
 *
 * Brace counting must not read the inside of a literal: a function containing `'{'` used to
 * make the extractor run to the end of the file, which surfaced as "Unexpected token '}'"
 * from a probe that had nothing to do with that line.
 */
function maskNonCode(source) {
  const out = source.split('');
  const n = source.length;
  const blank = (from, to) => {
    for (let k = from; k < to; k += 1) if (out[k] !== '\n') out[k] = ' ';
  };
  const isRegexStart = (index) => {
    let j = index - 1;
    while (j >= 0 && /\s/.test(source[j])) j -= 1;
    if (j < 0) return true;
    if ('=(:,[{!&|?+-*%^~<>;'.includes(source[j])) return true;
    const before = source.slice(Math.max(0, j - 5), j + 1);
    return /(?:return|typeof|case|in|of|delete|void)$/.test(before);
  };
  const stack = [];
  let mode = 'code';
  let i = 0;
  while (i < n) {
    const c = source[i];
    const d = source[i + 1];
    if (mode === 'code') {
      if (c === '/' && d === '/') {
        const end = source.indexOf('\n', i);
        const stop = end < 0 ? n : end;
        blank(i, stop);
        i = stop;
        continue;
      }
      if (c === '/' && d === '*') {
        const end = source.indexOf('*/', i + 2);
        const stop = end < 0 ? n : end + 2;
        blank(i, stop);
        i = stop;
        continue;
      }
      if (c === "'" || c === '"') {
        mode = c;
        i += 1;
        continue;
      }
      if (c === '`') {
        stack.push({ kind: 'tpl', brace: 0 });
        mode = 'tpl';
        i += 1;
        continue;
      }
      if (c === '/' && isRegexStart(i)) {
        mode = 're';
        i += 1;
        continue;
      }
      const top = stack[stack.length - 1];
      if (top && top.kind === 'expr') {
        if (c === '{') top.brace += 1;
        else if (c === '}') {
          if (top.brace === 0) {
            // The closing `}` of `${...}` belongs to the template delimiter; blank it too, or
            // brace counting sees an unmatched closer and ends the extraction mid-template.
            blank(i, i + 1);
            stack.pop();
            mode = 'tpl';
            i += 1;
            continue;
          }
          top.brace -= 1;
        }
      }
      i += 1;
      continue;
    }
    if (mode === 're') {
      if (c === '\\') {
        blank(i, i + 2);
        i += 2;
        continue;
      }
      if (c === '/') {
        mode = 'code';
        i += 1;
        continue;
      }
      blank(i, i + 1);
      i += 1;
      continue;
    }
    if (mode === 'tpl') {
      if (c === '\\') {
        blank(i, i + 2);
        i += 2;
        continue;
      }
      if (c === '`') {
        stack.pop();
        mode = 'code';
        i += 1;
        continue;
      }
      if (c === '$' && d === '{') {
        blank(i, i + 2);
        stack.push({ kind: 'expr', brace: 0 });
        mode = 'code';
        i += 2;
        continue;
      }
      blank(i, i + 1);
      i += 1;
      continue;
    }
    // inside a normal string
    if (c === '\\') {
      blank(i, i + 2);
      i += 2;
      continue;
    }
    if (c === mode) {
      mode = 'code';
      i += 1;
      continue;
    }
    blank(i, i + 1);
    i += 1;
  }
  return out.join('');
}

module.exports = { maskNonCode };
