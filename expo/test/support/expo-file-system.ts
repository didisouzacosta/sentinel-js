/** Stands in for `expo-file-system` in Node tests: an in-memory disk with the synchronous API used. */
export const disk = new Map<string, string>();
export const directories = new Set<string>();

function join(parts: Array<string | { uri: string }>): string {
	return parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
}

export class Directory {
	readonly uri: string;
	constructor(...parts: Array<string | { uri: string }>) {
		this.uri = join(parts);
	}
	get exists(): boolean {
		return directories.has(this.uri);
	}
	create(_options?: { intermediates?: boolean; idempotent?: boolean }): void {
		directories.add(this.uri);
	}
}

export class File {
	readonly uri: string;
	constructor(...parts: Array<string | { uri: string }>) {
		this.uri = join(parts);
	}
	get exists(): boolean {
		return disk.has(this.uri);
	}
	textSync(): string {
		const value = disk.get(this.uri);
		if (value === undefined) throw new Error('no such file');
		return value;
	}
	writeSync(content: string): void {
		const parent = this.uri.slice(0, this.uri.lastIndexOf('/'));
		if (!directories.has(parent)) throw new Error(`no directory ${parent}`);
		disk.set(this.uri, content);
	}
}

export const Paths = {
	document: new Directory('file:///docs'),
	cache: new Directory('file:///cache'),
};
