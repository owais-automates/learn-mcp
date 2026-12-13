// A Workers-safe transport for Client ID Metadata Documents (CIMD).
//
// Better Auth's CIMD plugin fetches a client's metadata document (for Claude
// and ChatGPT, a JSON file the client hosts) and any `jwks_uri` it lists. The
// spec requires the transport to resolve a host once, reject special-use
// addresses and refuse redirects. Workers' `fetch` gives us no DNS or socket
// hooks, so we cannot pin an address; instead we refuse the address ranges we
// can recognise before the request, refuse every redirect, and cap the body.
// That is the closest honest equivalent on this runtime, and every rule is
// tested in test/cimd-transport.test.ts.

const MAX_METADATA_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 5000;

// Hosts that never belong to a public client: the loopback, RFC 1918 private
// ranges, link-local (including cloud metadata at 169.254.169.254), and the
// names used for local networks.
const BLOCKED_HOSTNAMES = new Set([
	"localhost",
	"localhost.localdomain",
	"metadata.google.internal",
]);

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".localdomain"];

function isPrivateIPv4(host: string): boolean {
	const parts = host.split(".");
	if (parts.length !== 4) return false;
	const octets = parts.map((part) => Number(part));
	if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
		return false;
	}
	const [a, b] = octets;
	return (
		a === 0 || // "this network"
		a === 10 || // private
		a === 127 || // loopback
		(a === 169 && b === 254) || // link-local
		(a === 172 && b >= 16 && b <= 31) || // private
		(a === 192 && b === 168) || // private
		(a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
		a >= 224 // multicast and reserved
	);
}

function isPrivateIPv6(host: string): boolean {
	const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
	if (!bare.includes(":")) return false;
	return (
		bare === "::1" || // loopback
		bare === "::" || // unspecified
		bare.startsWith("fe80") || // link-local
		bare.startsWith("fc") || // unique local
		bare.startsWith("fd") || // unique local
		bare.startsWith("::ffff:") // IPv4-mapped; the IPv4 rules above apply after mapping
	);
}

/**
 * Rejects anything that is not a public HTTPS URL. Returns a reason, or null
 * when the URL may be fetched.
 */
export function checkFetchableUrl(rawUrl: string): string | null {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		return "not an absolute URL";
	}
	if (url.protocol !== "https:") return "must use https";
	if (url.username || url.password) return "must not carry credentials";
	if (url.port && url.port !== "443") return "must use the default HTTPS port";

	const host = url.hostname.toLowerCase().replace(/\.$/, "");
	if (!host) return "missing host";
	if (BLOCKED_HOSTNAMES.has(host)) return "host is not public";
	if (BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return "host is not public";
	if (host.startsWith("[")) {
		return isPrivateIPv6(host) ? "host is not public" : null;
	}
	return isPrivateIPv4(host) ? "host is not public" : null;
}

/**
 * The transport Better Auth's `cimd()` plugin calls for every metadata document
 * and every `jwks_uri`.
 */
export async function fetchClientMetadataResource(
	input: RequestInfo | URL,
	init?: RequestInit,
): Promise<Response> {
	const rawUrl =
		typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	const url = rawUrl;

	const problem = checkFetchableUrl(url);
	if (problem) {
		throw new Error(`Refusing to fetch client metadata from ${url}: ${problem}`);
	}

	// The plugin revalidates with If-None-Match, so forward the caller's
	// headers, but never let a caller choose a method or body.
	const headers = new Headers(init?.headers);
	headers.set("accept", "application/json");
	headers.delete("cookie");
	headers.delete("authorization");

	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
	const onAbort = () => controller.abort();
	init?.signal?.addEventListener("abort", onAbort);

	try {
		const response = await fetch(url, {
			method: "GET",
			headers,
			// A redirect could move the fetch to a private address, so we ask for
			// no redirects and treat any 3xx as an error. 304 Not Modified is the
			// one exception: it means the plugin's cache is still fresh.
			redirect: "manual",
			signal: controller.signal,
		});

		if (response.status === 304) {
			return new Response(null, { status: 304, headers: response.headers });
		}
		if (response.status >= 300 && response.status < 400) {
			throw new Error(
				`Refusing to follow redirect (${response.status}) from ${url}`,
			);
		}
		if (!response.ok) {
			return new Response(null, { status: response.status, headers: response.headers });
		}

		const body = await response.text();
		if (new TextEncoder().encode(body).byteLength > MAX_METADATA_BYTES) {
			throw new Error(`Client metadata at ${url} is larger than ${MAX_METADATA_BYTES} bytes`);
		}

		return new Response(body, { status: response.status, headers: response.headers });
	} finally {
		clearTimeout(timeout);
		init?.signal?.removeEventListener("abort", onAbort);
	}
}
