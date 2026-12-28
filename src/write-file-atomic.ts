import { chmod, readlink, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export type AtomicWriteOperations = {
	writeFile: (filePath: string, content: string, encoding: "utf-8") => Promise<void>;
	rename: (fromPath: string, toPath: string) => Promise<void>;
	unlink: (filePath: string) => Promise<void>;
	/** Optional overrides for target resolution and mode preservation; they default to node:fs/promises. */
	stat?: (filePath: string) => Promise<{ readonly mode: number }>;
	chmod?: (filePath: string, mode: number) => Promise<void>;
	realpath?: (filePath: string) => Promise<string>;
	readlink?: (filePath: string) => Promise<string>;
};

/** Linux tolerates around 40 symlink hops; past this the chain is treated as a loop and the write is refused. */
const MAX_SYMLINK_HOPS = 32;

const ATOMIC_WRITE_OPERATIONS: AtomicWriteOperations = {
	writeFile,
	rename,
	unlink,
};

export function hasErrorCode(error: unknown, code: string): boolean {
	return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

/**
 * Picks the path the rename must land on: the real file behind `absPath` (renaming over the link itself
 * would replace it with a regular file and break stow-style managed dotfiles), the end of a dangling
 * symlink chain, or `absPath` itself when it is simply a not-yet-existing file.
 */
async function resolveWriteTarget(absPath: string, operations: AtomicWriteOperations): Promise<string> {
	const realpathOperation = operations.realpath ?? realpath;
	const readlinkOperation = operations.readlink ?? readlink;
	try {
		return await realpathOperation(absPath);
	} catch (error) {
		if (!hasErrorCode(error, "ENOENT")) throw error;
	}
	let linkPath = absPath;
	for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
		let rawTarget: string;
		try {
			rawTarget = await readlinkOperation(linkPath);
		} catch (error) {
			// EINVAL: not a symlink at all; ENOENT: it does not exist. The path so far is the destination.
			if (hasErrorCode(error, "EINVAL") || hasErrorCode(error, "ENOENT")) return linkPath;
			throw error;
		}
		const destination = path.resolve(await realpathOperation(path.dirname(linkPath)), rawTarget);
		try {
			return await realpathOperation(destination);
		} catch (error) {
			if (!hasErrorCode(error, "ENOENT")) throw error;
		}
		linkPath = destination;
	}
	// Returning `linkPath` here would let `rename` replace a still-symlink path with a regular file.
	throw new Error(`writeFileAtomic: giving up after ${MAX_SYMLINK_HOPS} symlink hops while resolving ${absPath}`);
}

export async function writeFileAtomic(
	absPath: string,
	content: string,
	operations: AtomicWriteOperations = ATOMIC_WRITE_OPERATIONS,
): Promise<void> {
	const targetPath = await resolveWriteTarget(absPath, operations);
	const tempPath = path.join(
		path.dirname(targetPath),
		`${path.basename(targetPath)}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`,
	);
	try {
		await operations.writeFile(tempPath, content, "utf-8");
		let mode: number | undefined;
		try {
			mode = (await (operations.stat ?? stat)(targetPath)).mode;
		} catch (error) {
			// A target that does not exist yet has no mode to preserve.
			if (!hasErrorCode(error, "ENOENT")) throw error;
		}
		if (mode !== undefined) await (operations.chmod ?? chmod)(tempPath, mode);
		try {
			await operations.rename(tempPath, targetPath);
		} catch (error) {
			// Kept from the original implementation: some platforms refuse rename-over-existing, so retry
			// once without the target (now resolved to the real target behind a symlink).
			if (!hasErrorCode(error, "EEXIST")) throw error;
			await operations.unlink(targetPath);
			await operations.rename(tempPath, targetPath);
		}
	} catch (error) {
		await operations.unlink(tempPath).catch(() => undefined);
		throw error;
	}
}
