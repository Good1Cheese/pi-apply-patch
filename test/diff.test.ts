import type { Change } from "diff";
import { diffLines as jsdiffLines, diffWords as jsdiffWords } from "diff";
import { describe, expect, it } from "vitest";
import { type ChangeObject, diffLines, diffWords } from "../src/diff.js";

/**
 * jsdiff's `Change` carries explicit `added: false` / `removed: false` flags
 * plus a `count` field; our contract only sets the flags when true and has no
 * `count`. Normalize jsdiff output to the contract shape so outputs can be
 * compared with strict equality.
 */
function normalize(changes: Change[]): ChangeObject[] {
	return changes.map((change) => {
		const out: ChangeObject = { value: change.value };
		if (change.added) out.added = true;
		if (change.removed) out.removed = true;
		return out;
	});
}

/** Small deterministic PRNG (mulberry32) so randomized cases are reproducible. */
function mulberry32(seed: number): () => number {
	let a = seed;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const LINE_ITEMS = [
	"",
	" ",
	"\t",
	"let x = 1;",
	"\tfoo();",
	"}",
	"  return x;",
	"// comment",
	"lorem ipsum dolor",
	"const re = /ab+c/gi;",
];

function randomLines(rng: () => number): string {
	const lineCount = 1 + Math.floor(rng() * 12);
	const parts: string[] = [];
	for (let i = 0; i < lineCount; i++) {
		parts.push(LINE_ITEMS[Math.floor(rng() * LINE_ITEMS.length)] ?? "");
	}
	return parts.join(rng() < 0.25 ? "\r\n" : "\n");
}

const WORD_ITEMS = ["foo", "bar", "baz", "quux", " ", "  ", "\t", "\n", ",", "(", ")", "123", "_x", "é"];

function randomWords(rng: () => number): string {
	const wordCount = 1 + Math.floor(rng() * 14);
	let out = "";
	for (let i = 0; i < wordCount; i++) {
		out += WORD_ITEMS[Math.floor(rng() * WORD_ITEMS.length)] ?? "";
	}
	return out;
}

/** Applies 1-3 random splice mutations (delete/insert/replace) at random positions. */
function mutate(rng: () => number, source: string, items: string[], joiner: (r: () => number) => string): string {
	const mutationCount = 1 + Math.floor(rng() * 3);
	let out = source;
	for (let i = 0; i < mutationCount; i++) {
		const cutStart = Math.floor(rng() * (out.length + 1));
		const cutLen = Math.floor(rng() * Math.min(24, out.length - cutStart + 1));
		const insertCount = Math.floor(rng() * 4);
		const ins: string[] = [];
		for (let j = 0; j < insertCount; j++) {
			ins.push(items[Math.floor(rng() * items.length)] ?? "");
		}
		out = out.slice(0, cutStart) + ins.join(joiner(rng)) + out.slice(cutStart + cutLen);
	}
	return out;
}

/**
 * Number of line tokens (in the `/. *?\n|.+$/gs` sense) a diff part value was
 * built from: each line keeps its trailing "\n"; the last may lack one.
 */
function lineTokenCount(value: string): number {
	if (value.length === 0) return 0;
	return (value.match(/\n/g) ?? []).length + (value.endsWith("\n") ? 0 : 1);
}

// Independent replica of jsdiff word.js's tokenizer, used to derive expected
// token counts for the edit-size cross-check below.
const extendedWordChars =
	"a-zA-Z0-9_\\u{AD}\\u{C0}-\\u{D6}\\u{D8}-\\u{F6}\\u{F8}-\\u{2C6}\\u{2C8}-\\u{2D7}\\u{2DE}-\\u{2FF}\\u{1E00}-\\u{1EFF}";
const tokenPattern = new RegExp(`[${extendedWordChars}]+|\\s+|[^${extendedWordChars}]`, "ug");

function tokenizeWords(value: string): string[] {
	const parts = value.match(tokenPattern) ?? [];
	const tokens: string[] = [];
	let prevPart: string | undefined;
	for (const part of parts) {
		if (/\s/.test(part)) {
			if (prevPart === undefined) {
				tokens.push(part);
			} else {
				const last = tokens.pop() ?? "";
				tokens.push(last + part);
			}
		} else if (prevPart !== undefined && /\s/.test(prevPart)) {
			if (tokens.at(-1) === prevPart) {
				const last = tokens.pop() ?? "";
				tokens.push(last + part);
			} else {
				tokens.push(prevPart + part);
			}
		} else {
			tokens.push(part);
		}
		prevPart = part;
	}
	return tokens;
}

/**
 * Edit-script size in tokens of OUR output, counted by re-tokenizing each
 * changed part's value. For word diffs this can under-count in contrived cases
 * where one changed part's own value contained significant leading whitespace
 * on a non-first token (the join stripped it), so the authoritative check is
 * the exact part-equality comparison against jsdiff; this quantity is an
 * additional, practically exact signal (it agreed with jsdiff's `count`-based
 * size on every randomized case).
 */
function ourEditSize(changes: ChangeObject[]): number {
	return changes
		.filter((change) => change.added === true || change.removed === true)
		.reduce((sum, change) => sum + tokenizeWords(change.value).length, 0);
}

function jsdiffEditSize(changes: Change[]): number {
	return changes.filter((change) => change.added || change.removed).reduce((sum, change) => sum + change.count, 0);
}

function jsdiffPartSum(changes: Change[], side: "nonAdded" | "nonRemoved"): number {
	return changes
		.filter((change) => (side === "nonAdded" ? !change.added : !change.removed))
		.reduce((sum, change) => sum + change.count, 0);
}

/** Asserts every contract-level property we can hold for a LINE diff. */
function expectLinesMatch(oldStr: string, newStr: string): void {
	const ours = diffLines(oldStr, newStr);
	const theirs = normalize(jsdiffLines(oldStr, newStr));
	expect(ours).toEqual(theirs);
	// Reconstruction both ways.
	expect(
		ours
			.filter((change) => !change.added)
			.map((change) => change.value)
			.join(""),
	).toBe(oldStr);
	expect(
		ours
			.filter((change) => !change.removed)
			.map((change) => change.value)
			.join(""),
	).toBe(newStr);
	// Equal edit-script size, counted independently per side.
	const ourSize = ours
		.filter((change) => change.added === true || change.removed === true)
		.reduce((sum, change) => sum + lineTokenCount(change.value), 0);
	const theirSize = jsdiffEditSize(jsdiffLines(oldStr, newStr));
	expect(ourSize).toBe(theirSize);
}

/** Asserts every contract-level property we can hold for a WORD diff. */
function expectWordsMatch(oldStr: string, newStr: string): void {
	const ours = diffWords(oldStr, newStr);
	const theirs = normalize(jsdiffWords(oldStr, newStr));
	expect(ours).toEqual(theirs);
	const jsChanges = jsdiffWords(oldStr, newStr);
	// The raw reconstruction properties (concat of non-added === oldStr, etc.)
	// do NOT hold verbatim for word diffs: jsdiff's join strips the leading
	// whitespace of every non-first token in a part, so a part's value can
	// intentionally drop duplicate whitespace (e.g. tokens ["foo", "  bar"]
	// from "foo  bar" join to "foobar"). jsdiff itself has this property, so
	// exact part-equality above is the reconstruction check for words.
	// Instead, cross-check token accounting: jsdiff's per-part `count` values
	// must partition our tokenizer's token counts of the full inputs, which
	// validates our tokenizer replica against jsdiff's own tokenizer.
	expect(jsdiffPartSum(jsChanges, "nonAdded")).toBe(tokenizeWords(oldStr).length);
	expect(jsdiffPartSum(jsChanges, "nonRemoved")).toBe(tokenizeWords(newStr).length);
	// And the edit-script sizes must agree.
	expect(ourEditSize(ours)).toBe(jsdiffEditSize(jsChanges));
}

describe("diffLines", () => {
	it("#given a pure insertion in the middle #when diffed #then matches jsdiff exactly", () => {
		expectLinesMatch("one\ntwo\nthree\n", "one\ntwo\ninserted\nthree\n");
	});

	it("#given a pure deletion in the middle #when diffed #then matches jsdiff exactly", () => {
		expectLinesMatch("one\ntwo\nthree\nfour\n", "one\ntwo\nfour\n");
	});

	it("#given one replaced line in the middle #when diffed #then matches jsdiff exactly", () => {
		expectLinesMatch("alpha\nbeta\ngamma\ndelta\n", "alpha\nbeta\nBETA\ndelta\n");
	});

	it("#given inputs with a trailing newline #when diffed #then matches jsdiff exactly", () => {
		expectLinesMatch("a\nb\n", "a\nb\nc\n");
	});

	it("#given inputs without a trailing newline #when diffed #then matches jsdiff exactly", () => {
		expectLinesMatch("a\nb", "a\nb\nc");
	});

	it("#given an empty old string #when diffed #then everything is added like jsdiff", () => {
		expectLinesMatch("", "a\nb\n");
	});

	it("#given an empty new string #when diffed #then everything is removed like jsdiff", () => {
		expectLinesMatch("a\nb\n", "");
	});

	it("#given identical inputs #when diffed #then returns what jsdiff returns", () => {
		expectLinesMatch("same\nlines\n", "same\nlines\n");
	});

	it("#given identical empty inputs #when diffed #then returns what jsdiff returns", () => {
		expectLinesMatch("", "");
	});

	it("#given a realistic snippet with indentation and a CRLF line #when a line is edited #then matches jsdiff exactly", () => {
		const before = [
			"import { readFileSync } from 'node:fs';",
			"",
			"export function load(path: string): string {",
			"  const raw = readFileSync(path, 'utf8');",
			"  return raw.trim();",
			"}",
			"",
			"export function main(): void {",
			"  const data = load('./input.txt');",
			"  console.log(data.length);\r\n",
			"}",
			"",
		].join("\n");
		const after = before.replace("  return raw.trim();", "  return raw.replace(/\\r\\n/g, '\\n');");
		expectLinesMatch(before, after);
	});

	it("#given a realistic snippet without a trailing newline #when several lines change #then matches jsdiff exactly", () => {
		const before = ["function f() {", "\tif (a) {", "\t\treturn 1;", "\t}", "\treturn 2;", "}"].join("\n");
		const after = ["function f() {", "\tif (a) {", "\t\treturn 3;", "\t}", "\treturn 2;", "} // done"].join("\n");
		expectLinesMatch(before, after);
	});
});

describe("diffWords", () => {
	it("#given a classic word replacement #when diffed #then matches jsdiff exactly", () => {
		expectWordsMatch("The quick brown fox jumps over the lazy dog.", "The quick red fox jumps over the sleepy dog.");
	});

	it("#given a whitespace-only change #when diffed #then matches jsdiff exactly", () => {
		expectWordsMatch("foo  bar  baz", "foo bar baz");
	});

	it("#given leading whitespace inserted at the string start #when diffed #then matches jsdiff exactly", () => {
		expectWordsMatch("foo bar", "  foo bar");
	});

	it("#given trailing whitespace removed at the string end #when diffed #then matches jsdiff exactly", () => {
		expectWordsMatch("foo bar ", "foo bar");
	});

	it("#given a punctuation-only change #when diffed #then matches jsdiff exactly", () => {
		expectWordsMatch("call(foo, bar)", "call(foo; bar)");
	});

	it("#given a change involving accented letters #when diffed #then matches jsdiff exactly", () => {
		expectWordsMatch("café au lait", "cafe au lait");
	});

	it("#given an empty old string #when diffed #then everything is added like jsdiff", () => {
		expectWordsMatch("", "hello world");
	});

	it("#given an empty new string #when diffed #then everything is removed like jsdiff", () => {
		expectWordsMatch("hello world", "");
	});

	it("#given identical inputs #when diffed #then returns what jsdiff returns", () => {
		expectWordsMatch("identical words here", "identical words here");
	});

	it("#given a realistic multi-word sentence spanning a newline #when edited #then matches jsdiff exactly", () => {
		expectWordsMatch("first line of text\nsecond line of text", "first line of prose\nsecond line of text!");
	});
});

describe("randomized properties vs jsdiff", () => {
	it("#given 200 seeded random line inputs #when diffed #then matches jsdiff and reconstructs both ways", () => {
		const rng = mulberry32(0x5eed);
		for (let i = 0; i < 200; i++) {
			const oldStr = randomLines(rng);
			const newStr = mutate(rng, oldStr, LINE_ITEMS, (r) => (r() < 0.25 ? "\r\n" : "\n"));
			expectLinesMatch(oldStr, newStr);
		}
	});

	it("#given 200 seeded random word inputs #when diffed #then matches jsdiff and keeps equal edit size", () => {
		const rng = mulberry32(0xbeef);
		for (let i = 0; i < 200; i++) {
			const oldStr = randomWords(rng);
			const newStr = mutate(rng, oldStr, WORD_ITEMS, () => "");
			expectWordsMatch(oldStr, newStr);
		}
	});

	// Note: across the randomized suites above, no input produced a diff whose
	// parts differed from jsdiff's (part arrays are compared strictly), and no
	// class of inputs needed a "different but equally minimal placement"
	// relaxation — the vendored algorithm picks the same alignment as jsdiff
	// because it replicates the same prefix-only discard plan and the same
	// add-vs-remove tie-breaking.
});

describe("performance sanity", () => {
	it("#given two 20k-line inputs #when diffed #then completes in under 2000 ms and matches jsdiff", () => {
		const lines: string[] = [];
		for (let i = 0; i < 20000; i++) {
			lines.push(`line ${i} content with some padding text to make lines realistic`);
		}
		const oldStr = `${lines.join("\n")}\n`;
		const newLines = lines.slice();
		newLines[100] = "line 100 content CHANGED";
		newLines[5000] = "";
		newLines[12000] = "line 12000 content CHANGED TOO";
		newLines.splice(15000, 2, "inserted line A", "inserted line B");
		newLines.splice(300, 1);
		const newStr = `${newLines.join("\n")}\n`;

		const start = performance.now();
		const result = diffLines(oldStr, newStr);
		const elapsed = performance.now() - start;

		expect(elapsed).toBeLessThan(2000);
		// Reconstruction sanity on the big input.
		expect(
			result
				.filter((change) => !change.added)
				.map((change) => change.value)
				.join(""),
		).toBe(oldStr);
		expect(
			result
				.filter((change) => !change.removed)
				.map((change) => change.value)
				.join(""),
		).toBe(newStr);
		// And the large-input result matches jsdiff exactly as well.
		expect(result).toEqual(normalize(jsdiffLines(oldStr, newStr)));
	});
});
