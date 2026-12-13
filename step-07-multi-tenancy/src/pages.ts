// The two pages MCP clients send a person to while they connect:
//
//   /sign-in   Better Auth redirects here when there is no session.
//   /consent   Better Auth redirects here before it issues a token.
//
// Each page is plain HTML with a normal form post, so it needs no client-side
// JavaScript and no bundler. The signed authorization query arrives in the
// page's own URL and goes back to Better Auth as the hidden `oauth_query`
// field; Better Auth checks the signature before it resumes the flow.

const STYLES = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    background: Canvas; color: CanvasText; padding: 24px;
  }
  main { width: 100%; max-width: 420px; }
  h1 { font-size: 1.4rem; margin: 0 0 4px; }
  p.lead { margin: 0 0 24px; color: color-mix(in srgb, CanvasText 65%, Canvas); }
  form { display: grid; gap: 12px; margin: 0; }
  label { display: grid; gap: 6px; font-weight: 600; font-size: 0.9rem; }
  input {
    font: inherit; padding: 10px 12px; border-radius: 8px;
    border: 1px solid color-mix(in srgb, CanvasText 25%, Canvas);
    background: Field; color: FieldText;
  }
  button {
    font: inherit; font-weight: 600; padding: 11px 14px; border-radius: 8px;
    border: 1px solid ButtonText; background: ButtonText; color: ButtonFace;
    cursor: pointer;
  }
  button.secondary { background: transparent; color: ButtonText; }
  .row { display: flex; gap: 10px; }
  .row > button { flex: 1; }
  .error {
    margin: 0 0 16px; padding: 10px 12px; border-radius: 8px;
    background: color-mix(in srgb, red 12%, Canvas); color: CanvasText;
  }
  .note { font-size: 0.85rem; color: color-mix(in srgb, CanvasText 60%, Canvas); margin: 20px 0 0; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 6px 14px; font-size: 0.9rem; margin: 0 0 22px; }
  dt { color: color-mix(in srgb, CanvasText 60%, Canvas); }
  dd { margin: 0; word-break: break-word; }
`;

function escapeHtml(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(char) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
	);
}

function htmlResponse(
	body: string,
	status = 200,
	// Where the browser may go after the form posts. `form-action` also
	// governs the redirects that follow a post, not just the form's target.
	formAction = "'self'",
): Response {
	return new Response(`<!doctype html>${body}`, {
		status,
		headers: {
			"content-type": "text/html; charset=utf-8",
			// The page has no scripts. The sign-in page posts to this origin
			// only; the consent page has to follow its answer on to the AI app.
			"content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
		},
	});
}

function layout(title: string, main: string): string {
	return `<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><style>${STYLES}</style></head>
<body><main>${main}</main></body></html>`;
}

/**
 * The signed part of the authorization query: `sig`, `ba_param` and every
 * parameter it says is covered. Page parameters of our own stay out, so they
 * cannot break the signature.
 */
export function signedOAuthQuery(request: Request): string {
	const params = new URL(request.url).searchParams;
	const signed = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
	return new URLSearchParams([...params].filter(([key]) => signed.has(key))).toString();
}

export function signInPage(options: {
	oauthQuery: string;
	error?: string;
	email?: string;
}): Response {
	const { oauthQuery, error, email } = options;
	const hidden = `<input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">`;
	const signIn = `<form method="post" action="/api/auth/sign-in/email">
	<input type="hidden" name="rememberMe" value="true">
	<label>Email<input name="email" type="email" autocomplete="email" required value="${escapeHtml(email ?? "")}"></label>
	<label>Password<input name="password" type="password" autocomplete="current-password" required></label>
	${hidden}
	<button type="submit">Sign in</button>
</form>`;

	// A person who has never used this server registers on the same page. The
	// name is only used as their company's starting name.
	const signUp = `<form method="post" action="/api/auth/sign-up/email">
	<label>Name<input name="name" type="text" autocomplete="name" required maxlength="80"></label>
	<label>Email<input name="email" type="email" autocomplete="email" required></label>
	<label>Password<input name="password" type="password" autocomplete="new-password" minlength="8" required></label>
	${hidden}
	<button class="secondary" type="submit">Create an account</button>
</form>`;

	return htmlResponse(
		layout(
			"Sign in to Stockroom sales",
			`<h1>Sign in to Stockroom sales</h1>
<p class="lead">This MCP server keeps each company's sales data private. Sign in to connect your account.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${signIn}
<h2 style="font-size:1rem;margin:28px 0 8px">First time here?</h2>
${signUp}
<p class="note">Your account belongs to your own company, and you are its admin.</p>`,
		),
		error ? 400 : 200,
	);
}

