import {
	lstat,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	stat,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type AtomicWriteOperations, writeFileAtomic } from "../src/write-file-atomic.js";

const tempDirectories: string[] = [];

async function tempWorkspace(): Promise<string> {
	const directory = await mkdtemp(path.join(tmpdir(), "pi-apply-patch-write-atomic-"));
	tempDirectories.push(directory);
	return directory;
}

afterEach(async () => {
	await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("writeFileAtomic", () => {
	it("#given an existing file #when it is overwritten #then the content is replaced and no temp files remain", async () => {
		// given
		const directory = await tempWorkspace();
		const file = path.join(directory, "notes.txt");
		await writeFile(file, "stale");

		// when
		await writeFileAtomic(file, "fresh");

		// then
		expect(await readFile(file, "utf8")).toBe("fresh");
		expect(await readdir(directory)).toEqual(["notes.txt"]);
	});

	it("#given an executable file #when it is overwritten #then its mode is preserved", async () => {
		// given
		const directory = await tempWorkspace();
		const file = path.join(directory, "run.sh");
		await writeFile(file, "#!/bin/sh\n", { mode: 0o755 });

		// when
		await writeFileAtomic(file, "#!/bin/sh\necho hi\n");

		// then
		expect((await stat(file)).mode & 0o777).toBe(0o755);
	});

	it("#given a symlinked file #when the link is written #then the link survives and the target is updated in place", async () => {
		// given
		const directory = await tempWorkspace();
		const target = path.join(directory, "dotfile");
		const link = path.join(directory, "managed");
		await writeFile(target, "original");
		await symlink("dotfile", link);
		const targetModeBefore = (await stat(target)).mode & 0o777;

		// when
		await writeFileAtomic(link, "updated");

		// then
		expect((await lstat(link)).isSymbolicLink()).toBe(true);
		expect(await readlink(link)).toBe("dotfile");
		expect(await readFile(target, "utf8")).toBe("updated");
		expect((await stat(target)).mode & 0o777).toBe(targetModeBefore);
	});

	it("#given a dangling symlink #when it is written #then the content lands at the link destination", async () => {
		// given
		const directory = await tempWorkspace();
		const link = path.join(directory, "managed");
		await symlink("real-config", link);

		// when
		await writeFileAtomic(link, "contents");

		// then
		expect((await lstat(link)).isSymbolicLink()).toBe(true);
		expect(await readlink(link)).toBe("real-config");
		expect(await readFile(path.join(directory, "real-config"), "utf8")).toBe("contents");
	});

	it("#given a chain of dangling symlinks #when the head is written #then the content lands at the end of the chain", async () => {
		// given
		const directory = await tempWorkspace();
		const head = path.join(directory, "head-link");
		const middle = path.join(directory, "middle-link");
		await symlink("middle-link", head);
		await symlink("final-config", middle);

		// when
		await writeFileAtomic(head, "chained");

		// then
		expect((await lstat(head)).isSymbolicLink()).toBe(true);
		expect((await lstat(middle)).isSymbolicLink()).toBe(true);
		expect(await readFile(path.join(directory, "final-config"), "utf8")).toBe("chained");
		expect(await readdir(directory)).toEqual(["final-config", "head-link", "middle-link"]);
	});

	it("#given a path that does not exist #when it is written #then the file is created", async () => {
		// given
		const directory = await tempWorkspace();
		const file = path.join(directory, "fresh.txt");

		// when
		await writeFileAtomic(file, "new");

		// then
		expect(await readFile(file, "utf8")).toBe("new");
	});

	it("#given a rename that fails #when the write is attempted #then the temp file is removed and the error is rethrown", async () => {
		// given
		const directory = await tempWorkspace();
		const file = path.join(directory, "keep.txt");
		await writeFile(file, "original");
		const operations: AtomicWriteOperations = {
			writeFile,
			rename: async () => {
				throw new Error("rename refused");
			},
			unlink,
		};

		// when
		await expect(writeFileAtomic(file, "replacement", operations)).rejects.toThrow("rename refused");

		// then
		expect(await readFile(file, "utf8")).toBe("original");
		expect(await readdir(directory)).toEqual(["keep.txt"]);
	});

	it("#given a symlink chain longer than the hop limit #when the write is attempted #then the write is refused and nothing is created", async () => {
		// given
		const directory = await tempWorkspace();
		const file = path.join(directory, "loop.txt");
		const missing = (candidate: string): NodeJS.ErrnoException =>
			Object.assign(new Error(`ENOENT: ${candidate}`), { code: "ENOENT" });
		let readlinkCalls = 0;
		const operations: AtomicWriteOperations = {
			writeFile,
			rename,
			unlink,
			realpath: async (candidate) => {
				if (candidate.endsWith("loop.txt") || candidate.endsWith("next.txt")) throw missing(candidate);
				return realpath(candidate);
			},
			readlink: async () => {
				readlinkCalls += 1;
				return "next.txt";
			},
		};

		// when
		await expect(writeFileAtomic(file, "content", operations)).rejects.toThrow("symlink hops");

		// then
		expect(readlinkCalls).toBe(32);
		expect(await readdir(directory)).toEqual([]);
	});
});
