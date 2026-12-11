#!/usr/bin/env node
/**
 * Run Mistral Vibe inside a Gondolin micro-VM.
 *
 * The host working directory is mounted at /workspace, plus any extra host
 * directory given with --mount, and Vibe runs from a Linux runtime prepared by
 * setup.mjs, so its own read_file/write_file/edit/bash tools execute inside the
 * guest. Nothing from the host Vibe home is mounted wholesale: only skills and
 * plugins (read-only), config.toml and a generated AGENTS.md (memory-backed, so
 * .env and hooks never cross), and a VM-private session store that host sessions
 * never touch.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	createHttpHooks,
	MemoryProvider,
	ReadonlyProvider,
	RealFSProvider,
	VM,
} from "@earendil-works/gondolin";

const GUEST_WORKSPACE = "/workspace";
const GUEST_HOME = "/root/.vibe";
const GUEST_AGENTS_SKILLS = "/root/.agents/skills";
const RUNTIME = process.env.GONDOLIN_VIBE_RUNTIME ?? path.join(os.homedir(), ".cache", "gondolin-vibe");

const HELP = `Usage: gondolin-vibe [options] [--] [vibe args...]

Runs Mistral Vibe inside a Gondolin micro-VM. With no arguments it starts the
interactive TUI; anything after the wrapper options (or after --) is passed to
vibe unchanged, e.g. \`gondolin-vibe -p "fix the tests"\`.

Wrapper options:
  --workspace DIR        Host directory to mount at ${GUEST_WORKSPACE} (default: cwd)
  --mount HOST[:GUEST][:ro]
                         Also mount a host directory, writable unless :ro
                         (repeatable); GUEST must be absolute, default /mnt/<name>
  --vibe-home DIR        Host Vibe home to read config, skills, plugins from
                         (default: $VIBE_HOME or ~/.vibe)
  --no-vibe-home         Share nothing from the host Vibe home
  --no-config            Do not share config.toml (guest uses defaults)
  --writable-skills      Share skills read-write instead of read-only
  --writable-plugins     Share plugins read-write instead of read-only
  --sessions DIR         Use DIR as the session store
  --shared-sessions      One session store for every project (default: per project)
  --ephemeral-sessions   No session store: history dies with the VM
  --no-trust             Do not pass --trust for ${GUEST_WORKSPACE}
  --image REF            Gondolin guest image (default: ubuntu-base:latest)
  --memory SIZE          VM memory (default: 4G)
  --cpus N               VM CPUs (default: 4)
  --rootfs-size SIZE     Guest root disk size (default: 8G)
  --runtime DIR          Prepared Linux runtime (default: ~/.cache/gondolin-vibe)
  --net-hosts LIST       Comma-separated egress allowlist (default: all hosts)
  --setup                Prepare the Linux runtime and guest image, then exit
  --check                Print the guest environment and exit
  --print-cmd            Print the guest command and mounts, then exit
  -h, --help             Show this help
`;

function fail(message) {
	console.error(`gondolin-vibe: ${message}`);
	process.exit(1);
}

/**
 * `--mount HOST[:GUEST][:ro]`: another host directory exposed to the guest.
 * GUEST defaults to /mnt/<basename>; one under /workspace shadows that subtree
 * of the workspace mount. Writable unless the mode is `ro`.
 */
function parseMountSpec(spec) {
	const parts = spec.split(":");
	if (parts.length > 3) fail(`--mount ${spec}: expected HOST[:GUEST][:ro]`);
	const [rawHost, second, third] = parts;
	const host = path.resolve(rawHost);
	const isMode = (value) => value === "ro" || value === "rw";
	// `HOST:ro` sets the mode with the default guest path, rather than mounting
	// at a guest path literally named "ro".
	const bareMode = second !== undefined && third === undefined && isMode(second);
	const guest = second === undefined || bareMode ? path.posix.join("/mnt", path.basename(host)) : second;
	const mode = bareMode ? second : third;
	if (mode !== undefined && !isMode(mode)) fail(`--mount ${spec}: mode must be ro or rw`);
	if (!guest.startsWith("/")) fail(`--mount ${spec}: guest path must be absolute`);
	const normalized = path.posix.normalize(guest);
	if (normalized === "/") fail(`--mount ${spec}: cannot mount over /`);
	let stat;
	try {
		stat = statSync(host);
	} catch {
		fail(`--mount ${spec}: no such directory ${host}`);
	}
	if (!stat.isDirectory()) fail(`--mount ${spec}: not a directory ${host}`);
	return { host, guest: normalized, readonly: mode === "ro" };
}

