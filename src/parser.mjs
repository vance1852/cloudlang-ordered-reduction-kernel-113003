// 规程语言递归下降解析：token 流 -> AST + 规范化 Program。
// 三类语句：
//   <name> <rowArg> = <expr> ;
//   contract <name> numeric <f64|f32> ;  （后续可跟 allow / nan / signed-zero / layout 子句）
//   rank top <k> by <name> <desc|asc>, key <asc|desc> ;（可跟 missing/nan/signed-zero 子句）

import { tokenize } from './lexer.mjs';

export function parse(source) {
  const tokens = tokenize(source);
  const p = new Parser(tokens);
  return p.parseProgram();
}

class Parser {
  constructor(tokens) { this.tokens = tokens; this.i = 0; }
  get peek() { return this.tokens[this.i]; }
  next() { const t = this.peek; this.i++; return t; }
  at(type, value) {
    return this.peek.type === type && (value === undefined || this.peek.value === value);
  }
  eat(type, value) {
    if (!this.at(type, value)) {
      const t = this.peek;
      throw new ParseError(
        `期望 ${type}${value === undefined ? '' : ' ' + value}，实际得到 ${t.type} ${JSON.stringify(t.value)}`,
        t.line, t.col,
      );
    }
    return this.next();
  }
  kw(value) { return this.eat('keyword', value); }
  isKw(value) { return this.at('keyword', value); }
  punct(value) { return this.eat('punct', value); }
  isPunct(value) { return this.at('punct', value); }

  parseProgram() {
    const defs = [];
    const contracts = new Map();
    const ranks = [];
    while (!this.at('eof')) {
      if (this.isKw('contract')) this.parseContract(contracts);
      else if (this.isKw('rank')) this.parseRank(ranks);
      else this.parseDef(defs);
    }
    return { defs, contracts, ranks };
  }

  parseDef(defs) {
    const nameTok = this.eat('ident');
    const rowArgTok = this.eat('ident');
    this.punct('=');
    const body = this.parseExpr();
    this.punct(';');
    defs.push({
      kind: 'def', name: nameTok.value, rowArg: rowArgTok.value, body,
      line: nameTok.line, col: nameTok.col,
    });
  }

  parseContract(contracts) {
    const head = this.kw('contract');
    const nameTok = this.eat('ident');
    this.kw('numeric');
    const precTok = this.eat('ident');
    if (!['f64', 'f32'].includes(precTok.value)) {
      throw new ParseError(`契约精度只支持 f64/f32，得到 ${precTok.value}`, precTok.line, precTok.col);
    }
    this.punct(';');
    const c = {
      kind: 'contract', name: nameTok.value, precision: precTok.value,
      reorder: null, // rank-stable | never | always
      fused: false,
      layout: 'seq', // seq | pair | any
      nan: null, // reject | propagate | ordered（由 rank 条款补默认）
      signedZero: null, // equal | distinct
      line: head.line, col: head.col,
    };
    this.parseContractClauses(c);
    if (contracts.has(c.name)) throw new ParseError(`契约 ${c.name} 重复声明`, head.line, head.col);
    contracts.set(c.name, c);
  }

  parseContractClauses(c) {
    while (this.isKw('allow') || this.isKw('nan') || this.isKw('signed-zero') || this.isKw('layout')) {
      if (this.isKw('layout')) {
        this.kw('layout');
        const t = this.next();
        if (t.type !== 'keyword' || !['seq', 'pair', 'any'].includes(t.value)) {
          throw new ParseError(`layout 只支持 seq/pair/any，得到 ${t.value}`, t.line, t.col);
        }
        c.layout = t.value;
        this.punct(';');
      } else if (this.isKw('allow')) {
        this.kw('allow');
        if (this.isKw('reorder')) {
          this.kw('reorder');
          this.kw('if');
          this.kw('rank-stable');
          c.reorder = 'rank-stable';
          this.punct(';');
        } else if (this.isKw('fused')) {
          this.kw('fused');
          c.fused = true;
          this.punct(';');
        } else {
          const t = this.peek;
          throw new ParseError(`allow 子句只认识 reorder if rank-stable / fused`, t.line, t.col);
        }
      } else if (this.isKw('nan')) {
        this.kw('nan');
        const t = this.next();
        if (!['reject', 'propagate', 'ordered'].includes(t.value)) {
          throw new ParseError(`nan 策略只支持 reject/propagate/ordered`, t.line, t.col);
        }
        c.nan = t.value;
        this.punct(';');
      } else {
        this.kw('signed-zero');
        const t = this.next();
        if (!['equal', 'distinct'].includes(t.value)) {
          throw new ParseError(`signed-zero 只支持 equal/distinct`, t.line, t.col);
        }
        c.signedZero = t.value;
        this.punct(';');
      }
    }
  }

