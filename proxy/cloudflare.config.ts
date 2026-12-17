import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "upload-nightly-proxy",
		compatibilityDate: "2026-12-01",
		entrypoint: "src/index.js",
		// A preview URL keeps serving an old version, and so an old packages.json:
		// a project removed from the registry could still upload through it.
		previewUrls: false,
		// Workers Logs record each request's CPU time, which is what decides whether
		// the free plan's 10 ms limit is enough, and keep the upload audit trail.
		observability: {
			enabled: true,
		},
		env: {
			// Also the audience the workflows' tokens must be issued for.
			ANACONDA_ORG: bindings.text("scientific-python-nightly-wheels"),
			UPSTREAM: bindings.text("https://api.anaconda.org"),
			// Unless "false", tokens are checked and calls authorized but nothing is
			// forwarded to anaconda.org, and no ANACONDA_TOKEN secret is needed.
			DRY_RUN: bindings.text("true"),
		},
	},
});