function parseArgs(argv) {
	const opts = {
		workspace: process.cwd(),
		mounts: [],
		vibeHome: process.env.VIBE_HOME || path.join(os.homedir(), ".vibe"),
		mountVibeHome: true,
		shareConfig: true,
		skillsReadonly: true,
		pluginsReadonly: true,
		trustWorkspace: true,
		sessionsMode: "private",
		sessionsDir: undefined,
		image: process.env.GONDOLIN_VIBE_IMAGE || "ubuntu-base:latest",
		memory: "4G",
		cpus: "4",
		rootfsSize: "8G",
		runtime: RUNTIME,
		netHosts: undefined,
		check: false,
		printCmd: false,
		setup: false,
		vibeArgs: [],
	};
	const takesValue = {
		"--workspace": "workspace",
		"--vibe-home": "vibeHome",
		"--sessions": "sessionsDir",
		"--image": "image",
		"--memory": "memory",
		"--cpus": "cpus",
		"--rootfs-size": "rootfsSize",
		"--runtime": "runtime",
		"--net-hosts": "netHosts",
	};
	const flags = {
		"--no-vibe-home": () => (opts.mountVibeHome = false),
		"--no-config": () => (opts.shareConfig = false),
		"--writable-skills": () => (opts.skillsReadonly = false),
		"--writable-plugins": () => (opts.pluginsReadonly = false),
		"--no-trust": () => (opts.trustWorkspace = false),
		"--shared-sessions": () => (opts.sessionsMode = "shared"),
		"--ephemeral-sessions": () => (opts.sessionsMode = "ephemeral"),
		"--check": () => (opts.check = true),
		"--print-cmd": () => (opts.printCmd = true),
		"--setup": () => (opts.setup = true),
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") {
			opts.vibeArgs = argv.slice(i + 1);
			break;
		}
		if (arg === "-h" || arg === "--help") {
			process.stdout.write(HELP);
			process.exit(0);
		}
		if (flags[arg]) {
			flags[arg]();
			continue;
		}
		// Repeatable, so it cannot go through takesValue's single-slot map.
		if (arg === "--mount") {
			const value = argv[++i];
			if (value === undefined) fail("--mount requires a value");
			opts.mounts.push(value);
			continue;
		}
		if (takesValue[arg]) {
			const value = argv[++i];
			if (value === undefined) fail(`${arg} requires a value`);
			opts[takesValue[arg]] = value;
			continue;
		}
		// First unrecognised argument starts Vibe's own arguments.
		opts.vibeArgs = argv.slice(i);
		break;
	}

	opts.workspace = path.resolve(opts.workspace);
	if (opts.mountVibeHome) opts.vibeHome = path.resolve(opts.vibeHome);
	opts.runtime = path.resolve(opts.runtime);
	if (opts.sessionsDir) opts.sessionsDir = path.resolve(opts.sessionsDir);

	// Guest paths the wrapper owns, so `--mount` cannot shadow the workspace,
	// the guest home, the read-only skills or the session store.
	opts.mounts = opts.mounts.map(parseMountSpec);
	const taken = new Set([GUEST_WORKSPACE, opts.runtime, GUEST_HOME, `${GUEST_HOME}/logs`]);
	for (const [guestPath] of sharedDirs(opts)) taken.add(guestPath);
	if (sessionStore(opts) === null) taken.delete(`${GUEST_HOME}/logs`);
	for (const mount of opts.mounts) {
		if (taken.has(mount.guest)) fail(`--mount ${mount.guest}: already mounted`);
		taken.add(mount.guest);
	}
	return opts;
}

/** Repo root when inside a work tree, else the folder itself. */
function projectRoot(dir) {
	try {
		const top = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (top) return top;
	} catch {
		// not a git repo, or git missing
	}
	return dir;
}