  parseRank(ranks) {
    const head = this.kw('rank');
    this.kw('top');
    const kTok = this.eat('number');
    if (!Number.isInteger(kTok.value) || kTok.value <= 0) {
      throw new ParseError(`top k 必须是正整数`, kTok.line, kTok.col);
    }
    this.kw('by');
    const scoreTok = this.eat('ident');
    const dirTok = this.next();
    if (!['desc', 'asc'].includes(dirTok.value)) {
      throw new ParseError(`排序方向只支持 desc/asc`, dirTok.line, dirTok.col);
    }
    this.punct(',');
    this.kw('key');
    const keyTok = this.next();
    if (!['asc', 'desc'].includes(keyTok.value)) {
      throw new ParseError(`定序键方向只支持 asc/desc`, keyTok.line, keyTok.col);
    }
    this.punct(';');
    const r = {
      kind: 'rank', k: kTok.value, score: scoreTok.value,
      direction: dirTok.value, keyDirection: keyTok.value,
      missing: 'incomplete', // incomplete | zero
      nan: null, signedZero: null,
      line: head.line, col: head.col,
    };
    this.parseRankClauses(r);
    ranks.push(r);
  }

  parseRankClauses(r) {
    while (this.isKw('missing') || this.isKw('nan') || this.isKw('signed-zero')) {
      if (this.isKw('missing')) {
        this.kw('missing');
        const t = this.next();
        if (!['incomplete', 'zero'].includes(t.value)) {
          throw new ParseError(`missing 策略只支持 incomplete/zero`, t.line, t.col);
        }
        r.missing = t.value;
        this.punct(';');
      } else if (this.isKw('nan')) {
        this.kw('nan');
        const t = this.next();
        if (!['reject', 'propagate', 'ordered'].includes(t.value)) {
          throw new ParseError(`nan 策略只支持 reject/propagate/ordered`, t.line, t.col);
        }
        r.nan = t.value;
        this.punct(';');
      } else {
        this.kw('signed-zero');
        const t = this.next();
        if (!['equal', 'distinct'].includes(t.value)) {
          throw new ParseError(`signed-zero 只支持 equal/distinct`, t.line, t.col);
        }
        r.signedZero = t.value;
        this.punct(';');
      }
    }
  }

  // 表达式：+/- 最低，*// 次之，一元负号，原子（字面量/字段/括号/内建/归约）
  parseExpr() { return this.parseAdd(); }

  parseAdd() {
    let left = this.parseMul();
    while (this.isPunct('+') || this.isPunct('-')) {
      const op = this.next().value;
      const right = this.parseMul();
      left = { kind: 'bin', op, left, right };
    }
    return left;
  }

  parseMul() {
    let left = this.parseUnary();
    while (this.isPunct('*') || this.isPunct('/')) {
      const op = this.next().value;
      const right = this.parseUnary();
      left = { kind: 'bin', op, left, right };
    }
    return left;
  }

  parseUnary() {
    if (this.isPunct('-')) {
      const t = this.next();
      return { kind: 'neg', arg: this.parseUnary(), line: t.line, col: t.col };
    }
    return this.parseAtom();
  }

  parseAtom() {
    const t = this.peek;
    if (this.isPunct('(')) {
      this.next();
      const e = this.parseExpr();
      this.punct(')');
      return e;
    }
    if (t.type === 'number') { this.next(); return { kind: 'num', value: t.value }; }
    if (t.type === 'ident') { this.next(); return { kind: 'field', path: t.value }; }
    if (t.type === 'keyword') {
      if (['sum', 'product', 'fma', 'reduce'].includes(t.value)) return this.parseBuiltin();
    }
    throw new ParseError(`无法解析的表达式记号 ${JSON.stringify(t.value)}`, t.line, t.col);
  }

  parseBuiltin() {
    const head = this.next();

    // reduce add each <expr> / reduce mul each <expr>：无括号形式
    if (head.value === 'reduce') {
      const opTok = this.next();
      if (!['add', 'mul'].includes(opTok.value)) {
        throw new ParseError(`reduce 只支持 add/mul，得到 ${opTok.value}`, opTok.line, opTok.col);
      }
      this.kw('each');
      const body = this.parseExpr();
      return { kind: 'reduce', op: opTok.value, source: body };
    }

    this.punct('(');
    const args = [];
    if (!this.isPunct(')')) {
      args.push(this.parseExpr());
      while (this.isPunct(',')) { this.next(); args.push(this.parseExpr()); }
    }
    this.punct(')');

    if (head.value === 'fma') {
      if (args.length !== 3) throw new ParseError('fma 需要 3 个参数', head.line, head.col);
      return { kind: 'fma', a: args[0], b: args[1], c: args[2] };
    }
    if (head.value === 'sum') {
      if (args.length !== 1) throw new ParseError('sum 需要 1 个参数', head.line, head.col);
      return { kind: 'reduce', op: 'add', source: args[0] };
    }
    if (head.value === 'product') {
      if (args.length !== 2) throw new ParseError('product(a, b) 需要恰好 2 个参数，做逐元素乘积', head.line, head.col);
      return { kind: 'bin', op: '*', left: args[0], right: args[1] };
    }
    throw new ParseError(`未知内建 ${head.value}`, head.line, head.col);
  }
}

export class ParseError extends Error {
  constructor(message, line, col) {
    super(`语法错误（${line}:${col}）：${message}`);
    this.name = 'ParseError';
    this.line = line;
    this.col = col;
  }
}
