/**
 * Vendored, dependency-free diffing that replicates the output shape and — for
 * default options — the exact behaviour of the `diff` (jsdiff) npm package, so
 * that this extension has no runtime dependency on `diff`.
 *
 * Replicated from jsdiff v10.0.1:
 * - `libesm/diff/base.js`: Myers O(ND) shortest edit script over token arrays,
 *   with the maximal common prefix cut and the unique-to-one-side token
 *   discard plan (the common suffix is deliberately *not* cut, matching
 *   jsdiff, because that would change which minimal alignment is picked).
 * - `libesm/diff/line.js`: line tokenizer `value.match(/.*?\n|.+$/gs)`.
 * - `libesm/diff/word.js`: word tokenizer with whitespace stitching,
 *   `normalizeToken = token.trim()`, the whitespace-stripping `join`, and the
 *   `dedupeWhitespaceInDiff` post-processing.
 * - `libesm/util/string.js`: prefix/suffix/whitespace helpers.
 *
 * Intentionally skipped (does not affect output with default options): the
 * callback/timeout/maxEditLength/oneChangePerToken/intlSegmenter option
 * plumbing, custom comparators, `removeEmpty` (both tokenizers here can never
 * produce empty tokens), the NaN token special case (tokens are always
 * strings), and `useLongestToken` (false for both line and word diffs).
 */

export type ChangeObject = {
	value: string;
	added?: boolean;
	removed?: boolean;
};

type PathComponent = {
	count: number;
	added: boolean;
	removed: boolean;
	previousComponent: PathComponent | undefined;
};

type Path = {
	oldPos: number;
	lastComponent: PathComponent | undefined;
};

type SkeletonComponent = {
	count: number;
	added: boolean;
	removed: boolean;
};

type DiscardPlan = {
	prefixLen: number;
	oldSkNorm: string[];
	newSkNorm: string[];
	oldSkToOrig: number[];
	newSkToOrig: number[];
	discardedOld: number;
	discardedNew: number;
};

type Normalizer = (token: string) => string;
type Joiner = (tokens: string[]) => string;

function toChange(value: string, added: boolean, removed: boolean): ChangeObject {
	const change: ChangeObject = { value };
	if (added) change.added = true;
	if (removed) change.removed = true;
	return change;
}

function addToPath(path: Path, added: boolean, removed: boolean, oldPosInc: number): Path {
	const last = path.lastComponent;
	if (last && last.added === added && last.removed === removed) {
		return {
			oldPos: path.oldPos + oldPosInc,
			lastComponent: { count: last.count + 1, added, removed, previousComponent: last.previousComponent },
		};
	}
	return { oldPos: path.oldPos + oldPosInc, lastComponent: { count: 1, added, removed, previousComponent: last } };
}

function extractCommon(basePath: Path, newTokens: string[], oldTokens: string[], k: number): number {
	const newLen = newTokens.length;
	const oldLen = oldTokens.length;
	let oldPos = basePath.oldPos;
	let newPos = oldPos - k;
	let commonCount = 0;
	while (newPos + 1 < newLen && oldPos + 1 < oldLen && oldTokens[oldPos + 1] === newTokens[newPos + 1]) {
		newPos++;
		oldPos++;
		commonCount++;
	}
	if (commonCount > 0) {
		basePath.lastComponent = {
			count: commonCount,
			added: false,
			removed: false,
			previousComponent: basePath.lastComponent,
		};
	}
	basePath.oldPos = oldPos;
	return newPos;
}

function canRemovePath(path: Path | undefined, oldLen: number): path is Path {
	return path !== undefined && path.oldPos + 1 < oldLen;
}

function canAddPath(path: Path | undefined, newLen: number, k: number): path is Path {
	return path !== undefined && path.oldPos - k < newLen;
}

/**
 * Cuts the maximal common prefix, then drops every rump token whose normalized
 * value does not occur in the other side's rump: such tokens are guaranteed
 * insertions or deletions, so dropping them shrinks N and D of the O(ND) main
 * loop without removing any possible match.
 */
