import { AccountsError } from "./model.ts";

export const maxRulePattern = 160;
const metacharacters = "\\.^$[]?*+(){}|";
const whitespace = " \t\r\n\v\f";
const fold = (text: string) => /^[\x00-\x7f]*$/u.test(text) ? text.toLowerCase() : text.replace(/[A-Z]/g, letter => letter.toLowerCase());
type TestChar = (char: string) => boolean;
type Atom = { test: TestChar; repeat: string; literal?: string };

// Shared across every pattern and row in one plan. Budget the scan as well as the
// DP cells; do not return partial matches if a request would take too much work.
export function regexBudget() {
  let remaining = 12_000_000;
  return (work: number) => {
    remaining -= work;
    if (remaining < 0) throw new AccountsError("Regex matching reached its work limit. Try an anchored literal prefix or Exact details. For imports, you can also pause broad rules or preview fewer files.");
  };
}

/** A flat regex subset. Only fixed, trusted patterns are ever passed to V8's RegExp engine. */
export function compileRulePattern(raw: unknown) {
  if (typeof raw !== "string" || !raw.isWellFormed() || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(raw) || !raw.trim() || raw.length > maxRulePattern) {
    throw new AccountsError(`Enter a single-line regex pattern of 1–${maxRulePattern} characters (not just whitespace).`);
  }
  const source = Array.from(raw);
  let i = 0;
  const atStart = source[i] === "^";
  if (atStart) i++;
  let atEnd = false;
  const atoms: Atom[] = [];
  const literal = (text: string) => {
    const char = fold(text);
    return { test: (input: string) => input === char, literal: char };
  };
  function invalid(message: string): never {
    throw new AccountsError(`Regex near position ${i}: ${message}`);
  }
  function escape(inClass: boolean): Omit<Atom, "repeat"> {
    const char = source[i++];
    if (char && (metacharacters + "- /").includes(char)) return literal(char);
    if (char === "t") return literal("\t");
    if (char === "r") return literal("\r");
    if (char === "n") return literal("\n");
    if (!inClass) {
      if (char === "d") return { test: char => char >= "0" && char <= "9" };
      if (char === "w") return { test: char => (char >= "a" && char <= "z") || (char >= "0" && char <= "9") || char === "_" };
      if (char === "s") return { test: char => whitespace.includes(char) };
    }
    return invalid(inClass ? "Use literal characters or ranges inside brackets (for digits, write [0-9])." :
      "Use \\d, \\w, \\s, \\t, \\r, \\n, or escape punctuation like \\.. Backreferences and other escapes are not supported.");
  }
  function characterClass(): Omit<Atom, "repeat"> {
    const negate = source[i] === "^";
    if (negate) i++;
    const members: TestChar[] = [];
    const member = () => {
      const char = source[i++];
      if (char === "\\") return escape(true).literal!;
      if (!char || "[]-".includes(char)) return invalid("Escape a literal bracket or hyphen inside brackets (e.g. \\-).");
      return fold(char);
    };
    while (i < source.length && source[i] !== "]") {
      const first = member();
      if (source[i] === "-") {
        i++;
        const last = member();
        if (!((first >= "a" && last <= "z") || (first >= "0" && last <= "9")) || first > last) {
          return invalid("Use an ascending ASCII letter range or digit range, such as A-Z or 0-9.");
        }
        members.push(char => char >= first && char <= last);
      } else members.push(char => char === first);
    }
    if (source[i] !== "]" || !members.length) return invalid("Use a closed, non-empty character class, such as [0-9].");
    i++;
    return { test: char => members.some(test => test(char)) !== negate };
  }
  while (i < source.length) {
    const char = source[i++];
    if (char === "$" && i === source.length) { atEnd = true; break; }
    const atom = char === "[" ? characterClass() : char === "\\" ? escape(false) : char === "."
      ? { test: (input: string) => !"\n\r\u2028\u2029".includes(input) }
      : metacharacters.includes(char)
        ? invalid("Use ^ only at the start, $ only at the end, and ?, * or + once after a character, dot or class. Groups, alternatives and {n} repeats are not supported; escape literal punctuation.")
        : literal(char);
    const next = source[i];
    const repeat = next && "?*+".includes(next) ? source[i++] : "";
    atoms.push({ ...atom, repeat });
  }
  if (!atoms.some(atom => atom.repeat !== "?" && atom.repeat !== "*")) {
    throw new AccountsError("Include at least one required character or token; a regex that can match empty text is not allowed.");
  }

  // Fast path for literals, and reject non-candidates before running the matcher.
  const prefixEnd = atoms.findIndex(atom => atom.literal === undefined || atom.repeat !== "");
  const prefix = atoms.slice(0, prefixEnd === -1 ? atoms.length : prefixEnd).map(atom => atom.literal).join("");
  const steps = atStart && prefix ? atoms.slice(prefixEnd) : atoms;
  return (details: string, spend: ReturnType<typeof regexBudget>) => {
    // Anchored prefixes can reject unrelated rows without scanning or folding
    // their whole details, even in a large ledger.
    if (atStart && prefix) {
      spend(1 + Math.min(details.length, prefix.length));
      if (fold(details.slice(0, prefix.length)) !== prefix) return false;
      if (prefixEnd === -1) return !atEnd || details.length === prefix.length;
      details = details.slice(prefix.length);
    }
    spend(1 + details.length);
    let text = fold(details);
    if (prefixEnd === -1) return atEnd ? text.endsWith(prefix) : text.includes(prefix);
    if (!atStart && prefix) {
      const start = text.indexOf(prefix);
      if (start === -1) return false;
      text = text.slice(start);
    }
    // Across all classes, at most source.length member checks per position. Use
    // the UTF-16 length as an upper bound before allocating the code points or
    // scanning any DP cells.
    spend((text.length + 1) * (source.length + 2));
    const chars = Array.from(text);
    const n = chars.length;
    let rest = new Uint8Array(n + 1), row = new Uint8Array(n + 1);
    if (!atEnd) rest.fill(1);
    else rest[n] = 1;
    // row[j] says whether this atom + the remaining pattern can match starting
    // at j. A repeat reads row[j+1], never revisiting a state or recursing.
    for (let k = steps.length - 1; k >= 0; k--) {
      const { test, repeat } = steps[k];
      const optional = repeat === "?" || repeat === "*";
      const looping = repeat === "*" || repeat === "+";
      row[n] = optional ? rest[n] : 0;
      for (let j = n - 1; j >= 0; j--) {
        row[j] = ((optional && rest[j]) || ((rest[j + 1] || (looping && row[j + 1])) && test(chars[j]))) ? 1 : 0;
      }
      [rest, row] = [row, rest];
    }
    return atStart ? rest[0] === 1 : rest.includes(1);
  };
}
