#!/usr/bin/env node
/**
 * One-time setup for gondolin-vibe.
 *
 * 1. Prepares a Linux runtime for the guest: a glibc CPython plus the
 *    manylinux wheel set of `mistral-vibe`. Vibe publishes no musllinux wheel,
 *    so the runtime is glibc and the guest image must be glibc too.
 * 2. Builds a glibc guest image from an OCI base (ubuntu:24.04) and tags it in
 *    Gondolin's local image store. Gondolin ships only alpine-base images.
 *
 * Both steps are cached: re-running is cheap and idempotent.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = import.meta.dirname;
const RUNTIME = process.env.GONDOLIN_VIBE_RUNTIME ?? path.join(os.homedir(), ".cache", "gondolin-vibe");
const IMAGE = process.env.GONDOLIN_VIBE_IMAGE ?? "ubuntu-base:latest";
const OCI_BASE = process.env.GONDOLIN_VIBE_OCI_BASE ?? "ubuntu:24.04";
const PY_VERSION = "3.14";

// Both downloads float by default, so this tool tracks upstream releases
// without a gondolin-vibe bump. Set these to pin a specific release; the
// archive is checksum-verified against the resolved release either way.
const PBS_RELEASE = process.env.GONDOLIN_VIBE_PBS_RELEASE;
const VIBE_VERSION = process.env.GONDOLIN_VIBE_VERSION;

const ARCH = process.arch === "arm64" ? "aarch64" : "x86_64";
// Vibe ships cp312-abi3-manylinux_2_28 wheels only.
const PLATFORM = ARCH === "aarch64" ? "aarch64-manylinux_2_28" : "x86_64-manylinux_2_28";
const PBS_TRIPLE = ARCH === "aarch64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";

function log(message) {
	console.log(`[setup] ${message}`);
}

function fail(message) {
	console.error(`[setup] ${message}`);
	process.exit(1);
}

function which(command) {
	const result = spawnSync("sh", ["-c", `command -v ${command}`], { encoding: "utf8" });
	return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * Entry-point shims. The `uv pip install --target` scripts have shebangs that
 * point at the host interpreter, so we write our own. `vibe.cli.launcher`
 * spawns the app-server from `dirname(sys.argv[0])`, so `vibe-app-server` must
 * sit next to `vibe`.
 */
function writeShims() {
	const binDir = path.join(RUNTIME, "bin");
	mkdirSync(binDir, { recursive: true });
	const python = path.join(RUNTIME, "python", "bin", "python3");
	const entries = {
		vibe: "from vibe.cli.launcher import main",
		"vibe-app-server": "from vibe.app_server.stdio import main",
		"vibe-acp": "from vibe.acp.entrypoint import main",
	};
	for (const [name, entrypoint] of Object.entries(entries)) {
		const shim = path.join(binDir, name);
		// Absolute argv[0]: launcher.py derives the app-server path from its dirname.
		const body = [
			"#!/bin/sh",
			`exec ${JSON.stringify(python)} -c 'import sys; sys.argv[0] = ${JSON.stringify(shim)}; ${entrypoint}; main()' "$@"`,
			"",
		].join("\n");
		writeFileSync(shim, body, { mode: 0o755 });
		chmodSync(shim, 0o755);
	}
	log(`entry-point shims written to ${binDir}`);
}