function buildDiscardPlan(oldNorm: string[], newNorm: string[]): DiscardPlan {
	const minLen = Math.min(oldNorm.length, newNorm.length);
	let prefixLen = 0;
	while (prefixLen < minLen && oldNorm[prefixLen] === newNorm[prefixLen]) {
		prefixLen++;
	}
	const oldValues = new Set<string>();
	for (const token of oldNorm.slice(prefixLen)) {
		oldValues.add(token);
	}
	const newValues = new Set<string>();
	for (const token of newNorm.slice(prefixLen)) {
		newValues.add(token);
	}
	const buildSkeleton = (norm: string[], otherValues: Set<string>): { skNorm: string[]; skToOrig: number[] } => {
		const skNorm: string[] = [];
		const skToOrig: number[] = [];
		for (let i = prefixLen; i < norm.length; i++) {
			const token = norm[i];
			if (token !== undefined && otherValues.has(token)) {
				skNorm.push(token);
				skToOrig.push(i);
			}
		}
		return { skNorm, skToOrig };
	};
	const oldSkeleton = buildSkeleton(oldNorm, newValues);
	const newSkeleton = buildSkeleton(newNorm, oldValues);
	return {
		prefixLen,
		oldSkNorm: oldSkeleton.skNorm,
		newSkNorm: newSkeleton.skNorm,
		oldSkToOrig: oldSkeleton.skToOrig,
		newSkToOrig: newSkeleton.skToOrig,
		discardedOld: oldNorm.length - prefixLen - oldSkeleton.skNorm.length,
		discardedNew: newNorm.length - prefixLen - newSkeleton.skNorm.length,
	};
}

/**
 * Reinstates both the common prefix and the dropped unique-to-one-side tokens
 * into the main loop's output. Removals are emitted before additions within
 * each gap between matches, as in the unoptimised jsdiff diff.
 */
function expandDiscarded(components: PathComponent[], plan: DiscardPlan): SkeletonComponent[] {
	const endOld = plan.prefixLen + plan.discardedOld + plan.oldSkNorm.length;
	const endNew = plan.prefixLen + plan.discardedNew + plan.newSkNorm.length;
	const out: SkeletonComponent[] = [];
	const emit = (count: number, added: boolean, removed: boolean): void => {
		if (count !== 0) out.push({ count, added, removed });
	};
	emit(plan.prefixLen, false, false);
	let skOld = 0;
	let skNew = 0;
	let oldGapStart = plan.prefixLen;
	let newGapStart = plan.prefixLen;
	for (const component of components) {
		if (component.added) {
			skNew += component.count;
		} else if (component.removed) {
			skOld += component.count;
		} else {
			let equalCount = 0;
			for (let i = 0; i < component.count; i++) {
				// Equal components consume skeleton matches, so these reads are in bounds.
				const oldGapEnd = plan.oldSkToOrig[skOld] ?? 0;
				const newGapEnd = plan.newSkToOrig[skNew] ?? 0;
				skOld++;
				skNew++;
				if (oldGapEnd !== oldGapStart || newGapEnd !== newGapStart) {
					emit(equalCount, false, false);
					equalCount = 0;
					emit(oldGapEnd - oldGapStart, false, true);
					emit(newGapEnd - newGapStart, true, false);
				}
				equalCount++;
				oldGapStart = oldGapEnd + 1;
				newGapStart = newGapEnd + 1;
			}
			emit(equalCount, false, false);
		}
	}
	emit(endOld - oldGapStart, false, true);
	emit(endNew - newGapStart, true, false);
	return out;
}

function buildValues(
	components: SkeletonComponent[],
	newTokens: string[],
	oldTokens: string[],
	join: Joiner,
): ChangeObject[] {
	const out: ChangeObject[] = [];
	let newPos = 0;
	let oldPos = 0;
	for (const component of components) {
		if (component.removed) {
			out.push(toChange(join(oldTokens.slice(oldPos, oldPos + component.count)), false, true));
			oldPos += component.count;
		} else {
			out.push(toChange(join(newTokens.slice(newPos, newPos + component.count)), component.added, false));
			newPos += component.count;
			if (!component.added) oldPos += component.count;
		}
	}
	return out;
}

/**
 * Myers O(ND) shortest edit script over already-tokenized arrays. Tokens are
 * compared in normalized form; the emitted change values are built from the
 * original tokens.
 */
