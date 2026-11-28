import { env } from "cloudflare:workers";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { App, Octokit } from "octokit";
import { z } from "zod";
import { GitHubHandler } from "./github-handler";

// Context from the auth process, encrypted and stored in the auth token.
type Props = {
	login: string;
	name: string;
	email: string;
	accessToken: string;
};

// ---------------------------------------------------------------------------
// Reactor Tycoon Development MCP  v0.3.0  -  read tools + controlled write tools
//
// The ONE repository this server may read. It is never taken from tool input.
// ---------------------------------------------------------------------------
const OWNER = "ReactToFutility";
const REPO = "reactor-tycoon";

const MAX_FILE_BYTES = 100_000; // refuse to return files bigger than ~100 KB
const MAX_SCENE_BYTES = 200_000; // scenes can be a bit larger
const MAX_PATCH_BYTES = 20_000; // cap on one file's diff
const MAX_LIST_ENTRIES = 200; // cap directory listings and searches
const MAX_SCENE_NODES = 300; // cap scene tree output
const MAX_CHANGED_FILES = 100; // cap changed-file list

// File or folder names that are never listed or read.
const BLOCKED_NAME =
	/(secret|password|passwd|token|credential|\.env|\.pem|\.key|\.keystore|\.jks|id_rsa)/i;

// Errors we are happy to show to the user as-is.
class UserError extends Error {}

function cleanPath(input: string): string {
	if (input.length > 300) throw new UserError("Path is too long.");
	if (/[\u0000-\u001f\\%]/.test(input)) {
		throw new UserError("Path contains invalid characters.");
	}
	if (input.startsWith("/")) {
		throw new UserError("Use a path relative to the repository root.");
	}
	const parts = input.split("/").filter((p) => p.length > 0);
	for (const part of parts) {
		if (part === "." || part === "..") {
			throw new UserError("Path may not contain '.' or '..' segments.");
		}
		if (part.startsWith(".")) {
			throw new UserError("Hidden files and folders are not available.");
		}
		if (BLOCKED_NAME.test(part)) {
			throw new UserError("That file name is not available.");
		}
	}
	return parts.join("/");
}

// Reads are allowed from main and from dev/ branches only.
function cleanRef(ref: string): string {
	const ok =
		ref === "main" ||
		(ref.length <= 100 &&
			/^dev\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(ref) &&
			!ref.includes(".."));
	if (!ok) throw new UserError('Branch must be "main" or start with "dev/".');
	return ref;
}

function ok(text: string) {
	return { content: [{ type: "text" as const, text }] };
}

function failure(err: unknown) {
	let message = "Something went wrong.";
	if (err instanceof UserError) {
		message = err.message;
	} else {
		const status = (err as { status?: number } | null)?.status;
		if (status === 404) message = "Not found in the repository (check the branch and path).";
		else if (status === 401) message = "GitHub rejected the credentials.";
		else if (status === 403 || status === 429) {
			message = "GitHub refused the request (rate limit or permissions). Try again later.";
		} else if (status === 409) {
			message = "GitHub reported a conflict (the file or branch changed). Read it again and retry.";
		} else if (status === 422) {
			message = "GitHub rejected the request (invalid input, or it already exists / nothing to do).";
		} else if (typeof status === "number") {
			message = `GitHub request failed (status ${status}).`;
		}
	}
	// Never include raw error objects: they could carry request details.
	return { content: [{ type: "text" as const, text: message }], isError: true };
}

function visible(name: string): boolean {
	return !name.startsWith(".") && !BLOCKED_NAME.test(name);
}

function visiblePath(path: string): boolean {
	return path.split("/").every(visible);
}

async function readTextFile(
	octokit: Octokit,
	path: string,
	ref: string,
	maxBytes: number = MAX_FILE_BYTES,
) {
	const res = await octokit.rest.repos.getContent({ owner: OWNER, repo: REPO, path, ref });
	const data = res.data as unknown;
	if (Array.isArray(data)) throw new UserError("That path is a folder, not a file.");
	const file = data as {
		type?: string;
		size?: number;
		sha?: string;
		content?: string;
		encoding?: string;
	};
	if (file.type !== "file") throw new UserError("That path is not a regular file.");
	const size = file.size ?? 0;
	if (size > maxBytes) {
		throw new UserError(`File is too large (${size} bytes; limit ${maxBytes}).`);
	}
	if (file.encoding !== "base64" || typeof file.content !== "string") {
		throw new UserError("File contents are not available.");
	}
	const binary = atob(file.content.replace(/\s/g, ""));
	const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new UserError("That file is not text (binary files are not supported).");
	}
	if (text.includes("\u0000")) {
		throw new UserError("That file is not text (binary files are not supported).");
	}
	return { text, size, sha: file.sha ?? "" };
}

