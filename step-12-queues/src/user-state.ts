import { DurableObject } from "cloudflare:workers";

// ============================================================
// UserState: one Durable Object per signed-in person
//
// The /mcp handler stays stateless (createMcpHandler): it is built fresh for
// every request and keeps nothing between calls. What must survive between
// calls, and must be exact, lives here: the draft order a person builds over
// several messages, and the count of write calls they made this minute.
//
// The object is named from the verified token (org:<orgId>:user:<userId>,
// src/tenant.ts), so every call for one person reaches the same object,
// whichever copy of the Worker answers, and no two people share storage.
// ============================================================

/** One line of a draft order: a product and how many of it. */
export type DraftLine = { productId: string; quantity: number };

/** What a person sees of their draft. The submit token stays inside the object. */
export type DraftSummary = {
	customerId: string | null;
	orderedOn: string | null;
	lines: DraftLine[];
	updatedAt: string;
};

/** The stored draft, including the token that makes submitting it idempotent. */
export type Draft = DraftSummary & { submitToken: string };

export type DraftView = {
	draft: DraftSummary | null;
	lineCount: number;
	totalQuantity: number;
	/** When the alarm will clear an untended draft, or null when there is none. */
	expiresAt: string | null;
};

export type AddLineInput = {
	productId: string;
	quantity: number;
	customerId?: string;
	orderedOn?: string;
};

export type RateLimitDecision =
	| { allowed: true; remaining: number }
	| { allowed: false; limit: number; retryAfterSeconds: number };

/** Write tools allowed per person in one minute. */
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;
/** A draft nobody has touched for this long is cleared by the object's alarm. */
export const DRAFT_IDLE_MS = 24 * 60 * 60 * 1000;

// Storage keys inside this object. They never need the company or user in
// them: the object itself is already scoped to one person.
const DRAFT_KEY = "draft";
const WRITES_KEY = "writes";

function viewOf(draft: Draft | null): DraftView {
	if (!draft) {
		return { draft: null, lineCount: 0, totalQuantity: 0, expiresAt: null };
	}
	return {
		draft: {
			customerId: draft.customerId,
			orderedOn: draft.orderedOn,
			lines: draft.lines,
			updatedAt: draft.updatedAt,
		},
		lineCount: draft.lines.length,
		totalQuantity: draft.lines.reduce((sum, line) => sum + line.quantity, 0),
		expiresAt: new Date(Date.parse(draft.updatedAt) + DRAFT_IDLE_MS).toISOString(),
	};
}

export class UserState extends DurableObject<Cloudflare.Env> {
	/**
	 * Take one slot from this minute's write budget.
	 *
	 * One object serves every call for this person, and a Durable Object
	 * handles its calls one at a time, so two calls arriving together cannot
	 * both read the same count: neither can slip past the limit.
	 */
	async takeWriteSlot(): Promise<RateLimitDecision> {
		const now = Date.now();
		const stored = (await this.ctx.storage.get<number[]>(WRITES_KEY)) ?? [];
		const recent = stored.filter((at) => now - at < WRITE_WINDOW_MS);

		if (recent.length >= WRITE_LIMIT) {
			// The oldest call in the window decides when a slot frees up.
			const oldest = Math.min(...recent);
			const retryAfterSeconds = Math.max(1, Math.ceil((WRITE_WINDOW_MS - (now - oldest)) / 1000));
			if (recent.length !== stored.length) await this.ctx.storage.put(WRITES_KEY, recent);
			return { allowed: false, limit: WRITE_LIMIT, retryAfterSeconds };
		}

		recent.push(now);
		await this.ctx.storage.put(WRITES_KEY, recent);
		return { allowed: true, remaining: WRITE_LIMIT - recent.length };
	}

	/** The person's current draft, or an empty view. */
	async viewDraft(): Promise<DraftView> {
		return viewOf((await this.ctx.storage.get<Draft>(DRAFT_KEY)) ?? null);
	}

	/** Add a product (or more of one already there) to the draft. */
	async addLine(input: AddLineInput): Promise<DraftView> {
		const now = new Date().toISOString();
		const draft: Draft = (await this.ctx.storage.get<Draft>(DRAFT_KEY)) ?? {
			customerId: null,
			orderedOn: null,
			lines: [],
			updatedAt: now,
			submitToken: crypto.randomUUID(),
		};

		if (input.customerId) draft.customerId = input.customerId;
		if (input.orderedOn) draft.orderedOn = input.orderedOn;

		const line = draft.lines.find((item) => item.productId === input.productId);
		if (line) {
			line.quantity += input.quantity;
		} else {
			draft.lines.push({ productId: input.productId, quantity: input.quantity });
		}

		draft.updatedAt = now;
		await this.ctx.storage.put(DRAFT_KEY, draft);
		// Each change pushes the clean-up alarm out, so only an untended
		// draft is swept away.
		await this.ctx.storage.setAlarm(Date.parse(now) + DRAFT_IDLE_MS);
		return viewOf(draft);
	}

	/** Throw the draft away. */
	async clearDraft(): Promise<DraftView> {
		await this.ctx.storage.delete(DRAFT_KEY);
		await this.ctx.storage.deleteAlarm();
		return viewOf(null);
	}

	/**
	 * Read the draft to submit it. The draft stays until the order is saved,
	 * so a database failure never loses what the person built.
	 */
	async beginSubmit(): Promise<Draft | null> {
		return (await this.ctx.storage.get<Draft>(DRAFT_KEY)) ?? null;
	}

	/**
	 * The order is saved: drop the draft. If this fails after the order is
	 * written, the retry submits the same token, finds the same order and
	 * clears the draft then; nothing is ordered twice.
	 */
	async finishSubmit(): Promise<void> {
		await this.ctx.storage.delete(DRAFT_KEY);
		await this.ctx.storage.deleteAlarm();
	}

	/**
	 * The object's own timer. Cloudflare wakes the object for it even after
	 * it has been evicted from memory; its storage and alarms survive.
	 */
	async alarm(): Promise<void> {
		const draft = await this.ctx.storage.get<Draft>(DRAFT_KEY);
		if (!draft) return;

		const due = Date.parse(draft.updatedAt) + DRAFT_IDLE_MS;
		if (Date.now() < due) {
			// A newer change moved the deadline; wait for it.
			await this.ctx.storage.setAlarm(due);
			return;
		}

		await this.ctx.storage.delete(DRAFT_KEY);
	}
}