function diffTokens(oldTokens: string[], newTokens: string[], normalize: Normalizer, join: Joiner): ChangeObject[] {
	const oldNormAll = oldTokens.map(normalize);
	const newNormAll = newTokens.map(normalize);
	const plan = buildDiscardPlan(oldNormAll, newNormAll);
	const oldNorm = plan.oldSkNorm;
	const newNorm = plan.newSkNorm;
	const oldLen = oldNorm.length;
	const newLen = newNorm.length;
	const maxEditLength = oldNormAll.length + newNormAll.length - plan.discardedOld - plan.discardedNew;

	const finish = (lastComponent: PathComponent | undefined): ChangeObject[] => {
		const components: PathComponent[] = [];
		for (let component = lastComponent; component; component = component.previousComponent) {
			components.push(component);
		}
		components.reverse();
		return buildValues(expandDiscarded(components, plan), newTokens, oldTokens, join);
	};

	const initialPath: Path = { oldPos: -1, lastComponent: undefined };
	let newPos = extractCommon(initialPath, newNorm, oldNorm, 0);
	if (initialPath.oldPos + 1 >= oldLen && newPos + 1 >= newLen) {
		return finish(initialPath.lastComponent);
	}

	// bestPath[offset + k] holds the furthest-reaching path on diagonal k = oldPos - newPos.
	const offset = newLen + 1;
	const bestPath: (Path | undefined)[] = new Array(oldLen + newLen + 3);
	bestPath[offset] = initialPath;
	let minDiagonalToConsider = -Infinity;
	let maxDiagonalToConsider = Infinity;
	if (initialPath.oldPos + 1 >= oldLen) {
		maxDiagonalToConsider = -1;
	}
	if (newPos + 1 >= newLen) {
		minDiagonalToConsider = 1;
	}

	let editLength = 1;
	while (editLength <= maxEditLength) {
		for (
			let k = Math.max(minDiagonalToConsider, -editLength);
			k <= Math.min(maxDiagonalToConsider, editLength);
			k += 2
		) {
			const removePath = bestPath[offset + k - 1];
			const addPath = bestPath[offset + k + 1];
			if (removePath !== undefined) {
				// No one else is going to attempt to use this value, clear it.
				bestPath[offset + k - 1] = undefined;
			}
			let basePath: Path;
			if (!canRemovePath(removePath, oldLen)) {
				if (!canAddPath(addPath, newLen, k)) {
					// If this path is a terminal then prune.
					bestPath[offset + k] = undefined;
					continue;
				}
				basePath = addToPath(addPath, true, false, 0);
			} else if (canAddPath(addPath, newLen, k) && removePath.oldPos < addPath.oldPos) {
				basePath = addToPath(addPath, true, false, 0);
			} else {
				basePath = addToPath(removePath, false, true, 1);
			}
			newPos = extractCommon(basePath, newNorm, oldNorm, k);
			if (basePath.oldPos + 1 >= oldLen && newPos + 1 >= newLen) {
				return finish(basePath.lastComponent);
			}
			bestPath[offset + k] = basePath;
			if (basePath.oldPos + 1 >= oldLen) {
				maxDiagonalToConsider = Math.min(maxDiagonalToConsider, k - 1);
			}
			if (newPos + 1 >= newLen) {
				minDiagonalToConsider = Math.max(minDiagonalToConsider, k + 1);
			}
		}
		editLength++;
	}
	// Unreachable: the skeleton always admits an edit script of at most
	// maxEditLength edits, so the search above always terminates via `finish`.
	throw new Error("vendored diff: Myers search did not converge");
}

// --- Line diff (replicates jsdiff libesm/diff/line.js with default options) ---

function tokenizeLines(value: string): string[] {
	// Each token keeps its trailing "\n"; the last line may have none.
	return value.match(/.*?\n|.+$/gs) ?? [];
}

function joinConcat(tokens: string[]): string {
	return tokens.join("");
}

export function diffLines(oldStr: string, newStr: string): ChangeObject[] {
	return diffTokens(tokenizeLines(oldStr), tokenizeLines(newStr), (token) => token, joinConcat);
}

// --- Word diff (replicates jsdiff libesm/diff/word.js with default options) ---

// Based on https://en.wikipedia.org/wiki/Latin_script_in_Unicode — the exact
// extended word character class from jsdiff's word.js.
const extendedWordChars =
	"a-zA-Z0-9_\\u{AD}\\u{C0}-\\u{D6}\\u{D8}-\\u{F6}\\u{F8}-\\u{2C6}\\u{2C8}-\\u{2D7}\\u{2DE}-\\u{2FF}\\u{1E00}-\\u{1EFF}";
const tokenizeIncludingWhitespace = new RegExp(`[${extendedWordChars}]+|\\s+|[^${extendedWordChars}]`, "ug");