// ---------------------------------------------------------------------------
// Godot scene summary (.tscn is plain text)
// ---------------------------------------------------------------------------
function parseAttrs(line: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	const re =
		/([A-Za-z_][A-Za-z0-9_]*)=(?:"((?:[^"\\]|\\.)*)"|([A-Za-z]+\("[^"]*"\))|([^\s\]]+))/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(line)) !== null) {
		attrs[m[1]] = m[2] ?? m[3] ?? m[4] ?? "";
	}
	return attrs;
}

function summarizeScene(text: string): string {
	type SceneNode = { depth: number; name: string; type: string; script?: string };
	const ext = new Map<string, string>(); // id -> "Type path"
	const nodes: SceneNode[] = [];
	const connections: string[] = [];
	let subResources = 0;
	let current: SceneNode | null = null;

	const pathOf = (id: string) => (ext.get(id) ?? "").split(" ").slice(1).join(" ") || id;

	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (line.startsWith("[")) {
			current = null;
			const kind = line.slice(1).split(/[\s\]]/)[0];
			const a = parseAttrs(line);
			if (kind === "ext_resource") {
				ext.set(a.id ?? "", `${a.type ?? "?"} ${a.path ?? ""}`.trim());
			} else if (kind === "sub_resource") {
				subResources++;
			} else if (kind === "node") {
				const depth =
					a.parent === undefined ? 0 : a.parent === "." ? 1 : a.parent.split("/").length + 1;
				let type = a.type ?? "";
				if (!type && a.instance) {
					const id = /"([^"]*)"/.exec(a.instance)?.[1] ?? "";
					type = `instance of ${pathOf(id)}`;
				}
				current = { depth, name: a.name ?? "?", type };
				nodes.push(current);
			} else if (kind === "connection") {
				connections.push(`${a.from ?? "?"} [${a.signal ?? "?"}] -> ${a.to ?? "?"} :: ${a.method ?? "?"}()`);
			}
		} else if (current && line.startsWith("script = ")) {
			const id = /ExtResource\("([^"]*)"\)/.exec(line)?.[1] ?? "";
			current.script = pathOf(id);
		}
	}

	const out: string[] = [];
	out.push(`Nodes: ${nodes.length}  |  External resources: ${ext.size}  |  Sub-resources: ${subResources}`);
	out.push("");
	out.push("Node tree:");
	for (const n of nodes.slice(0, MAX_SCENE_NODES)) {
		const script = n.script ? `  [script: ${n.script}]` : "";
		out.push(`${"  ".repeat(n.depth)}${n.name} (${n.type || "?"})${script}`);
	}
	if (nodes.length > MAX_SCENE_NODES) {
		out.push(`...and ${nodes.length - MAX_SCENE_NODES} more nodes not shown.`);
	}
	if (connections.length) {
		out.push("");
		out.push("Signal connections:");
		for (const c of connections.slice(0, 100)) out.push(`  ${c}`);
		if (connections.length > 100) out.push(`  ...and ${connections.length - 100} more.`);
	}
	return out.join("\n");
}

// ---------------------------------------------------------------------------
// Write support. Uses a separate GitHub App identity (not your login).
// Writes ONLY ever go to dev/ branches; main is never written by this server.
// ---------------------------------------------------------------------------
const WRITE_FOLDERS = new Set(["game", "docs", "tests", "assets"]);
const WRITE_ROOT_FILES = new Set(["project.godot", "export_presets.cfg", "README.md"]);
// These need the Director's explicit approval flag, and are flagged in the PR.
const PROTECTED_FILES = new Set(["project.godot", "export_presets.cfg"]);
const MAX_EDITS = 20;

function devBranch(name: string): string {
	const ok =
		name.length <= 100 &&
		/^dev\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(name) &&
		!name.includes("..");
	if (!ok) {
		throw new UserError('Writes need a branch that starts with "dev/", e.g. "dev/save-system".');
	}
	return name;
}

function writablePath(input: string): { path: string; isProtected: boolean } {
	const path = cleanPath(input);
	if (!path) throw new UserError("Give a file path.");
	const parts = path.split("/");
	const allowed = parts.length === 1 ? WRITE_ROOT_FILES.has(path) : WRITE_FOLDERS.has(parts[0]);
	if (!allowed) {
		throw new UserError(
			"Writes are only allowed in game/, docs/, tests/, assets/, or the root files project.godot, export_presets.cfg and README.md.",
		);
	}
	return { path, isProtected: PROTECTED_FILES.has(path) };
}