/**
 * Where this run's session history lives on the host. Keyed by project root so a
 * subdirectory or a different project never resumes another one's history;
 * inside the VM every project is /workspace, so a shared store would make `-c`
 * pick the wrong session.
 */
function sessionStore(opts) {
	if (opts.sessionsMode === "ephemeral") return null;
	if (opts.sessionsDir) return opts.sessionsDir;
	if (opts.sessionsMode === "shared") return path.join(opts.runtime, "sessions", "shared");
	const root = projectRoot(opts.workspace);
	const slug =
		path.basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";
	const hash = createHash("sha1").update(root).digest("hex").slice(0, 8);
	return path.join(opts.runtime, "sessions", `${slug}-${hash}`);
}

/**
 * Host Vibe home entries this run exposes, as [guest path, host path] pairs.
 * skills and plugins are directories; Gondolin cannot mount a single file, so
 * config.toml is memory-backed instead (see buildMounts).
 */
function sharedDirs(opts) {
	if (!opts.mountVibeHome) return [];
	const dirs = [];
	if (existsSync(path.join(opts.vibeHome, "skills"))) {
		dirs.push([`${GUEST_HOME}/skills`, path.join(opts.vibeHome, "skills"), opts.skillsReadonly]);
	}
	if (existsSync(path.join(opts.vibeHome, "plugins"))) {
		dirs.push([`${GUEST_HOME}/plugins`, path.join(opts.vibeHome, "plugins"), opts.pluginsReadonly]);
	}
	// ~/.vibe/skills entries are symlinks into ~/.agents/skills, so mount both.
	const agentsSkills = path.join(os.homedir(), ".agents", "skills");
	if (existsSync(agentsSkills)) dirs.push([GUEST_AGENTS_SKILLS, agentsSkills, true]);
	return dirs;
}

function configContent(opts) {
	if (!opts.mountVibeHome || !opts.shareConfig) return null;
	const file = path.join(opts.vibeHome, "config.toml");
	if (!existsSync(file)) return null;
	return readFileSync(file, "utf8");
}

/**
 * Standing instructions for the guest's Vibe, which renders them into its
 * system prompt from $VIBE_HOME/AGENTS.md. Vibe has no hook that can rewrite
 * the system prompt, so this file is how the agent learns it is sandboxed.
 */
function sandboxInstructions(opts) {
	const extra = opts.mounts.length
		? `\n${opts.mounts
				.map(
					({ host, guest, readonly }) =>
						`- ${guest} is the host directory ${host}${readonly ? ", mounted read-only" : "; writes there persist on the user's disk too"}.`,
				)
				.join("\n")}\n`
		: "";
	return `# Sandbox notice

Current working directory: ${GUEST_WORKSPACE} (Gondolin micro-VM; the host's ${opts.workspace} is mounted here)

You are running inside a Gondolin micro-VM, not directly on the user's machine.

- ${GUEST_WORKSPACE} and the host directory ${opts.workspace} are the same files: what you write there persists on the user's disk. Everything else in this VM is scratch space and is gone when Vibe exits, including /root, /tmp and the guest's own ~/.vibe. Do not tell the user you saved work outside ${GUEST_WORKSPACE}.${extra}
- The host's keychain, host processes, host session history and host ~/.vibe/.env are unreachable from here. Credentials reach you only as environment variables.
- Your skills, plugins and config.toml are read-only or served from guest memory, so changes to them last only for this session.
- Commands you run execute inside the VM, in its own Ubuntu userspace: host-only tooling (macOS binaries, brew, the keychain) is not available.
`;
}