/** Verify an archive against the release's published SHA256SUMS asset. */
function verifyChecksum(archive, assetName, release) {
	const sumsAsset = release.assets.find((candidate) => candidate.name === "SHA256SUMS");
	if (!sumsAsset) fail(`no SHA256SUMS asset in release ${release.tag_name}`);
	const sums = execFileSync("curl", ["-sSL", sumsAsset.browser_download_url], { encoding: "utf8" });
	const entry = sums
		.split("\n")
		.map((line) => line.trim().split(/\s+/))
		.find(([, name]) => name?.replace(/^\.\//, "") === assetName);
	if (!entry) fail(`no SHA256SUMS entry for ${assetName}`);
	const expected = entry[0].toLowerCase();
	const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
	if (actual !== expected) fail(`checksum mismatch for ${assetName}\n  expected ${expected}\n  got      ${actual}`);
}

function preparePython() {
	const pythonBin = path.join(RUNTIME, "python", "bin", "python3");
	if (existsSync(pythonBin)) {
		log(`python runtime already present at ${path.join(RUNTIME, "python")}`);
		return;
	}
	which("uv") ?? fail("uv is required to fetch the Linux CPython (https://astral.sh/uv)");
	const releaseURL = PBS_RELEASE
		? `https://api.github.com/repos/astral-sh/python-build-standalone/releases/tags/${PBS_RELEASE}`
		: "https://api.github.com/repos/astral-sh/python-build-standalone/releases/latest";
	log(`fetching CPython ${PY_VERSION} (python-build-standalone ${PBS_RELEASE || "latest"}) for ${PBS_TRIPLE}`);
	// The release listing is megabytes; execFileSync would otherwise truncate at 1 MB.
	const release = JSON.parse(
		execFileSync("curl", ["-sSL", releaseURL], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }),
	);
	const escaped = PY_VERSION.replaceAll(".", "\\.");
	const wanted = new RegExp(`^cpython-${escaped}\\.[0-9]+\\+[0-9]+-${PBS_TRIPLE}-install_only\\.tar\\.gz$`);
	const asset = release.assets.find((candidate) => wanted.test(candidate.name));
	if (!asset) fail(`no python-build-standalone asset for ${PBS_TRIPLE} in release ${release.tag_name}`);

	mkdirSync(RUNTIME, { recursive: true });
	const archive = path.join(RUNTIME, "python.tar.gz");
	execFileSync("curl", ["-sSL", "-o", archive, asset.browser_download_url], { stdio: "inherit" });
	verifyChecksum(archive, asset.name, release);
	// Extract beside the target and swap in: a failed extraction must not leave
	// a half-populated runtime that later runs mistake for a cache hit.
	const staging = path.join(RUNTIME, ".python-staging");
	rmSync(staging, { recursive: true, force: true });
	mkdirSync(staging, { recursive: true });
	try {
		execFileSync("tar", ["xzf", archive, "-C", staging], { stdio: "inherit" });
		const extracted = path.join(staging, "python");
		if (!existsSync(extracted)) fail(`unexpected archive layout: no python/ in ${asset.name}`);
		renameSync(extracted, path.join(RUNTIME, "python"));
	} finally {
		rmSync(staging, { recursive: true, force: true });
		rmSync(archive, { force: true });
	}
	log(`python runtime ready: CPython ${PY_VERSION} at ${path.join(RUNTIME, "python")}`);
}

function prepareSite() {
	const siteDir = path.join(RUNTIME, "site");
	if (existsSync(path.join(siteDir, "vibe"))) {
		log(`vibe wheel set already present at ${siteDir}`);
		return;
	}
	const uv = which("uv") ?? fail("uv is required to install the wheel set (https://astral.sh/uv)");
	log(`installing mistral-vibe${VIBE_VERSION ? ` ${VIBE_VERSION}` : ""} for ${PLATFORM}`);
	const staging = path.join(RUNTIME, ".site-staging");
	rmSync(staging, { recursive: true, force: true });
	mkdirSync(staging, { recursive: true });
	try {
		execFileSync(
			uv,
			["pip", "install", "--target", staging, "--python-platform", PLATFORM, "--python-version", PY_VERSION, VIBE_VERSION ? `mistral-vibe==${VIBE_VERSION}` : "mistral-vibe"],
			{ stdio: "inherit" },
		);
	} catch (error) {
		rmSync(staging, { recursive: true, force: true });
		throw error;
	}
	// Swap only after the install succeeded: a failed attempt leaves the
	// previous wheel set in place instead of none at all.
	rmSync(siteDir, { recursive: true, force: true });
	renameSync(staging, siteDir);
	log(`vibe wheel set ready at ${siteDir}`);
}

function buildConfig() {
	return {
		arch: ARCH,
		// Kernel and initramfs still come from Alpine; only the rootfs is OCI.
		distro: "alpine",
		alpine: {
			version: "3.23.7",
			kernelPackage: "linux-virt",
			kernelImage: "vmlinuz-virt",
			rootfsPackages: [],
			initramfsPackages: [],
			krunfwVersion: "v5.2.1",
		},
		oci: { image: OCI_BASE, platform: `linux/${ARCH === "aarch64" ? "arm64" : "amd64"}`, runtime: "docker", pullPolicy: "if-not-present" },
		rootfs: { label: "gondolin-root", sizeMb: 8192 },
		runtimeDefaults: { rootfsMode: "cow" },
	};
}

async function imageExists() {
	const { ensureImageSelector } = await import("@earendil-works/gondolin");
	return ensureImageSelector(IMAGE, ARCH).then(
		() => true,
		(error) => {
			log(`image ${IMAGE} not available locally (${error.message.split("\n")[0]})`);
			return false;
		},
	);
}

async function prepareImage() {
	if (await imageExists()) {
		log(`guest image ${IMAGE} already available`);
		return;
	}
	if (!which("docker") && !which("podman")) {
		fail(`building ${IMAGE} needs docker or podman (OCI base ${OCI_BASE}), or import a prebuilt image with \`gondolin image import\``);
	}
	if (!which("mke2fs")) {
		fail(
			"building the guest image needs mke2fs (e2fsprogs) on PATH.\n" +
				"  macOS: brew install e2fsprogs, or use a nix shell: nix shell nixpkgs#e2fsprogs -c npm run setup",
		);
	}
	const configPath = path.join(RUNTIME, "build-config.json");
	mkdirSync(RUNTIME, { recursive: true });
	writeFileSync(configPath, `${JSON.stringify(buildConfig(), null, 2)}\n`);
	log(`building guest image ${IMAGE} from OCI base ${OCI_BASE}`);
	execFileSync(
		process.execPath,
		[
			path.join(REPO_ROOT, "node_modules", "@earendil-works", "gondolin", "dist", "bin", "gondolin.js"),
			"build",
			"--config",
			configPath,
			"--tag",
			IMAGE,
		],
		{ stdio: "inherit" },
	);
	log(`guest image ${IMAGE} built and tagged`);
}

preparePython();
prepareSite();
writeShims();
await prepareImage();
log("done. Run `gondolin-vibe` inside a project (or `gondolin-vibe --check` to verify).");