function requireDirectorApproval(isProtected: boolean, approved: boolean) {
	if (isProtected && !approved) {
		throw new UserError(
			"This is a protected file (project settings or export presets). It needs the Project Director's explicit approval first; set director_approved=true only after they approve in chat.",
		);
	}
}

function checkContent(path: string, content: string): number {
	const size = new TextEncoder().encode(content).length;
	if (size > MAX_FILE_BYTES) {
		throw new UserError(`Content is too large (${size} bytes; limit ${MAX_FILE_BYTES}).`);
	}
	if (content.includes("\u0000")) throw new UserError("Content may not contain NUL characters.");
	const lower = path.toLowerCase();
	const head = content.trimStart();
	if (lower.endsWith(".tscn") && !head.startsWith("[gd_scene")) {
		throw new UserError("A .tscn file must start with a [gd_scene ...] header.");
	}
	if (lower.endsWith(".tres") && !head.startsWith("[gd_resource")) {
		throw new UserError("A .tres file must start with a [gd_resource ...] header.");
	}
	if (lower.endsWith(".json")) {
		try {
			JSON.parse(content);
		} catch {
			throw new UserError("That is not valid JSON.");
		}
	}
	if (lower.endsWith(".gd") && /^\t/m.test(content) && /^ +\S/m.test(content)) {
		throw new UserError(
			"This GDScript mixes tab and space indentation, which Godot rejects. Use tabs only.",
		);
	}
	return size;
}

function toBase64(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let bin = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(bin);
}

function commitMessage(input: string): string {
	const first = input.split("\n")[0].replace(/[\u0000-\u001f]/g, "").trim().slice(0, 100);
	if (first.length < 3) throw new UserError("Give a commit message of at least 3 characters.");
	return `[Claude] ${first}`;
}

type AppSecrets = {
	GITHUB_APP_ID?: string;
	GITHUB_APP_PRIVATE_KEY?: string;
	GITHUB_APP_INSTALLATION_ID?: string;
};

async function getWriter(): Promise<Octokit> {
	const s = env as unknown as AppSecrets;
	const appId = s.GITHUB_APP_ID?.trim();
	const privateKey = s.GITHUB_APP_PRIVATE_KEY?.trim();
	const installationId = s.GITHUB_APP_INSTALLATION_ID?.trim();
	if (!appId || !privateKey || !installationId || !/^\d+$/.test(installationId)) {
		throw new UserError("Write access is not set up yet: the GitHub App secrets are missing.");
	}
	const app = new App({ appId, privateKey: privateKey.replace(/\\n/g, "\n") });
	return (await app.getInstallationOctokit(Number(installationId))) as unknown as Octokit;
}

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const writeTool = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: false,
	openWorldHint: false,
};

const branchField = z
	.string()
	.min(5)
	.max(100)
	.describe("Development branch starting with 'dev/', e.g. 'dev/save-system'.");

const approvalField = z
	.boolean()
	.default(false)
	.describe(
		"Set true ONLY for project.godot or export_presets.cfg, and only after the Project Director explicitly approved the change in chat.",
	);

const refField = z
	.string()
	.max(100)
	.default("main")
	.describe("Branch: 'main' or a 'dev/...' branch.");