async function buildMounts(opts) {
	const mounts = {
		[GUEST_WORKSPACE]: new RealFSProvider(opts.workspace),
		// Read-only: the guest runs the runtime, it never edits it.
		[opts.runtime]: new ReadonlyProvider(new RealFSProvider(opts.runtime)),
	};

	// config.toml and the sandbox notice only: a memory-backed home keeps .env,
	// hooks.toml and the rest of the host Vibe home out of the guest. Guest
	// writes to it (caches, history) stay in memory and die with the VM.
	const config = configContent(opts);
	const home = new MemoryProvider();
	if (config !== null) await home.writeFile("/config.toml", config);
	await home.writeFile("/AGENTS.md", sandboxInstructions(opts));
	mounts[GUEST_HOME] = home;

	for (const [guestPath, hostPath, readonly] of sharedDirs(opts)) {
		mounts[guestPath] = readonly
			? new ReadonlyProvider(new RealFSProvider(hostPath))
			: new RealFSProvider(hostPath);
	}

	const store = sessionStore(opts);
	if (store) {
		mkdirSync(store, { recursive: true });
		// Deeper than the memory-backed home, so it shadows it.
		mounts[`${GUEST_HOME}/logs`] = new RealFSProvider(store);
	}

	// Extra host directories. Longest-path matching means a guest path under
	// /workspace shadows that subtree instead of clashing with the workspace
	// mount, so `--mount lib:/workspace/vendor` works.
	for (const { host, guest, readonly } of opts.mounts) {
		if (mounts[guest]) fail(`--mount ${guest}: already mounted`);
		const provider = new RealFSProvider(host);
		mounts[guest] = readonly ? new ReadonlyProvider(provider) : provider;
	}
	return mounts;
}