function tokenizeWords(value: string): string[] {
	const parts = value.match(tokenizeIncludingWhitespace) ?? [];
	const tokens: string[] = [];
	let prevPart: string | undefined;
	for (const part of parts) {
		if (/\s/.test(part)) {
			if (prevPart === undefined) {
				tokens.push(part);
			} else {
				tokens.push((tokens.pop() ?? "") + part);
			}
		} else if (prevPart !== undefined && /\s/.test(prevPart)) {
			if (tokens.at(-1) === prevPart) {
				tokens.push((tokens.pop() ?? "") + part);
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
 * Tokens carry their surrounding whitespace, so when joining a run of tokens
 * the leading whitespace of every token except the first is dropped.
 */
function joinWords(tokens: string[]): string {
	return tokens.map((token, i) => (i === 0 ? token : token.replace(/^\s+/, ""))).join("");
}

function longestCommonPrefix(str1: string, str2: string): string {
	let i = 0;
	for (; i < str1.length && i < str2.length; i++) {
		if (str1[i] !== str2[i]) {
			return str1.slice(0, i);
		}
	}
	return str1.slice(0, i);
}

function longestCommonSuffix(str1: string, str2: string): string {
	// Unlike longestCommonPrefix, we need a special case to handle all scenarios
	// where we return the empty string since str1.slice(-0) returns the entire string.
	if (str1 === "" || str2 === "" || str1.at(-1) !== str2.at(-1)) {
		return "";
	}
	let i = 0;
	for (; i < str1.length && i < str2.length; i++) {
		if (str1.at(-(i + 1)) !== str2.at(-(i + 1))) {
			return str1.slice(-i);
		}
	}
	return str1.slice(-i);
}

function replacePrefix(string: string, oldPrefix: string, newPrefix: string): string {
	if (string.slice(0, oldPrefix.length) !== oldPrefix) {
		throw new Error(
			`string ${JSON.stringify(string)} doesn't start with prefix ${JSON.stringify(oldPrefix)}; this is a bug`,
		);
	}
	return newPrefix + string.slice(oldPrefix.length);
}

function replaceSuffix(string: string, oldSuffix: string, newSuffix: string): string {
	if (oldSuffix === "") {
		return string + newSuffix;
	}
	if (string.slice(-oldSuffix.length) !== oldSuffix) {
		throw new Error(
			`string ${JSON.stringify(string)} doesn't end with suffix ${JSON.stringify(oldSuffix)}; this is a bug`,
		);
	}
	return string.slice(0, -oldSuffix.length) + newSuffix;
}

function removePrefix(string: string, oldPrefix: string): string {
	return replacePrefix(string, oldPrefix, "");
}

function removeSuffix(string: string, oldSuffix: string): string {
	return replaceSuffix(string, oldSuffix, "");
}

function leadingWs(string: string): string {
	return string.match(/^\s*/)?.[0] ?? "";
}

function trailingWs(string: string): string {
	// Explicit loop rather than /\s*$/ to avoid quadratic regex behaviour on
	// long non-trailing whitespace runs (same reason as in jsdiff).
	let i = string.length - 1;
	for (; i >= 0; i--) {
		const ch = string[i];
		if (ch === undefined || !/\s/.test(ch)) {
			break;
		}
	}
	return string.substring(i + 1);
}

function leadingAndTrailingWs(string: string): [string, string] {
	return [leadingWs(string), trailingWs(string)];
}

function maximumOverlap(string1: string, string2: string): string {
	return string2.slice(0, overlapCount(string1, string2));
}

// Nicked from https://stackoverflow.com/a/60422853/1709587 (as in jsdiff).
function overlapCount(a: string, b: string): number {
	let startA = 0;
	if (a.length > b.length) {
		startA = a.length - b.length;
	}
	let endB = b.length;
	if (a.length < b.length) {
		endB = a.length;
	}
	// Create a back-reference for each index that should be followed in case of
	// a mismatch. We only need B to make these references.
	const map: number[] = [0];
	let k = 0;
	for (let j = 1; j < endB; j++) {
		if (b[j] === b[k]) {
			map[j] = map[k] ?? 0;
		} else {
			map[j] = k;
		}
		while (k > 0 && b[j] !== b[k]) {
			k = map[k] ?? 0;
		}
		if (b[j] === b[k]) {
			k++;
		}
	}
	k = 0;
	for (let i = startA; i < a.length; i++) {
		while (k > 0 && a[i] !== b[k]) {
			k = map[k] ?? 0;
		}
		if (a[i] === b[k]) {
			k++;
		}
	}
	return k;
}

function dedupeWhitespaceInChangeObjects(
	startKeep: ChangeObject | null,
	deletion: ChangeObject | null,
	insertion: ChangeObject | null,
	endKeep: ChangeObject | null,
): void {
	if (deletion !== null && insertion !== null) {
		const [oldWsPrefix, oldWsSuffix] = leadingAndTrailingWs(deletion.value);
		const [newWsPrefix, newWsSuffix] = leadingAndTrailingWs(insertion.value);
		if (startKeep !== null) {
			const commonWsPrefix = longestCommonPrefix(oldWsPrefix, newWsPrefix);
			startKeep.value = replaceSuffix(startKeep.value, newWsPrefix, commonWsPrefix);
			deletion.value = removePrefix(deletion.value, commonWsPrefix);
			insertion.value = removePrefix(insertion.value, commonWsPrefix);
		}
		if (endKeep !== null) {
			const commonWsSuffix = longestCommonSuffix(oldWsSuffix, newWsSuffix);
			endKeep.value = replacePrefix(endKeep.value, newWsSuffix, commonWsSuffix);
			deletion.value = removeSuffix(deletion.value, commonWsSuffix);
			insertion.value = removeSuffix(insertion.value, commonWsSuffix);
		}
	} else if (insertion !== null) {
		// The whitespaces all reflect what was in the new text rather than the
		// old, so we have no information about whitespace insertion or deletion.
		// We just dedupe the whitespace by keeping each change object's trailing
		// whitespace and deleting duplicate leading whitespace.
		if (startKeep !== null) {
			const ws = leadingWs(insertion.value);
			insertion.value = insertion.value.substring(ws.length);
		}
		if (endKeep !== null) {
			const ws = leadingWs(endKeep.value);
			endKeep.value = endKeep.value.substring(ws.length);
		}
	} else if (deletion === null) {
		// Not reachable via the call sites below, which always pass exactly one
		// of deletion/insertion; kept so `deletion` is narrowed below.
		return;
	} else if (startKeep !== null && endKeep !== null) {
		const newWsFull = leadingWs(endKeep.value);
		const [delWsStart, delWsEnd] = leadingAndTrailingWs(deletion.value);
		// Any whitespace that comes straight after startKeep in both the old and
		// new texts, assign to startKeep and remove from the deletion.
		const newWsStart = longestCommonPrefix(newWsFull, delWsStart);
		deletion.value = removePrefix(deletion.value, newWsStart);
		// Any whitespace that comes straight before endKeep in both the old and
		// new texts, and hasn't already been assigned to startKeep, assign it to
		// endKeep and remove it from the deletion.
		const newWsEnd = longestCommonSuffix(removePrefix(newWsFull, newWsStart), delWsEnd);
		deletion.value = removeSuffix(deletion.value, newWsEnd);
		endKeep.value = replacePrefix(endKeep.value, newWsFull, newWsEnd);
		// If there's any whitespace from the new text that HASN'T already been
		// assigned, assign it to the start.
		startKeep.value = replaceSuffix(
			startKeep.value,
			newWsFull,
			newWsFull.slice(0, newWsFull.length - newWsEnd.length),
		);
	} else if (endKeep !== null) {
		// We are at the start of the text. Preserve all the whitespace on
		// endKeep, and just remove whitespace from the end of deletion to the
		// extent that it overlaps with the start of endKeep.
		const endKeepWsPrefix = leadingWs(endKeep.value);
		const deletionWsSuffix = trailingWs(deletion.value);
		const overlap = maximumOverlap(deletionWsSuffix, endKeepWsPrefix);
		deletion.value = removeSuffix(deletion.value, overlap);
	} else if (startKeep !== null) {
		// We are at the END of the text. Preserve all the whitespace on
		// startKeep, and just remove whitespace from the start of deletion to
		// the extent that it overlaps with the end of startKeep.
		const startKeepWsSuffix = trailingWs(startKeep.value);
		const deletionWsPrefix = leadingWs(deletion.value);
		const overlap = maximumOverlap(startKeepWsSuffix, deletionWsPrefix);
		deletion.value = removePrefix(deletion.value, overlap);
	}
}

function dedupeWhitespaceInDiff(changes: ChangeObject[]): void {
	let lastKeep: ChangeObject | null = null;
	// Change objects representing any insertion or deletion since the last
	// "keep" change object. There can be at most one of each.
	let insertion: ChangeObject | null = null;
	let deletion: ChangeObject | null = null;
	for (const change of changes) {
		if (change.added) {
			insertion = change;
		} else if (change.removed) {
			deletion = change;
		} else {
			if (insertion !== null || deletion !== null) {
				dedupeWhitespaceInChangeObjects(lastKeep, deletion, insertion, change);
			}
			lastKeep = change;
			insertion = null;
			deletion = null;
		}
	}
	if (insertion !== null || deletion !== null) {
		dedupeWhitespaceInChangeObjects(lastKeep, deletion, insertion, null);
	}
}

export function diffWords(oldStr: string, newStr: string): ChangeObject[] {
	const changes = diffTokens(tokenizeWords(oldStr), tokenizeWords(newStr), (token) => token.trim(), joinWords);
	dedupeWhitespaceInDiff(changes);
	return changes;
}
