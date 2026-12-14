import { exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { userObjectName } from "../src/tenant";
import { DRAFT_IDLE_MS, WRITE_LIMIT } from "../src/user-state";

// One object per signed-in person, reached here the same way the server
// reaches it: by name, through the Worker's own export. The names come from
// the tenant helper, so a person's object is `org:<orgId>:user:<userId>`.

const stub = (orgId: string, userId: string) =>
	exports.UserState.getByName(userObjectName({ orgId, userId }));

describe("UserState: one object per person", () => {
	it("remembers a draft across calls and keeps other people's drafts apart", async () => {
		const alice = stub("org-a", "u-1");
		const aliceAgain = stub("org-a", "u-1");
		const bob = stub("org-a", "u-2");

		await alice.addLine({ productId: "p-1", quantity: 2 });
		// A second stub for the same name must reach the same storage: this is
		// what makes the draft survive when another copy of the Worker answers.
		await aliceAgain.addLine({ productId: "p-1", quantity: 3 });

		const view = await alice.viewDraft();
		expect(view.totalQuantity).toBe(5);
		expect(view.draft?.lines).toEqual([{ productId: "p-1", quantity: 5 }]);
		expect((await bob.viewDraft()).draft).toBeNull();
	});

	it("never shares an object between companies for the same user ID", async () => {
		const inA = stub("org-a", "shared-user-id");
		const inB = stub("org-b", "shared-user-id");

		expect(userObjectName({ orgId: "org-a", userId: "shared-user-id" })).not.toBe(
			userObjectName({ orgId: "org-b", userId: "shared-user-id" }),
		);

		await inA.addLine({ productId: "p-1", quantity: 1 });
		expect((await inB.viewDraft()).draft).toBeNull();
		// The company is in the name, so the same person working in another
		// company starts from an empty draft, not from the first company's.
		expect(await inB.beginSubmit()).toBeNull();
	});

	it("keeps the submit token inside the object, out of what a tool returns", async () => {
		const person = stub("org-a", "token-user");
		await person.addLine({ productId: "p-1", quantity: 2 });

		const view = await person.viewDraft();
		expect(view.draft).not.toHaveProperty("submitToken");

		const first = await person.beginSubmit();
		const second = await person.beginSubmit();
		expect(first?.submitToken).toBe(second?.submitToken);
	});

	it("keeps the draft until the order is saved, then clears it", async () => {
		const person = stub("org-a", "submit-user");
		await person.addLine({ productId: "p-1", quantity: 4 });

		// Reading the draft to submit does not remove it: if the database
		// write fails, the user's work is still there.
		expect(await person.beginSubmit()).not.toBeNull();
		expect((await person.viewDraft()).draft).not.toBeNull();

		await person.finishSubmit();
		expect(await person.beginSubmit()).toBeNull();
	});
});

describe("UserState: write limit", () => {
	it("lets exactly the limit through when every call arrives together", async () => {
		const person = stub("org-a", "limit-user");

		// Promise.all sends all of them at once. One object handles them one at
		// a time, so no two calls can both read the same count and slip past.
		const decisions = await Promise.all(
			Array.from({ length: WRITE_LIMIT + 5 }, () => person.takeWriteSlot()),
		);

		expect(decisions.filter((decision) => decision.allowed)).toHaveLength(WRITE_LIMIT);

		const denied = decisions.filter((decision) => !decision.allowed);
		expect(denied).toHaveLength(5);
		for (const decision of denied) {
			if (decision.allowed) continue;
			expect(decision.limit).toBe(WRITE_LIMIT);
			expect(decision.retryAfterSeconds).toBeGreaterThan(0);
			expect(decision.retryAfterSeconds).toBeLessThanOrEqual(60);
		}
	});
});

describe("UserState: the clean-up alarm", () => {
	it("clears a draft nobody has touched for a day", async () => {
		const person = stub("org-a", "stale-user");
		await person.addLine({ productId: "p-1", quantity: 1 });

		// Move the stored time back a day, as if the draft had been left alone
		// that long. The object's storage is the only record of the draft.
		await runInDurableObject(person, async (_instance, state) => {
			const draft = await state.storage.get<{ updatedAt: string }>("draft");
			if (!draft) throw new Error("the draft should be in storage");
			draft.updatedAt = new Date(Date.now() - DRAFT_IDLE_MS - 1_000).toISOString();
			await state.storage.put("draft", draft);
		});

		expect(await runDurableObjectAlarm(person)).toBe(true);
		expect((await person.viewDraft()).draft).toBeNull();
	});

	it("keeps a fresh draft and sets the alarm for the real deadline", async () => {
		const person = stub("org-a", "fresh-user");
		await person.addLine({ productId: "p-1", quantity: 1 });

		// Waking the object early must not throw away live work.
		expect(await runDurableObjectAlarm(person)).toBe(true);
		expect((await person.viewDraft()).draft).not.toBeNull();

		const nextAt = await runInDurableObject(person, async (_instance, state) =>
			state.storage.getAlarm(),
		);
		expect(nextAt).not.toBeNull();
		expect(nextAt! - Date.now()).toBeGreaterThan(DRAFT_IDLE_MS - 60_000);
	});
});