export function consentPage(options: {
	oauthQuery: string;
	clientName?: string;
	clientIdHost?: string;
	redirectHost?: string;
	scopes: string[];
	error?: string;
	companies?: Array<{ id: string; name: string; role: string }>;
	activeCompanyId?: string;
}): Response {
	const { oauthQuery, clientName, clientIdHost, redirectHost, scopes, error, companies, activeCompanyId } =
		options;
	const hidden = `<input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">`;
	const name = clientName?.trim() || "This application";

	// A person in several companies picks which one this connection speaks
	// for. The choice only sets the session's active company; the server
	// still checks the membership before using it.
	const picker =
		companies && companies.length > 1
			? `<fieldset class="companies">
	<legend>Work in company</legend>
	${companies
		.map(
			(company) => `<label class="choice">
		<input type="radio" name="organizationId" value="${escapeHtml(company.id)}"${company.id === activeCompanyId ? " checked" : ""}>
		${escapeHtml(company.name)} (${escapeHtml(company.role)})
	</label>`,
		)
		.join("\n")}
</fieldset>`
			: "";

	return htmlResponse(
		layout(
			"Connect to Stockroom sales",
			`<h1>Connect to Stockroom sales</h1>
<p class="lead">${escapeHtml(name)} wants to use your sales data in this conversation.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<dl>
	<dt>Application</dt><dd>${escapeHtml(name)}</dd>
	${clientIdHost ? `<dt>Identified by</dt><dd>${escapeHtml(clientIdHost)}</dd>` : ""}
	${redirectHost ? `<dt>Replies to</dt><dd>${escapeHtml(redirectHost)}</dd>` : ""}
	<dt>Asks for</dt><dd>${escapeHtml(scopes.join(", ") || "basic access")}</dd>
</dl>
<form method="post" action="/consent">
	${hidden}
	${picker}
	<input type="hidden" name="accept" value="true">
	<button type="submit">Allow</button>
</form>
<form method="post" action="/consent">
	${hidden}
	<input type="hidden" name="accept" value="false">
	<button class="secondary" type="submit">Cancel</button>
</form>
<p class="note">You can remove this connection later from your AI app's settings.</p>`,
		),
		error ? 400 : 200,
		// Approving sends the browser back to the AI app that started the
		// connection, which is a different site from this one and may move
		// between its own https hosts during the handback. Without this the
		// browser silently cancels the post and Allow looks like a no-op.
		"'self' https:",
	);
}

/** A safe host to show a person: the host of a URL, or the whole value if it has none. */
export function displayHost(value: string | undefined): string | undefined {
	if (!value) return undefined;
	try {
		const url = new URL(value);
		return url.host || value;
	} catch {
		return value;
	}
}

/**
 * The page where an invitee accepts an invitation.
 *
 * A signed-in browser page, not a tool: accepting creates the member row, so
 * it needs the person's own session. The server sends no email; the admin
 * shares the link.
 */
export function invitationPage(options: {
	invitationId: string;
	companyName: string;
	email: string;
	role: string;
	signedInEmail?: string;
	error?: string;
}): Response {
	const { invitationId, companyName, email, role, signedInEmail, error } = options;

	const body = signedInEmail
		? `<h1>Join ${escapeHtml(companyName)}</h1>
<p class="lead">You are signed in as ${escapeHtml(signedInEmail)}. This invitation is for ${escapeHtml(email)} as ${escapeHtml(role)}.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/accept-invitation">
	<input type="hidden" name="id" value="${escapeHtml(invitationId)}">
	<button type="submit">Accept invitation</button>
</form>`
		: `<h1>Join ${escapeHtml(companyName)}</h1>
<p class="lead">This invitation is for ${escapeHtml(email)}. Sign in with that email first, then open this link again.</p>
<p><a href="/sign-in">Sign in</a></p>`;

	return htmlResponse(layout(`Join ${companyName}`, body));
}

/** A plain answer page for an invitation that worked, or did not. */
export function invitationResultPage(options: { title: string; message: string }): Response {
	return htmlResponse(
		layout(
			options.title,
			`<h1>${escapeHtml(options.title)}</h1><p class="lead">${escapeHtml(options.message)}</p>`,
		),
	);
}
