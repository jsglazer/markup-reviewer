/**
 * Pure helpers for mapping a note to its file in the GitHub repo and naming
 * the local copy of the original.
 */

/**
 * True when every `/`-separated segment of a repo path is a real name: no
 * empty, `.` or `..` segment. URL parsing resolves dot-segments, so a `..` in
 * the path would otherwise send the request to a different api.github.com
 * endpoint (another repo, or `/user/...`) with the user's token.
 */
export function isSafeRepoPath(path: string): boolean {
	return path !== '' && path.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * The repo path for a note: the frontmatter `git:` value is a folder (e.g.
 * `Classes/2026-B/RD - POGO 801/Assign/Final/`) that the note's file name is
 * appended to, or a full path when it already ends in `.md`. Doubled slashes
 * are collapsed. Null when blank, or when a segment is `.` or `..` (see
 * {@link isSafeRepoPath}).
 */
export function repoFilePath(gitField: string, fileName: string): string | null {
	let p = gitField
		.trim()
		.replace(/^["']|["']$/g, '')
		.replace(/\\/g, '/');
	p = p.replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '');
	if (!p && !fileName) return null;
	const full = /\.md$/i.test(p) ? p : p ? `${p}/${fileName}` : fileName;
	return isSafeRepoPath(full) ? full : null;
}

/** `owner/name`, tolerating a full github.com URL. Null when malformed. */
export function parseRepo(s: string): { owner: string; name: string } | null {
	const m = /^(?:https?:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(s.trim());
	return m ? { owner: m[1], name: m[2] } : null;
}

/** GitHub Contents API URL for a repo path (each segment percent-encoded). */
export function contentsUrl(repo: string, path: string, ref?: string): string {
	const r = parseRepo(repo);
	if (!r) throw new Error(`"${repo}" is not a GitHub repository (expected owner/name).`);
	if (!isSafeRepoPath(path))
		throw new Error(`"${path}" is not a valid repo path (empty, "." or ".." segment).`);
	const enc = path.split('/').map(encodeURIComponent).join('/');
	const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
	return `https://api.github.com/repos/${r.owner}/${r.name}/contents/${enc}${q}`;
}

function pad(n: number): string {
	return n.toString().padStart(2, '0');
}

/** `YYYYMMDD-HHMMSS` in local time, for the `pushed:` field. */
export function pushedStamp(d: Date): string {
	return (
		`${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
		`${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
	);
}

/** `Folder/Final.md` + `.original.md` → `Folder/Final.original.md`. */
export function sidecarPath(notePath: string, suffix: string): string {
	return notePath.replace(/\.md$/i, '') + suffix;
}

export function isSidecar(path: string, suffix: string): boolean {
	return suffix !== '' && path.toLowerCase().endsWith(suffix.toLowerCase());
}

/** One tag-name segment: only `A-Z a-z 0-9 . _ -`, no leading/trailing `.`/`-`, no `..`, no `.lock` end. */
function tagSegment(s: string, fallback: string): string {
	let t = s
		.replace(/\.md$/i, '')
		.replace(/[^A-Za-z0-9._-]+/g, '-')
		.replace(/\.{2,}/g, '.')
		.replace(/-{2,}/g, '-')
		.replace(/^[.-]+|[.-]+$/g, '');
	if (/\.lock$/i.test(t)) t = t.slice(0, -5).replace(/[.-]+$/, '');
	return t || fallback;
}

/**
 * Git tag name for a submitted version: `submitted/{note}/{submitstamp}`, e.g.
 * `submitted/Final/20261118-162244`. Spaces and characters git refuses in ref
 * names become `-`, so the result always passes `git check-ref-format`.
 */
export function submitTagName(noteName: string, stamp: string): string {
	return `submitted/${tagSegment(noteName, 'note')}/${tagSegment(stamp, 'version')}`;
}
