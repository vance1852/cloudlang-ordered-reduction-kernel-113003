// 规程语言词法分析。
// 关键字按值匹配；标识符支持点号（row.value、row.weight）；数字为 f64 字面量。
// 注释从 # 到行尾；语句以分号结束，换行本身无语法含义。

const KEYWORDS = new Set([
  'reduce', 'add', 'mul', 'each', 'sum', 'product', 'fma',
  'contract', 'numeric', 'allow', 'reorder', 'if', 'rank-stable', 'never', 'always',
  'rank', 'top', 'by', 'desc', 'asc', 'key', 'missing', 'incomplete', 'zero',
  'nan', 'reject', 'propagate', 'ordered', 'signed-zero', 'equal', 'distinct',
  'seq', 'pair', 'fused', 'true', 'false', 'layout',
]);

const TWO_CHAR = new Set(['<=', '>=', '==', '!=']);

export function tokenize(source) {
  const text = source.toString('utf8');
  const tokens = [];
  let i = 0;
  const push = (type, value, line, col) => tokens.push({ type, value, line, col });

  while (i < text.length) {
    const ch = text[i];
    const { line, col } = locate(text, i);

    if (ch === '#') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (/\s/.test(ch)) { i++; continue; }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_.]/.test(text[j])) j++;
      let word = text.slice(i, j);
      // 带连字符的复合关键字：rank-stable / signed-zero
      if (text[j] === '-' && /[a-z]/.test(text[j + 1] ?? '')) {
        let k = j + 1;
        while (k < text.length && /[a-z]/.test(text[k])) k++;
        const compound = text.slice(i, k);
        if (KEYWORDS.has(compound)) { word = compound; j = k; }
      }
      push(KEYWORDS.has(word) ? 'keyword' : 'ident', word, line, col);
      i = j;
      continue;
    }

    if (/[0-9.]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[0-9.eE+\-]/.test(text[j])) {
        // 指数符号后才允许 +/-
        if ((text[j] === '+' || text[j] === '-') && !/eE/.test(text[j - 1])) break;
        j++;
      }
      const lit = text.slice(i, j);
      if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$|^-?\.\d+([eE][+-]?\d+)?$|^-?\d+\.[eE][+-]?\d+$/.test(lit)) {
        throw new LexError(`无法识别的数字字面量 ${lit}`, line, col);
      }
      push('number', Number(lit), line, col);
      i = j;
      continue;
    }

    const two = text.slice(i, i + 2);
    if (TWO_CHAR.has(two)) { push('punct', two, line, col); i += 2; continue; }
    if ('(),;'.includes(ch)) { push('punct', ch, line, col); i++; continue; }
    if (ch === '=') { push('punct', '=', line, col); i++; continue; }

    throw new LexError(`无法识别的字符 ${JSON.stringify(ch)}`, line, col);
  }
  push('eof', null, locate(text, text.length).line, 1);
  return tokens;
}

function locate(text, offset) {
  let line = 1;
  let lastNl = -1;
  for (let k = 0; k < offset; k++) {
    if (text[k] === '\n') { line++; lastNl = k; }
  }
  return { line, col: offset - lastNl };
}

export class LexError extends Error {
  constructor(message, line, col) {
    super(`词法错误（${line}:${col}）：${message}`);
    this.name = 'LexError';
    this.line = line;
    this.col = col;
  }
}
