import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
/**
 * An owner-only (0600) JSON file, written atomically (tmp + rename) and
 * re-read only when its mtime changes, so a running server picks up changes
 * made by the CLI. Shared by the key store and the enroll-token store.
 */
export class OwnerJsonFile {
    path;
    empty;
    parse;
    value;
    loadedMtime = -1;
    constructor(path, empty, parse) {
        this.path = path;
        this.empty = empty;
        this.parse = parse;
        this.value = empty();
    }
    /** Current contents; `empty()` when the file does not exist. Throws what JSON.parse or `parse` throws. */
    read() {
        let mtime;
        try {
            mtime = statSync(this.path).mtimeMs;
        }
        catch {
            this.value = this.empty();
            this.loadedMtime = -1;
            return this.value;
        }
        if (mtime === this.loadedMtime)
            return this.value;
        this.value = this.parse(JSON.parse(readFileSync(this.path, "utf8")));
        this.loadedMtime = mtime;
        return this.value;
    }
    write(value, serialize = (v) => v) {
        mkdirSync(dirname(this.path), { recursive: true });
        const tmp = `${this.path}.${process.pid}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(serialize(value), null, 2)}\n`, { mode: 0o600 });
        renameSync(tmp, this.path);
        try {
            chmodSync(this.path, 0o600);
        }
        catch {
            // best effort on filesystems without POSIX modes
        }
        this.value = value;
        this.loadedMtime = statSync(this.path).mtimeMs;
    }
}