function createServer() {
	const server = new McpServer({
		name: "Reactor Tycoon Development MCP",
		version: "0.3.0",
	});
	const props = getMcpAuthContext()?.props as Props | undefined;

	// Fail closed: with no authenticated user, expose no tools at all.
	if (!props) return server;

	// ---- project_overview --------------------------------------------------
	server.registerTool(
		"project_overview",
		{
			description:
				"Summarize the Reactor Tycoon game repository: default branch, last push, top-level contents, and docs/PROJECT_STATE.md.",
			annotations: readOnly,
		},
		async () => {
			try {
				const octokit = new Octokit({ auth: props.accessToken });
				const [repo, root, state] = await Promise.all([
					octokit.rest.repos.get({ owner: OWNER, repo: REPO }),
					octokit.rest.repos.getContent({ owner: OWNER, repo: REPO, path: "" }),
					readTextFile(octokit, "docs/PROJECT_STATE.md", "main").catch(() => null),
				]);
				const names = (Array.isArray(root.data) ? root.data : [])
					.filter((e) => visible(e.name))
					.map((e) => (e.type === "dir" ? `${e.name}/` : e.name));
				const lines = [
					`Repository: ${OWNER}/${REPO}`,
					`Default branch: ${repo.data.default_branch}`,
					`Last push: ${repo.data.pushed_at ?? "unknown"}`,
					`Top level: ${names.join(", ") || "(empty)"}`,
					"",
					state
						? `--- docs/PROJECT_STATE.md ---\n${state.text}`
						: "docs/PROJECT_STATE.md was not found.",
				];
				return ok(lines.join("\n"));
			} catch (err) {
				return failure(err);
			}
		},
	);

	// ---- list_project_files ------------------------------------------------
	server.registerTool(
		"list_project_files",
		{
			description:
				"List the files and folders in one directory of the game repository (not recursive). Leave path empty for the root.",
			inputSchema: z.object({
				path: z.string().max(300).default("").describe("Folder path, e.g. 'docs' or 'game/core'."),
				ref: refField,
			}),
			annotations: readOnly,
		},
		async ({ path, ref }) => {
			try {
				const safePath = cleanPath(path);
				const safeRef = cleanRef(ref);
				const octokit = new Octokit({ auth: props.accessToken });
				const res = await octokit.rest.repos.getContent({
					owner: OWNER,
					repo: REPO,
					path: safePath,
					ref: safeRef,
				});
				if (!Array.isArray(res.data)) {
					throw new UserError("That path is a file. Use read_project_file instead.");
				}
				const entries = res.data
					.filter((e) => visible(e.name))
					.sort((a, b) =>
						a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1,
					);
				const shown = entries.slice(0, MAX_LIST_ENTRIES).map((e) =>
					e.type === "dir" ? `dir   ${e.name}/` : `file  ${e.name} (${e.size} bytes)`,
				);
				const more =
					entries.length > MAX_LIST_ENTRIES
						? `\n...and ${entries.length - MAX_LIST_ENTRIES} more entries not shown.`
						: "";
				return ok(
					`${OWNER}/${REPO} @ ${safeRef}  /${safePath}\n` +
						(shown.join("\n") || "(empty folder)") +
						more,
				);
			} catch (err) {
				return failure(err);
			}
		},
	);

	// ---- find_project_files ------------------------------------------------
	server.registerTool(
		"find_project_files",
		{
			description:
				"Find files anywhere in the game repository (recursive) by part of the file path, optionally inside one folder. Lists paths only.",
			inputSchema: z.object({
				name_contains: z
					.string()
					.max(100)
					.default("")
					.describe("Case-insensitive text the path must contain, e.g. '.gd' or 'save'."),
				folder: z.string().max(300).default("").describe("Only search inside this folder."),
				ref: refField,
			}),
			annotations: readOnly,
		},
		async ({ name_contains, folder, ref }) => {
			try {
				const safeFolder = cleanPath(folder);
				const safeRef = cleanRef(ref);
				const needle = name_contains.toLowerCase();
				const prefix = safeFolder ? `${safeFolder}/` : "";
				const octokit = new Octokit({ auth: props.accessToken });
				const head = await octokit.rest.git.getRef({
					owner: OWNER,
					repo: REPO,
					ref: `heads/${safeRef}`,
				});
				const tree = await octokit.rest.git.getTree({
					owner: OWNER,
					repo: REPO,
					tree_sha: head.data.object.sha,
					recursive: "true",
				});
				const matches = tree.data.tree.filter(
					(e) =>
						e.type === "blob" &&
						typeof e.path === "string" &&
						e.path.startsWith(prefix) &&
						visiblePath(e.path) &&
						(!needle || e.path.toLowerCase().includes(needle)),
				);
				const shown = matches
					.slice(0, MAX_LIST_ENTRIES)
					.map((e) => `${e.path} (${e.size ?? 0} bytes)`);
				const notes: string[] = [];
				if (matches.length > MAX_LIST_ENTRIES) {
					notes.push(`...and ${matches.length - MAX_LIST_ENTRIES} more matches not shown.`);
				}
				if (tree.data.truncated) {
					notes.push("The repository is very large; GitHub truncated the file list.");
				}
				return ok(
					`${matches.length} match(es) @ ${safeRef}\n` +
						(shown.join("\n") || "(none)") +
						(notes.length ? `\n${notes.join("\n")}` : ""),
				);
			} catch (err) {
				return failure(err);
			}
		},
	);

	// ---- read_project_file -------------------------------------------------
	server.registerTool(
		"read_project_file",
		{
			description:
				"Read one text file from the game repository (up to about 100 KB). Binary files are not supported.",
			inputSchema: z.object({
				path: z
					.string()
					.min(1)
					.max(300)
					.describe("File path, e.g. 'project.godot' or 'docs/DECISIONS.md'."),
				ref: refField,
			}),
			annotations: readOnly,
		},
		async ({ path, ref }) => {
			try {
				const safePath = cleanPath(path);
				if (!safePath) throw new UserError("Give a file path.");
				const safeRef = cleanRef(ref);
				const octokit = new Octokit({ auth: props.accessToken });
				const { text, size } = await readTextFile(octokit, safePath, safeRef);
				return ok(`File: ${safePath} @ ${safeRef} (${size} bytes)\n\n${text}`);
			} catch (err) {
				return failure(err);
			}
		},
	);

	// ---- inspect_scene -----------------------------------------------------
	server.registerTool(
		"inspect_scene",
		{
			description:
				"Summarize a Godot scene (.tscn): node tree with types and attached scripts, resource counts, and signal connections. Use read_project_file for the raw text.",
			inputSchema: z.object({
				path: z.string().min(1).max(300).describe("Scene path, e.g. 'game/scenes/main.tscn'."),
				ref: refField,
			}),
			annotations: readOnly,
		},
		async ({ path, ref }) => {
			try {
				const safePath = cleanPath(path);
				if (!safePath.toLowerCase().endsWith(".tscn")) {
					throw new UserError("inspect_scene only reads .tscn scene files.");
				}
				const safeRef = cleanRef(ref);
				const octokit = new Octokit({ auth: props.accessToken });
				const { text, size } = await readTextFile(octokit, safePath, safeRef, MAX_SCENE_BYTES);
				return ok(`Scene: ${safePath} @ ${safeRef} (${size} bytes)\n\n${summarizeScene(text)}`);
			} catch (err) {
				return failure(err);
			}
		},
	);

	// ---- list_branches -----------------------------------------------------
	server.registerTool(
		"list_branches",
		{
			description: "List the 'main' branch and all 'dev/' development branches in the game repository.",
			annotations: readOnly,
		},
		async () => {
			try {
				const octokit = new Octokit({ auth: props.accessToken });
				const res = await octokit.rest.repos.listBranches({
					owner: OWNER,
					repo: REPO,
					per_page: 100,
				});
				const names = res.data
					.map((b) => b.name)
					.filter((n) => n === "main" || n.startsWith("dev/"))
					.sort();
				return ok(names.length ? names.join("\n") : "(no main or dev/ branches found)");
			} catch (err) {
				return failure(err);
			}
		},
	);

	// ---- list_pull_requests ------------------------------------------------
	server.registerTool(
		"list_pull_requests",
		{
			description: "List recent pull requests in the game repository (most recently updated first).",
			inputSchema: z.object({
				state: z.enum(["open", "closed", "all"]).default("open"),
			}),
			annotations: readOnly,
		},
		async ({ state }) => {
			try {
				const octokit = new Octokit({ auth: props.accessToken });
				const res = await octokit.rest.pulls.list({
					owner: OWNER,
					repo: REPO,
					state,
					sort: "updated",
					direction: "desc",
					per_page: 20,
				});
				const lines = res.data.map((p) => {
					const status = p.merged_at ? "merged" : p.state;
					return `#${p.number} [${status}] ${p.title}  (${p.head.ref} -> ${p.base.ref}, updated ${p.updated_at})`;
				});
				return ok(lines.length ? lines.join("\n") : `(no ${state} pull requests)`);
			} catch (err) {
				return failure(err);
			}
		},
	);

	// ---- inspect_changes ---------------------------------------------------
	server.registerTool(
		"inspect_changes",
		{
			description:
				"Compare two branches: commits and changed files (with +/- line counts). Optionally show the diff of one changed file.",
			inputSchema: z.object({
				head: z.string().max(100).describe("Branch with the changes, e.g. 'dev/save-system'."),
				base: z.string().max(100).default("main").describe("Branch to compare against."),
				file: z
					.string()
					.max(300)
					.default("")
					.describe("Optional: path of one changed file to show the diff for."),
			}),
			annotations: readOnly,
		},
		async ({ head, base, file }) => {
			try {
				const safeHead = cleanRef(head);
				const safeBase = cleanRef(base);
				const safeFile = file ? cleanPath(file) : "";
				const octokit = new Octokit({ auth: props.accessToken });
				const res = await octokit.rest.repos.compareCommitsWithBasehead({
					owner: OWNER,
					repo: REPO,
					basehead: `${safeBase}...${safeHead}`,
				});
				const d = res.data;
				const files = (d.files ?? []).filter((f) => visiblePath(f.filename));
				const out: string[] = [
					`${safeBase}...${safeHead}: ${d.status}, ${d.ahead_by} ahead, ${d.behind_by} behind, ${d.total_commits} commit(s)`,
				];
				const commits = d.commits.slice(-20).map(
					(c) => `  ${c.sha.slice(0, 7)} ${c.commit.message.split("\n")[0]}`,
				);
				if (commits.length) out.push("", "Commits (latest 20):", ...commits);
				out.push("", `Changed files (${files.length}):`);
				for (const f of files.slice(0, MAX_CHANGED_FILES)) {
					out.push(`  ${f.status}  ${f.filename}  (+${f.additions} -${f.deletions})`);
				}
				if (files.length > MAX_CHANGED_FILES) {
					out.push(`  ...and ${files.length - MAX_CHANGED_FILES} more files not shown.`);
				}
				if (safeFile) {
					const match = files.find((f) => f.filename === safeFile);
					out.push("", `--- diff: ${safeFile} ---`);
					if (!match) out.push("(that file is not in the changed-file list)");
					else if (!match.patch) out.push("(no text diff available; file may be binary or too large)");
					else {
						out.push(match.patch.slice(0, MAX_PATCH_BYTES));
						if (match.patch.length > MAX_PATCH_BYTES) out.push("...diff truncated.");
					}
				}
				return ok(out.join("\n"));
			} catch (err) {
				return failure(err);
			}
		},
	);

	// ---- get_test_results --------------------------------------------------
	server.registerTool(
		"get_test_results",
		{
			description:
				"Show recent GitHub Actions runs (tests, validation, builds) for the game repository. Pass run_id to see the jobs and failed steps of one run.",
			inputSchema: z.object({
				branch: z
					.string()
					.max(100)
					.default("")
					.describe("Optional: only runs for this branch ('main' or 'dev/...')."),
				run_id: z.number().int().positive().optional().describe("Optional: details for one run."),
			}),
			annotations: readOnly,
		},
		async ({ branch, run_id }) => {
			try {
				const octokit = new Octokit({ auth: props.accessToken });
				if (run_id !== undefined) {
					const res = await octokit.rest.actions.listJobsForWorkflowRun({
						owner: OWNER,
						repo: REPO,
						run_id,
					});
					const out: string[] = [`Run ${run_id}: ${res.data.total_count} job(s)`];
					for (const job of res.data.jobs) {
						out.push(`- ${job.name}: ${job.status}${job.conclusion ? ` / ${job.conclusion}` : ""}`);
						for (const step of job.steps ?? []) {
							if (step.conclusion && step.conclusion !== "success" && step.conclusion !== "skipped") {
								out.push(`    step "${step.name}": ${step.conclusion}`);
							}
						}
					}
					return ok(out.join("\n"));
				}
				const safeBranch = branch ? cleanRef(branch) : undefined;
				const res = await octokit.rest.actions.listWorkflowRunsForRepo({
					owner: OWNER,
					repo: REPO,
					per_page: 10,
					...(safeBranch ? { branch: safeBranch } : {}),
				});
				const runs = res.data.workflow_runs;
				if (!runs.length) {
					return ok("No workflow runs yet. (Automated Godot tests are set up in a later milestone.)");
				}
				return ok(
					runs
						.map(
							(r) =>
								`run ${r.id}  ${r.name ?? "workflow"}  ${r.status}${r.conclusion ? ` / ${r.conclusion}` : ""}  ${r.head_branch ?? "?"} @ ${r.head_sha.slice(0, 7)}  ${r.created_at}`,
						)
						.join("\n"),
				);
			} catch (err) {
				return failure(err);
			}
		},
	);

	// =======================================================================
	// WRITE TOOLS  (GitHub App identity, dev/ branches only, no merge, no delete)
	// =======================================================================

	// ---- write_access_status -----------------------------------------------
	server.registerTool(
		"write_access_status",
		{
			description:
				"Check whether write access (the GitHub App) is set up and which repositories it can reach. Changes nothing.",
			annotations: readOnly,
		},
		async () => {
			try {
				const writer = await getWriter();
				const res = await writer.rest.apps.listReposAccessibleToInstallation({ per_page: 50 });
				const names = res.data.repositories.map((r) => r.full_name);
				const expected = `${OWNER}/${REPO}`;
				const lines = [
					names.includes(expected)
						? `Write access OK: the GitHub App can reach ${expected}.`
						: `The GitHub App is connected but cannot reach ${expected}.`,
					`Repositories the App can access: ${names.join(", ") || "(none)"}`,
				];
				if (names.length > 1 || (names.length === 1 && names[0] !== expected)) {
					lines.push("Warning: the App can reach more than the game repo. Restrict it to reactor-tycoon only.");
				}
				return ok(lines.join("\n"));
			} catch (err) {
				if (err instanceof UserError) return ok(err.message);
				return failure(err);
			}
		},
	);

	// ---- create_development_branch ----------------------------------------
	server.registerTool(
		"create_development_branch",
		{
			description:
				"Create a new development branch (name must start with 'dev/') from the current main branch of the game repository.",
			inputSchema: z.object({ name: branchField }),
			annotations: writeTool,
		},
		async ({ name }) => {
			try {
				const branch = devBranch(name);
				const writer = await getWriter();
				const main = await writer.rest.git.getRef({ owner: OWNER, repo: REPO, ref: "heads/main" });
				try {
					await writer.rest.git.createRef({
						owner: OWNER,
						repo: REPO,
						ref: `refs/heads/${branch}`,
						sha: main.data.object.sha,
					});
				} catch (err) {
					if ((err as { status?: number } | null)?.status === 422) {
						throw new UserError("That branch already exists.");
					}
					throw err;
				}
				return ok(`Created ${branch} from main at ${main.data.object.sha.slice(0, 7)}.`);
			} catch (err) {
				return failure(err);
			}
		},
	);

	// ---- create_project_file ----------------------------------------------
	server.registerTool(
		"create_project_file",
		{
			description:
				"Create a new text file (script, scene, resource, doc, test, JSON) on a dev/ branch. Refuses to replace an existing file unless overwrite=true. Allowed folders: game/, docs/, tests/, assets/.",
			inputSchema: z.object({
				path: z.string().min(1).max(300).describe("File path, e.g. 'game/core/game_state.gd'."),
				content: z.string().max(200_000).describe("Full text content of the file."),
				branch: branchField,
				message: z.string().min(3).max(200).describe("Short commit message."),
				overwrite: z
					.boolean()
					.default(false)
					.describe("Set true only to replace an existing file entirely. Prefer edit_project_file."),
				director_approved: approvalField,
			}),
			annotations: writeTool,
		},
		async ({ path, content, branch, message, overwrite, director_approved }) => {
			try {
				const safeBranch = devBranch(branch);
				const target = writablePath(path);
				requireDirectorApproval(target.isProtected, director_approved);
				const size = checkContent(target.path, content);
				const msg = commitMessage(message);
				const writer = await getWriter();

				let existingSha: string | undefined;
				try {
					const cur = await writer.rest.repos.getContent({
						owner: OWNER,
						repo: REPO,
						path: target.path,
						ref: safeBranch,
					});
					if (Array.isArray(cur.data)) throw new UserError("That path is a folder.");
					existingSha = (cur.data as { sha: string }).sha;
				} catch (err) {
					if (err instanceof UserError) throw err;
					if ((err as { status?: number } | null)?.status !== 404) throw err;
				}
				if (existingSha && !overwrite) {
					throw new UserError(
						"That file already exists on this branch. Use edit_project_file to change it, or set overwrite=true to replace it entirely.",
					);
				}
				const res = await writer.rest.repos.createOrUpdateFileContents({
					owner: OWNER,
					repo: REPO,
					path: target.path,
					message: msg,
					content: toBase64(content),
					branch: safeBranch,
					...(existingSha ? { sha: existingSha } : {}),
				});
				return ok(
					`${existingSha ? "Replaced" : "Created"} ${target.path} on ${safeBranch} (${size} bytes). Commit ${res.data.commit.sha?.slice(0, 7) ?? "?"}.` +
						(target.isProtected ? "\nNote: protected file; flag it for the Director in the pull request." : ""),
				);
			} catch (err) {
				return failure(err);
			}
		},
	);

	// ---- edit_project_file -------------------------------------------------
	server.registerTool(
		"edit_project_file",
		{
			description:
				"Edit an existing text file on a dev/ branch using exact search-and-replace. Each old_str must match exactly once. All edits apply together or not at all.",
			inputSchema: z.object({
				path: z.string().min(1).max(300).describe("File path to edit."),
				branch: branchField,
				message: z.string().min(3).max(200).describe("Short commit message."),
				edits: z
					.array(
						z.object({
							old_str: z.string().min(1).max(20_000).describe("Exact text to replace; must occur once."),
							new_str: z.string().max(20_000).describe("Replacement text (empty deletes)."),
						}),
					)
					.min(1)
					.max(MAX_EDITS),
				director_approved: approvalField,
			}),
			annotations: writeTool,
		},
		async ({ path, branch, message, edits, director_approved }) => {
			try {
				const safeBranch = devBranch(branch);
				const target = writablePath(path);
				requireDirectorApproval(target.isProtected, director_approved);
				const msg = commitMessage(message);
				const writer = await getWriter();
				const current = await readTextFile(writer, target.path, safeBranch);
				let text = current.text;
				edits.forEach((e: { old_str: string; new_str: string }, i: number) => {
					const first = text.indexOf(e.old_str);
					if (first === -1) {
						throw new UserError(`Edit ${i + 1}: the text to replace was not found. Read the file again.`);
					}
					if (text.indexOf(e.old_str, first + 1) !== -1) {
						throw new UserError(
							`Edit ${i + 1}: the text to replace appears more than once. Include more surrounding text.`,
						);
					}
					text = text.slice(0, first) + e.new_str + text.slice(first + e.old_str.length);
				});
				const size = checkContent(target.path, text);
				const res = await writer.rest.repos.createOrUpdateFileContents({
					owner: OWNER,
					repo: REPO,
					path: target.path,
					message: msg,
					content: toBase64(text),
					branch: safeBranch,
					sha: current.sha,
				});
				return ok(
					`Edited ${target.path} on ${safeBranch}: ${edits.length} change(s), now ${size} bytes. Commit ${res.data.commit.sha?.slice(0, 7) ?? "?"}.` +
						(target.isProtected ? "\nNote: protected file; flag it for the Director in the pull request." : ""),
				);
			} catch (err) {
				return failure(err);
			}
		},
	);

	// ---- create_pull_request ----------------------------------------------
	server.registerTool(
		"create_pull_request",
		{
			description:
				"Open a pull request from a dev/ branch into main for the Project Director to review. This server cannot merge pull requests.",
			inputSchema: z.object({
				branch: branchField,
				title: z.string().min(3).max(150),
				body: z.string().max(5000).default("").describe("What changed and why; flag any protected files."),
			}),
			annotations: writeTool,
		},
		async ({ branch, title, body }) => {
			try {
				const head = devBranch(branch);
				const writer = await getWriter();
				const footer =
					"\n\n---\nOpened by Claude (Lead Developer) through the Reactor Tycoon Development MCP. Needs Project Director review. Claude cannot merge.";
				const res = await writer.rest.pulls.create({
					owner: OWNER,
					repo: REPO,
					head,
					base: "main",
					title: title.trim(),
					body: body + footer,
				});
				return ok(`Opened pull request #${res.data.number}: ${res.data.html_url}`);
			} catch (err) {
				return failure(err);
			}
		},
	);

	// ---- run_project_tests -------------------------------------------------
	server.registerTool(
		"run_project_tests",
		{
			description:
				"Start the automated test workflow (ci.yml) for a branch. Check progress with get_test_results.",
			inputSchema: z.object({
				branch: z.string().min(4).max(100).describe("'main' or a 'dev/...' branch."),
			}),
			annotations: writeTool,
		},
		async ({ branch }) => {
			try {
				const ref = cleanRef(branch);
				const writer = await getWriter();
				try {
					await writer.rest.actions.createWorkflowDispatch({
						owner: OWNER,
						repo: REPO,
						workflow_id: "ci.yml",
						ref,
					});
				} catch (err) {
					if ((err as { status?: number } | null)?.status === 404) {
						throw new UserError(
							"The test workflow (.github/workflows/ci.yml) does not exist yet. It is set up in a later milestone.",
						);
					}
					throw err;
				}
				return ok(`Started tests for ${ref}. Use get_test_results in a minute or two.`);
			} catch (err) {
				return failure(err);
			}
		},
	);

	return server;
}

const mcpHandler = createMcpHandler(createServer);
const apiHandler = {
	fetch(request: Request, bindings: Env, ctx: ExecutionContext) {
		return mcpHandler(request, bindings, ctx);
	},
} satisfies ExportedHandler<Env>;

export default new OAuthProvider<Env>({
	apiHandler,
	apiRoute: "/mcp",
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: GitHubHandler as any,
	tokenEndpoint: "/token",
	// Keep sign-ins alive longer so you rarely have to reconnect.
	// (Claude renews short access tokens by itself while the refresh token is valid.)
	refreshTokenTTL: 15552000, // 180 days
	clientRegistrationTTL: 31536000, // 1 year
	// The URL MCP clients connect to. Every token is bound to it.
	resourceMetadata: { resource: env.MCP_RESOURCE },
});