function guestEnv(opts) {
	const env = {
		HOME: "/root",
		VIBE_HOME: GUEST_HOME,
		PATH: `${opts.runtime}/bin:${opts.runtime}/python/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
		PYTHONPATH: `${opts.runtime}/site`,
		PYTHONDONTWRITEBYTECODE: "1",
		TERM: process.env.TERM || "xterm-256color",
		LANG: process.env.LANG || "C.UTF-8",
	};
	for (const key of ["COLORTERM", "NO_COLOR", "FORCE_COLOR", "TZ"]) {
		if (process.env[key]) env[key] = process.env[key];
	}
	// The guest has no macOS keychain, so credentials must come from the
	// environment. Only credentials and explicit model overrides are forwarded;
	// Vibe's own internal variables must not leak in and shadow its own.
	for (const [key, value] of Object.entries(process.env)) {
		if (!value || key === "VIBE_HOME") continue;
		if (/^(VIBE_SESSION|VIBE_APP_SERVER_|VIBE_INVOCATION_BIN|VIBE_TERMINAL_KEY)/.test(key)) continue;
		if (/(API_KEY|_TOKEN|_SECRET)$/i.test(key) || key === "VIBE_ACTIVE_MODEL") env[key] = value;
	}
	return env;
}

/** `--print-cmd` output lands in terminals and CI logs: never echo credential values. */
function maskSecrets(env) {
	const masked = {};
	for (const [key, value] of Object.entries(env)) {
		masked[key] = /(API_KEY|_TOKEN|_SECRET)$/i.test(key) ? "<redacted>" : value;
	}
	return masked;
}

function guestArgv(opts) {
	// The Rust CLI resolves its app-server next to sys.argv[0], so we exec the
	// shim script that setup.mjs writes into the runtime bin directory.
	const argv = [path.posix.join(opts.runtime, "bin", "vibe")];
	// /workspace is a fresh guest path with no trust entry: without this, the
	// project's .vibe/config.toml, skills and hooks would not be loaded.
	if (opts.trustWorkspace) argv.push("--trust");
	return [...argv, ...opts.vibeArgs];
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));

	// Bootstrap: also works from a globally installed copy, with no checkout.
	if (opts.setup) {
		await import(new URL("../setup.mjs", import.meta.url).href);
		return;
	}

	if (!existsSync(path.join(opts.runtime, "site", "vibe")) || !existsSync(path.join(opts.runtime, "bin", "vibe"))) {
		fail(`no Vibe runtime at ${opts.runtime} - run \`gondolin-vibe --setup\` first`);
	}

	const argv = guestArgv(opts);
	const store = sessionStore(opts);

	if (opts.printCmd) {
		console.log(
			JSON.stringify(
				{
					image: opts.image,
					mounts: Object.fromEntries([
						[GUEST_WORKSPACE, `${opts.workspace} (read-write)`],
						...opts.mounts.map(({ host, guest, readonly }) => [
							guest,
							`${host} (${readonly ? "read-only" : "read-write"})`,
						]),
						[opts.runtime, `${opts.runtime} (read-only)`],
						[GUEST_HOME, configContent(opts) !== null ? "config.toml + AGENTS.md (in memory)" : "AGENTS.md only (in memory)"],
						...sharedDirs(opts).map(([guestPath, hostPath, readonly]) => [
							guestPath,
							`${hostPath} (${readonly ? "read-only" : "read-write"})`,
						]),
						...(store ? [[`${GUEST_HOME}/logs`, `${store} (read-write)`]] : []),
					]),
					env: maskSecrets(guestEnv(opts)),
					argv,
				},
				null,
				2,
			),
		);
		return;
	}

	const allowedHosts = opts.netHosts
		? opts.netHosts.split(",").map((host) => host.trim()).filter(Boolean)
		: undefined;
	const { httpHooks, env } = createHttpHooks(allowedHosts ? { allowedHosts } : {});

	const vm = await VM.create({
		sessionLabel: `vibe ${path.basename(opts.workspace)}`,
		sandbox: { imagePath: opts.image, memory: opts.memory, cpus: Number(opts.cpus) },
		rootfs: { size: opts.rootfsSize },
		httpHooks,
		env,
		vfs: { mounts: await buildMounts(opts) },
	});

	let closing = false;
	const shutdown = async (signal) => {
		if (closing) return;
		closing = true;
		try {
			await vm.close();
		} finally {
			process.exit(signal === "SIGINT" ? 130 : 143);
		}
	};
	// The pty carries Ctrl+C itself; these cover signals aimed at the wrapper.
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGHUP", () => void shutdown("SIGHUP"));

	try {
		if (opts.check) {
			// Synchronous writes: the process exits as soon as the VM closes.
			const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
			const script = [
				`${quote(path.posix.join(opts.runtime, "python", "bin", "python3"))} -V`,
				"head -2 /etc/os-release | tail -1",
				`test -d ${quote(path.posix.join(opts.runtime, "site", "vibe"))} && echo 'runtime: ok' || echo 'runtime: MISSING'`,
				`echo 'workspace:'; ls ${quote(GUEST_WORKSPACE)} | head -5`,
				`echo 'guest vibe home:'; ls -a ${quote(GUEST_HOME)} 2>&1 | head -8`,
				`echo 'config mounted:'; head -1 ${quote(`${GUEST_HOME}/config.toml`)} 2>&1`,
				`echo 'sandbox notice:'; head -1 ${quote(`${GUEST_HOME}/AGENTS.md`)} 2>&1`,
				"echo 'secrets present:'; test -e " + quote(`${GUEST_HOME}/.env`) + " && echo 'ENV VISIBLE' || echo 'no .env'",
				"echo 'hooks present:'; test -e " + quote(`${GUEST_HOME}/hooks.toml`) + " && echo 'HOOKS VISIBLE' || echo 'no hooks.toml'",
				`echo 'skills:'; ls ${quote(`${GUEST_HOME}/skills`)} 2>/dev/null | wc -l`,
				`echo 'plugins:'; ls ${quote(`${GUEST_HOME}/plugins`)} 2>/dev/null | wc -l`,
				"echo 'sessions writable:'; touch " +
					quote(`${GUEST_HOME}/logs/.probe`) +
					" && rm " +
					quote(`${GUEST_HOME}/logs/.probe`) +
					" && echo yes || echo no",
				"echo 'host history visible:'; ls " + quote(`${GUEST_HOME}/logs`) + " 2>/dev/null | grep -v '^$' | head -3",
			].join("\n");
			const probe = await vm.exec(["/bin/sh", "-c", script], { env: guestEnv(opts) });
			if (probe.stdout) writeSync(1, probe.stdout);
			if (probe.stderr) writeSync(2, probe.stderr);
			process.exitCode = probe.exitCode;
			return;
		}

		const proc = vm.exec(argv, {
			cwd: GUEST_WORKSPACE,
			env: guestEnv(opts),
			pty: true,
			stdin: true,
			stdout: "pipe",
			stderr: "pipe",
		});
		proc.attach(process.stdin, process.stdout, process.stderr);
		const result = await proc;
		process.exitCode = result.exitCode;
	} finally {
		if (!closing) {
			closing = true;
			await vm.close();
		}
	}
}

await main();
