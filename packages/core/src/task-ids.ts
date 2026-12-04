/**
 * Ids for ad hoc tasks. You name one with `--id`; otherwise the engine makes
 * a random one that matches `tasks.idPattern` in `.flows.yaml` and that no
 * task already has. The pattern is an ordinary regular expression, such as
 * `^WEB-\d{4}$`; the generator understands the parts an id pattern needs:
 * literals, `\d`, `\w`, `[A-Z0-9]` classes, `( | )` groups and the
 * quantifiers `{n}`, `{n,m}`, `?`, `+` and `*`.
 */

type Rng = () => number;

const DIGITS = "0123456789";
const WORD = `abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ${DIGITS}_`;

/** One random string the pattern matches. Throws on syntax it doesn't understand. */
function sample(pattern: string, rng: Rng): string {
  const src = pattern.replace(/^\^/, "").replace(/\$$/, "");
  let i = 0;
  const pick = (chars: string) => chars[Math.floor(rng() * chars.length)] ?? "";
  const range = (min: number, max: number) => min + Math.floor(rng() * (max - min + 1));

  const classChars = (): string => {
    let chars = "";
    let negate = false;
    if (src[i] === "^") (negate = true), i++;
    while (i < src.length && src[i] !== "]") {
      let c = src[i++]!;
      if (c === "\\") {
        const e = src[i++]!;
        chars += e === "d" ? DIGITS : e === "w" ? WORD : e;
        continue;
      }
      if (src[i] === "-" && src[i + 1] && src[i + 1] !== "]") {
        const end = src[i + 1]!;
        i += 2;
        for (let code = c.charCodeAt(0); code <= end.charCodeAt(0); code++) chars += String.fromCharCode(code);
        continue;
      }
      chars += c;
    }
    if (src[i] !== "]") throw new Error("unclosed [");
    i++;
    if (negate) throw new Error("negated classes aren't supported");
    return chars;
  };

  const atom = (): (() => string) => {
    const c = src[i++];
    if (c === undefined) throw new Error("pattern ends early");
    if (c === "(") {
      if (src.startsWith("?:", i)) i += 2;
      const inner = alternation();
      if (src[i++] !== ")") throw new Error("unclosed (");
      return inner;
    }
    if (c === "[") {
      const chars = classChars();
      return () => pick(chars);
    }
    if (c === "\\") {
      const e = src[i++];
      if (e === "d") return () => pick(DIGITS);
      if (e === "w") return () => pick(WORD);
      if (e === undefined || /[a-zA-Z]/.test(e)) throw new Error(`\\${e ?? ""} isn't supported`);
      return () => e;
    }
    if (c === ".") return () => pick(WORD);
    if ("*+?{}|)^$".includes(c)) throw new Error(`unexpected ${c}`);
    return () => c;
  };

  const term = (): (() => string) => {
    const a = atom();
    const q = src[i];
    let min = 1;
    let max = 1;
    if (q === "?") (min = 0), (max = 1), i++;
    else if (q === "+") (min = 1), (max = 3), i++;
    else if (q === "*") (min = 0), (max = 3), i++;
    else if (q === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(src.slice(i));
      if (!m) throw new Error("bad {n,m}");
      min = Number(m[1]);
      max = m[2] === undefined ? min : m[2] === "" ? min + 3 : Number(m[2]);
      i += m[0].length;
    }
    return () => Array.from({ length: range(min, max) }, a).join("");
  };

  const sequence = (): (() => string) => {
    const parts: (() => string)[] = [];
    while (i < src.length && src[i] !== "|" && src[i] !== ")") parts.push(term());
    return () => parts.map((p) => p()).join("");
  };

  function alternation(): () => string {
    const branches = [sequence()];
    while (src[i] === "|") {
      i++;
      branches.push(sequence());
    }
    return () => branches[Math.floor(rng() * branches.length)]!();
  }

  const whole = alternation();
  if (i < src.length) throw new Error(`unexpected ${src[i]}`);
  return whole();
}

/**
 * A random id that matches `pattern` and isn't in `taken`. Throws with a
 * reason when the pattern can't be sampled, or every try collides.
 */
export function generateTaskId(pattern: string, taken: Iterable<string>, rng: Rng = Math.random): string {
  const used = new Set(taken);
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch (e) {
    throw new Error(`tasks.idPattern ${pattern} isn't a valid regular expression: ${(e as Error).message}`);
  }
  for (let tries = 0; tries < 200; tries++) {
    let id: string;
    try {
      id = sample(pattern, rng);
    } catch (e) {
      throw new Error(`can't make an id from tasks.idPattern ${pattern} (${(e as Error).message}); pass --id instead`);
    }
    if (re.test(id) && !used.has(id)) return id;
  }
  throw new Error(`every id tasks.idPattern ${pattern} produced is taken; pass --id instead`);
}

/** Why `id` can't name a new task, or undefined when it can. */
export function taskIdProblem(id: string, pattern: string, taken: Iterable<string>): string | undefined {
  if (!/^[\w.-]+$/.test(id)) return `${id} isn't a usable id: use letters, digits, dots, dashes and underscores`;
  if (new Set(taken).has(id)) return `${id} is already a task`;
  if (!new RegExp(pattern).test(id)) return `${id} doesn't match tasks.idPattern ${pattern}`;
  return undefined;
}
